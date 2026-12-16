import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { kycStorage, setAdaptersForTests } from "@/adapters/registry";
import { runDueJobs } from "@/modules/jobs/worker";
import { now } from "@/modules/shared/clock";
import type { StaffIdentity } from "@/modules/staff/identity";
import { requireEligibleVendorContext, type VendorContext } from "@/modules/vendors/identity";
import {
  createKycUploadIntent, finalizeKycDocument, readReviewedKycArtifact, uploadLocalKycQuarantine,
} from "@/modules/vendors/kyc";
import { enqueueKycPurge } from "@/modules/vendors/kyc-purge";
import { db, transaction } from "@/server/db";
import { advanceSeconds, resetDatabase, startFreshRateLimitWindow } from "./harness";

const staff: StaffIdentity = {
  staffId: randomUUID(), authUserId: randomUUID(), role: "ADMIN", roleVersion: 1, displayName: "Admin", email: "staff@example.test",
};
const pdf = Buffer.from("%PDF-1.7\nsynthetic");
const day = 86400;
let ctx: VendorContext;

async function vendor() {
  const authUserId = randomUUID();
  await db().sellerMembership.create({ data: {
    authUserId, email: authUserId + "@example.test", displayName: "Owner",
    seller: { create: { type: "THIRD_PARTY", name: "Shop", status: "DRAFT", isActive: false } },
  } });
  return requireEligibleVendorContext({
    cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": authUserId + ":aal2" }),
  }, { allowDraft: true });
}

beforeEach(async () => {
  await resetDatabase();
  ctx = await vendor();
});
afterEach(() => {
  vi.restoreAllMocks();
  setAdaptersForTests({});
});

const row = (id: string) => db().sellerKycDocument.findUniqueOrThrow({ where: { id } });
const work = () => runDueJobs({ batchSize: 20, maxRuntimeMs: 5000 });
const raster = (width = 300, height = 400, background = "red") =>
  sharp({ create: { width, height, channels: 3, background } }).withMetadata();
const intent = (mimeType = "image/png", sizeBytes = 500, key = randomUUID()) =>
  createKycUploadIntent(ctx, { docType: "PASSPORT", mimeType, sizeBytes }, key, null);

async function upload(bytes: Buffer, mimeType = "image/png") {
  const { docId } = await intent(mimeType, bytes.length);
  await uploadLocalKycQuarantine(ctx, docId, bytes, mimeType);
  return docId;
}

function digest(...pages: Buffer[]) {
  const hash = createHash("sha256");
  for (const page of pages) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(page.length);
    hash.update(length).update(page);
  }
  return hash.digest("hex");
}

it("rejects invalid declarations before creating an intent", async () => {
  for (const patch of [
    { docType: "OTHER" }, { mimeType: "image/svg+xml" }, { sizeBytes: 0 }, { sizeBytes: 10_000_001 },
    { sizeBytes: 2.5 }, { status: "APPROVED" }, { sellerId: randomUUID() },
  ]) {
    await expect(createKycUploadIntent(ctx, {
      docType: "PASSPORT", mimeType: "image/png", sizeBytes: 1, ...patch,
    }, randomUUID(), null)).rejects.toMatchObject({ httpStatus: 422 });
  }
  expect(await db().sellerKycDocument.count()).toBe(0);
});

it("binds replay to the actor and payload, issues only an open target and rate limits attempts", async () => {
  startFreshRateLimitWindow();
  const key = randomUUID();
  const first = await intent("image/png", 10_000_000, key);
  expect(first.uploadUrl).toContain("/api/v1/vendor/kyc/" + first.docId + "/content");
  expect(await row(first.docId)).toMatchObject({
    status: "QUARANTINED", sellerId: ctx.sellerId, uploadedByAuthUserId: ctx.authUserId,
    quarantineStorageKey: "quarantine/" + ctx.sellerId + "/" + first.docId,
  });
  expect((await intent("image/png", 10_000_000, key)).docId).toBe(first.docId);
  await expect(intent("image/png", 100, key)).rejects.toMatchObject({ httpStatus: 409 });
  for (let i = 3; i < 20; i++) await intent();
  await expect(intent()).rejects.toMatchObject({ httpStatus: 429 });
});

it("refuses other tenants and mismatched upload bodies", async () => {
  const { docId } = await intent("application/pdf", pdf.length);
  const other = await vendor();
  await expect(uploadLocalKycQuarantine(other, docId, pdf, "application/pdf")).rejects.toMatchObject({ httpStatus: 404 });
  await expect(finalizeKycDocument(other, docId, null)).rejects.toMatchObject({ httpStatus: 404 });
  await expect(uploadLocalKycQuarantine(ctx, docId, pdf, "image/jpeg")).rejects.toMatchObject({ httpStatus: 422 });
  await expect(uploadLocalKycQuarantine(ctx, docId, pdf.subarray(1), "application/pdf")).rejects.toMatchObject({ httpStatus: 422 });
  expect(await kycStorage().readQuarantine((await row(docId)).quarantineStorageKey!)).toBeNull();
});

it("rejects active content, polyglots, corrupt or mismatched files and unsafe dimensions before any reviewed write", async () => {
  const jpeg = await raster().jpeg().toBuffer();
  const embedded = Buffer.from(jpeg);
  embedded.write("%PDF-", 30);
  const cases: [string, Buffer][] = [
    ["image/jpeg", Buffer.from("<svg/>")], ["image/jpeg", Buffer.from("<html>")],
    ["image/jpeg", Buffer.from([255, 216, 255, 0])], ["image/jpeg", Buffer.alloc(0)],
    ["image/jpeg", Buffer.concat([jpeg, pdf])], ["image/jpeg", embedded],
    ["image/jpeg", Buffer.concat([jpeg, Buffer.from("<ScRiPt>")])],
    ["image/png", jpeg], ["application/pdf", jpeg],
    ["image/png", await raster(8001, 5000).png().toBuffer()],
    ["image/png", await raster(10001, 300).png().toBuffer()],
    ["image/png", await raster(299).png().toBuffer()],
  ];
  const storage = kycStorage();
  const write = vi.spyOn(storage, "putReviewedImmutable");
  for (const [mime, bytes] of cases) {
    const { docId } = await intent(mime, bytes.length || 1);
    const key = (await row(docId)).quarantineStorageKey!;
    await storage.putQuarantine(key, bytes, mime);
    await expect(finalizeKycDocument(ctx, docId, null)).rejects.toMatchObject({ httpStatus: 422 });
    expect(await row(docId)).toMatchObject({ status: "REJECTED", reviewedStorageKey: null });
    expect(await storage.readQuarantine(key)).toBeNull();
  }
  expect(write).not.toHaveBeenCalled();
  advanceSeconds(30 * day + 1);
  expect((await work()).completed).toBe(cases.length);
  expect(await db().sellerKycDocument.count({ where: { status: "PURGED" } })).toBe(cases.length);
});

it.each(["jpeg", "png", "webp"] as const)("promotes %s as a single stripped, immutable PNG", async (format) => {
  const bytes = await raster()[format]().toBuffer();
  const id = await upload(bytes, "image/" + format);
  const key = (await row(id)).quarantineStorageKey!;
  const result = await finalizeKycDocument(ctx, id, null);
  expect(result).toMatchObject({ docId: id, status: "REVIEW_READY", artifactPages: 1 });
  expect(result).not.toHaveProperty("reviewedStorageKey");
  const prefix = "reviewed/" + ctx.sellerId + "/" + id;
  const storage = kycStorage();
  const page = (await storage.readReviewed(prefix + "/p1.png"))!;
  expect((await sharp(page).metadata()).format).toBe("png");
  expect((await sharp(page).metadata()).exif).toBeUndefined();
  expect(await storage.readQuarantine(key)).toBeNull();
  expect(await row(id)).toMatchObject({ reviewedStorageKey: prefix, artifactDigestSha256: digest(page), quarantineStorageKey: null });
  await expect(storage.putReviewedImmutable(prefix + "/p1.png", bytes, "image/png")).rejects.toMatchObject({ code: "EEXIST" });
  await expect(uploadLocalKycQuarantine(ctx, id, bytes, "image/" + format)).rejects.toMatchObject({ httpStatus: 409 });
  expect(await finalizeKycDocument(ctx, id, null)).toEqual(result);
});

it("binds all sanitized PDF pages to each staff read and refuses tampering on an unrequested page", async () => {
  const raw = [await raster().png().toBuffer(), await raster(320, 320, "blue").png().toBuffer()];
  setAdaptersForTests({ pdfFlattener: { flattenPdf: async (input) => {
    expect(input).toEqual({ pdfBytes: pdf, maxPages: 10, timeoutMs: 15_000, maxPixelsPerPage: 40_000_000 });
    return raw;
  } } });
  const id = await upload(pdf, "application/pdf");
  await finalizeKycDocument(ctx, id, null);
  const doc = await row(id);
  const storage = kycStorage();
  const key = doc.reviewedStorageKey + "/p2.png";
  const first = (await storage.readReviewed(doc.reviewedStorageKey + "/p1.png"))!;
  const second = (await storage.readReviewed(key))!;
  expect(doc).toMatchObject({ artifactPages: 2, artifactDigestSha256: digest(first, second) });
  for (const page of [first, second]) expect((await sharp(page).metadata()).exif).toBeUndefined();
  const read = vi.spyOn(storage, "readReviewed");
  for (const role of ["SUPPORT", "FINANCE"] as const) {
    await expect(readReviewedKycArtifact({ ...staff, role }, ctx.sellerId, id, 1)).rejects.toMatchObject({ httpStatus: 403 });
  }
  await expect(readReviewedKycArtifact(staff, randomUUID(), id, 1)).rejects.toMatchObject({ httpStatus: 404 });
  await expect(readReviewedKycArtifact(staff, ctx.sellerId, id, 3)).rejects.toMatchObject({ httpStatus: 404 });
  expect(read).not.toHaveBeenCalled();
  for (const role of ["ADMIN", "OPERATIONS"] as const) {
    const artifact = await readReviewedKycArtifact({ ...staff, role }, ctx.sellerId, id, 2);
    expect(artifact.bytes).toEqual(second);
    expect(artifact.headers).toMatchObject({
      "Content-Type": "image/png", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
      "Content-Security-Policy": "sandbox; default-src 'none'", "Content-Disposition": "inline",
      "Content-Length": String(second.length), ETag: '"' + doc.artifactDigestSha256 + '"',
    });
  }
  expect(await db().auditEvent.count({ where: { action: "VENDOR_KYC_VIEWED", entityId: id } })).toBe(2);
  await storage.deleteReviewed(key);
  await expect(readReviewedKycArtifact(staff, ctx.sellerId, id, 1)).rejects.toThrow();
  await storage.putReviewedImmutable(key, first, "image/png");
  await expect(readReviewedKycArtifact(staff, ctx.sellerId, id, 1)).rejects.toThrow();
});

it("fails closed for flattener errors, wrong page formats, pixel limits and page counts", async () => {
  const page = await raster().png().toBuffer();
  const storage = kycStorage();
  const write = vi.spyOn(storage, "putReviewedImmutable");
  for (const output of ["ENCRYPTED_PDF", "INVALID_PDF", "TOO_MANY_PAGES", "TIMEOUT",
    [], Array<Buffer>(11).fill(page), [page, await raster().jpeg().toBuffer()], [await raster(299).png().toBuffer()]]) {
    setAdaptersForTests({ pdfFlattener: { flattenPdf: async () => {
      if (typeof output === "string") throw new Error(output);
      return output;
    } } });
    const id = await upload(pdf, "application/pdf");
    await expect(finalizeKycDocument(ctx, id, null)).rejects.toThrow();
    expect((await row(id)).status).toBe("REJECTED");
  }
  expect(write).not.toHaveBeenCalled();
});

it("rejects a PDF raster containing a second file signature before promotion", async () => {
  const page = await raster().png().toBuffer();
  setAdaptersForTests({ pdfFlattener: { flattenPdf: async () => [Buffer.concat([page, pdf])] } });
  const id = await upload(pdf, "application/pdf");
  await expect(finalizeKycDocument(ctx, id, null)).rejects.toMatchObject({ httpStatus: 422 });
  expect(await row(id)).toMatchObject({ status: "REJECTED", reviewedStorageKey: null });
});

it("never adopts a different existing PNG as the sanitized artifact", async () => {
  const id = await upload(await raster().png().toBuffer());
  const storage = kycStorage();
  const key = "reviewed/" + ctx.sellerId + "/" + id + "/p1.png";
  const other = await raster(300, 400, "blue").png().toBuffer();
  await storage.putReviewedImmutable(key, other, "image/png");
  await expect(finalizeKycDocument(ctx, id, null)).rejects.toMatchObject({ httpStatus: 409 });
  expect(await storage.readReviewed(key)).toEqual(other);
  expect((await row(id)).status).toBe("QUARANTINED");
  await expect(readReviewedKycArtifact(staff, ctx.sellerId, id, 1)).rejects.toMatchObject({ httpStatus: 404 });
});

it("binds a partial promotion to the entire original page set and resumes an identical retry", async () => {
  const page = await raster().png().toBuffer();
  const blue = await raster(300, 400, "blue").png().toBuffer();
  const id = await upload(pdf, "application/pdf");
  const storage = kycStorage();
  const realPut = storage.putReviewedImmutable.bind(storage);
  vi.spyOn(storage, "putReviewedImmutable").mockImplementationOnce(realPut).mockRejectedValueOnce(new Error("interrupted"));
  const pages = [page, blue];
  setAdaptersForTests({ pdfFlattener: { flattenPdf: async () => pages } });
  await expect(finalizeKycDocument(ctx, id, null)).rejects.toThrow("interrupted");
  pages[1] = page;
  await expect(finalizeKycDocument(ctx, id, null)).rejects.toMatchObject({ httpStatus: 409 });
  pages.pop();
  await expect(finalizeKycDocument(ctx, id, null)).rejects.toMatchObject({ httpStatus: 409 });
  pages.push(blue);
  expect(await finalizeKycDocument(ctx, id, null)).toMatchObject({ status: "REVIEW_READY", artifactPages: 2 });
  const second = await readReviewedKycArtifact(staff, ctx.sellerId, id, 2);
  expect((await sharp(second.bytes).raw().toBuffer()).subarray(0, 3)).toEqual(Buffer.from([0, 0, 255]));
});

it("serializes competing promotions and purges only the superseded artifact at 30 days", async () => {
  const bytes = await raster().png().toBuffer();
  const ids = [await upload(bytes), await upload(bytes)];
  await Promise.all(ids.map((id) => finalizeKycDocument(ctx, id, null)));
  const docs = await Promise.all(ids.map(row));
  expect(docs.map(d => d.status).sort()).toEqual(["REVIEW_READY", "SUPERSEDED"]);
  const old = docs.find(d => d.status === "SUPERSEDED")!;
  const current = docs.find(d => d.status === "REVIEW_READY")!;
  advanceSeconds(30 * day - 60);
  expect((await work()).claimed).toBe(0);
  advanceSeconds(61);
  expect((await work()).completed).toBe(1);
  expect(await kycStorage().readReviewed(old.reviewedStorageKey + "/p1.png")).toBeNull();
  expect(await kycStorage().readReviewed(current.reviewedStorageKey + "/p1.png")).not.toBeNull();
  expect(await row(old.id)).toMatchObject({ status: "PURGED", reviewedStorageKey: null, artifactDigestSha256: old.artifactDigestSha256 });
});

it("deletes every page and outstanding quarantine after 90 days closed, retrying interrupted removal", async () => {
  const page = await raster().png().toBuffer();
  setAdaptersForTests({ pdfFlattener: { flattenPdf: async () => [page, page] } });
  const id = await upload(pdf, "application/pdf");
  await finalizeKycDocument(ctx, id, null);
  const doc = await row(id);
  const pending = await row(await upload(page));
  await transaction(async tx => {
    await tx.seller.update({ where: { id: ctx.sellerId }, data: { status: "CLOSED" } });
    for (const docId of [id, pending.id]) await enqueueKycPurge(tx, { docId, reason: "CLOSED" });
  });
  advanceSeconds(90 * day - 60);
  expect((await work()).claimed).toBe(0);
  advanceSeconds(61);
  const storage = kycStorage();
  vi.spyOn(storage, "deleteReviewed").mockRejectedValueOnce(new Error("storage unavailable"));
  expect(await work()).toMatchObject({ completed: 1, retryDue: 1 });
  expect((await row(id)).reviewedStorageKey).toBe(doc.reviewedStorageKey);
  expect(await storage.readQuarantine(pending.quarantineStorageKey!)).toBeNull();
  expect(await row(pending.id)).toMatchObject({ status: "PURGED", quarantineStorageKey: null });
  advanceSeconds(301);
  const start = now();
  expect((await work()).completed).toBe(1);
  const purged = await row(id);
  expect(purged).toMatchObject({ status: "PURGED", reviewedStorageKey: null, artifactDigestSha256: doc.artifactDigestSha256 });
  expect(purged.purgedAt!.getTime()).toBeGreaterThanOrEqual(start.getTime());
  expect(purged.purgedAt!.getTime()).toBeLessThanOrEqual(now().getTime());
  for (const n of [1, 2]) expect(await storage.readReviewed(doc.reviewedStorageKey + "/p" + n + ".png")).toBeNull();
});

it("purges partial multi-page reviewed objects when finalization fails mid-write before seller close", async () => {
  const page = await raster().png().toBuffer();
  setAdaptersForTests({ pdfFlattener: { flattenPdf: async () => [page, page] } });
  const id = await upload(pdf, "application/pdf");
  const storage = kycStorage();
  const realPut = storage.putReviewedImmutable.bind(storage);
  let writes = 0;
  vi.spyOn(storage, "putReviewedImmutable").mockImplementation(async (key, bytes, contentType) => {
    writes++;
    if (writes === 2) throw new Error("storage outage on page 2");
    return realPut(key, bytes, contentType);
  });
  await expect(finalizeKycDocument(ctx, id, null)).rejects.toThrow("storage outage on page 2");
  const partial = await row(id);
  expect(partial.status).toBe("QUARANTINED");
  expect(partial.reviewedStorageKey).toBe(`reviewed/${ctx.sellerId}/${id}`);
  expect(await storage.readReviewed(`${partial.reviewedStorageKey}/p1.png`)).not.toBeNull();

  await transaction(async (tx) => {
    await tx.seller.update({ where: { id: ctx.sellerId }, data: { status: "CLOSED" } });
    await enqueueKycPurge(tx, { docId: id, reason: "CLOSED" });
  });
  advanceSeconds(90 * day + 1);
  expect((await work()).completed).toBe(1);
  expect(await storage.readReviewed(`${partial.reviewedStorageKey}/p1.png`)).toBeNull();
  expect(await row(id)).toMatchObject({ status: "PURGED", reviewedStorageKey: null, quarantineStorageKey: null });
});

it("re-arms the 90-day CLOSED purge across close -> reopen -> re-close cycles without premature or skipped deletion", async () => {
  const page = await raster().png().toBuffer();
  const id = await upload(page);
  await finalizeKycDocument(ctx, id, null);
  const doc = await row(id);
  const key = `${doc.reviewedStorageKey}/p1.png`;

  // Close 1 -> reopen -> run job after 90d (settles stale job as DONE without purging).
  await transaction(async (tx) => {
    await tx.seller.update({ where: { id: ctx.sellerId }, data: { status: "CLOSED" } });
    await enqueueKycPurge(tx, { docId: id, reason: "CLOSED" });
  });
  await db().seller.update({ where: { id: ctx.sellerId }, data: { status: "APPROVED" } });
  advanceSeconds(90 * day + 1);
  expect((await work()).completed).toBe(1);
  expect(await kycStorage().readReviewed(key)).not.toBeNull();
  expect((await row(id)).status).toBe("REVIEW_READY");

  // Re-close (Close 2): arms fresh +90d window from this second close; must not purge early at +10d.
  await transaction(async (tx) => {
    await tx.seller.update({ where: { id: ctx.sellerId }, data: { status: "CLOSED" } });
    await enqueueKycPurge(tx, { docId: id, reason: "CLOSED" });
  });
  advanceSeconds(10 * day);
  expect((await work()).claimed).toBe(0);
  expect(await kycStorage().readReviewed(key)).not.toBeNull();

  // Reopen & re-close while Close 2 job is still pending: pushes dueAt out to Close 3 + 90d (never fires early at Close 2 + 90d).
  await db().seller.update({ where: { id: ctx.sellerId }, data: { status: "APPROVED" } });
  advanceSeconds(30 * day);
  await transaction(async (tx) => {
    await tx.seller.update({ where: { id: ctx.sellerId }, data: { status: "CLOSED" } });
    await enqueueKycPurge(tx, { docId: id, reason: "CLOSED" });
  });
  advanceSeconds(60 * day); // t = Close 2 + 100d (>90d), but only Close 3 + 60d (<90d)
  expect((await work()).claimed).toBe(0);
  expect(await kycStorage().readReviewed(key)).not.toBeNull();

  advanceSeconds(31 * day); // Close 3 + 91d
  expect((await work()).completed).toBe(1);
  expect(await kycStorage().readReviewed(key)).toBeNull();
  expect(await row(id)).toMatchObject({ status: "PURGED", reviewedStorageKey: null });
});
