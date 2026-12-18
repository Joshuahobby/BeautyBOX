import "server-only";
import { createHash, randomUUID } from "node:crypto";
import sharp, { type Metadata } from "sharp";
import { z } from "zod";
import { MAX_PAGE_BYTES, MAX_PDF_PAGES, PNG_MAGIC } from "@/adapters/pdf/types";
import { kycStorage, pdfFlattenerAdapter } from "@/adapters/registry";
import type { KycStorage } from "@/adapters/storage/kyc-types";
import type { KycDocStatus, SellerKycDocument } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { constantTimeEqual } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { rateLimit } from "@/server/http/rate-limit";
import { logEvent } from "@/server/log";
import type { VendorContext } from "./identity";
import { ABANDONED_PURGE_DELAY_SECONDS, ABANDONED_QUARANTINE_SECONDS, enqueueKycPurge } from "./kyc-purge";

// Vendor identity evidence. An upload lands in the quarantine bucket, is decoded and
// re-encoded server-side into clean PNG pages, and only those pages are written (once,
// never overwritten) to the reviewed bucket. Nothing a vendor sends is ever served back.
// PDFs are never parsed here: they go to the isolated flattener service and every page
// it returns is treated as untrusted image input again.

export const MAX_KYC_BYTES = 10_000_000;
/** A replayed upload intent hands out a fresh signed URL only this long, so it cannot outlive the abandoned-upload retirement. */
export const KYC_INTENT_REPLAY_SECONDS = ABANDONED_QUARANTINE_SECONDS - ABANDONED_PURGE_DELAY_SECONDS;
const MIN_EDGE = 300;
const MAX_EDGE = 10_000;
const MAX_PIXELS = 40_000_000;
// Reviewed pages stay readable but bounded: ~6 megapixels keeps a PNG inside bucket limits.
const OUTPUT_EDGE = 2500;
const FLATTEN_TIMEOUT_MS = 15_000;

const DOC_TYPES = ["RDB_CERTIFICATE", "TIN_CERTIFICATE", "NATIONAL_ID", "PASSPORT"] as const;
const MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"] as const;
type KycMime = (typeof MIME_TYPES)[number];

const intentSchema = z.strictObject({
  docType: z.enum(DOC_TYPES),
  mimeType: z.enum(MIME_TYPES),
  sizeBytes: z.number().int().min(1).max(MAX_KYC_BYTES),
});

const IMAGE_FORMAT = { "image/jpeg": "jpeg", "image/png": "png", "image/webp": "webp" } as const;
const SIGNATURES = {
  "image/jpeg": (b: Buffer) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  "image/png": (b: Buffer) => b.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC),
  "image/webp": (b: Buffer) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
} as const;
// Active content hidden in or after an image. A PDF header anywhere in a non-PDF is a polyglot.
const ACTIVE_CONTENT = /<script|<html|<!doctype|<iframe|<svg[\s/>]/;

const FLATTENER_REJECTIONS: Record<string, string> = {
  TOO_MANY_PAGES: "This PDF has more than 10 pages.",
  ENCRYPTED_PDF: "This PDF is password protected. Remove the password and try again.",
  INVALID_PDF: "This PDF could not be read.",
  TIMEOUT: "This PDF took too long to process. Try a smaller file.",
};
const UNREADABLE_IMAGE = "This file could not be read as an image.";

/** A file that cannot become an artifact. The message is vendor-safe application copy. */
class KycRejection extends Error {}

/** Length-prefixed digest over the ordered pages, so page boundaries cannot be shifted. */
export function kycArtifactDigest(pages: readonly Buffer[]): string {
  const hash = createHash("sha256");
  for (const page of pages) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(page.length);
    hash.update(length).update(page);
  }
  return hash.digest("hex");
}

const normalizeMime = (value: string | null) => (value ?? "").split(";")[0]!.trim().toLowerCase();
const prefixOf = (doc: Pick<SellerKycDocument, "sellerId" | "id">) => "reviewed/" + doc.sellerId + "/" + doc.id;
const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/** Another tenant's document is indistinguishable from a missing one. */
async function ownDocument(ctx: VendorContext, docId: string) {
  const doc = isUuid(docId) ? await db().sellerKycDocument.findUnique({ where: { id: docId } }) : null;
  if (!doc || doc.sellerId !== ctx.sellerId) throw notFound();
  return doc;
}

export async function createKycUploadIntent(
  ctx: VendorContext,
  rawInput: unknown,
  idempotencyKey: string,
  requestId: string | null,
) {
  const parsed = intentSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError("VALIDATION_ERROR", "Check the document details and try again.", {
      fieldErrors: parsed.error.issues.map((issue) => ({
        field: (issue.code === "unrecognized_keys" ? issue.keys.join(",") : issue.path.join(".")) || "body",
        message: "Not accepted.",
      })),
    });
  }
  const input = parsed.data;
  await rateLimit("vendorKycUpload", ctx.sellerId);
  const { docId, quarantineStorageKey } = await transaction(async (tx) => {
    // The seller row comes first, as in promotion and submission. Once the application is submitted or
    // decided the lock sees it, so neither a fresh key nor a replay can hand out an upload target.
    const [seller] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM commerce.sellers WHERE id = ${ctx.sellerId}::uuid FOR UPDATE`;
    if (!seller || !isEditable(seller.status)) throw lockedApplication();
    const claim = await claimIdempotencyKey(tx, {
      scope: "vendor:" + ctx.sellerId + ":" + ctx.authUserId + ":kyc-intent",
      key: idempotencyKey,
      requestHash: requestHash("createKycUploadIntent", input),
    });
    if (claim.kind === "REPLAY") {
      // A replay gets a target only while the document still waits for its file, and only while a fresh
      // signed URL cannot outlive the sweep that retires an abandoned upload.
      const existing = await tx.sellerKycDocument.findUnique({ where: { id: claim.resourceId } });
      if (!existing || existing.status !== "QUARANTINED" || !existing.quarantineStorageKey) {
        throw new DomainError("ACTION_NOT_ALLOWED", "This upload is already finished. Start a new upload.");
      }
      if (now().getTime() - existing.createdAt.getTime() >= KYC_INTENT_REPLAY_SECONDS * 1000) {
        throw new DomainError("ACTION_NOT_ALLOWED", "This upload has expired. Start a new upload.");
      }
      return { docId: existing.id, quarantineStorageKey: existing.quarantineStorageKey };
    }
    const id = randomUUID();
    // The key is server-made from two UUIDs. The client never names a storage path.
    const key = "quarantine/" + ctx.sellerId + "/" + id;
    const at = now();
    await tx.sellerKycDocument.create({
      data: {
        id, sellerId: ctx.sellerId, docType: input.docType, mimeType: input.mimeType, sizeBytes: input.sizeBytes,
        uploadedByAuthUserId: ctx.authUserId, quarantineStorageKey: key, createdAt: at, updatedAt: at,
      },
    });
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "seller_kyc_document", entityId: id,
      action: "VENDOR_KYC_INTENT", after: { docType: input.docType, mimeType: input.mimeType, sizeBytes: input.sizeBytes }, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "seller_kyc_document", resourceId: id, responseStatus: 200 });
    return { docId: id, quarantineStorageKey: key };
  });
  return { docId, uploadUrl: await kycStorage().quarantineUploadTarget(quarantineStorageKey) };
}

/** Local storage only: hosted storage takes the bytes at the signed URL. */
export async function uploadLocalKycQuarantine(ctx: VendorContext, docId: string, bytes: Buffer, contentType: string | null) {
  const doc = await ownDocument(ctx, docId);
  const storage = kycStorage();
  if (storage.provider !== "LOCAL") throw notFound();
  if (doc.status !== "QUARANTINED" || !doc.quarantineStorageKey) {
    throw new DomainError("ACTION_NOT_ALLOWED", "This upload is already finished.");
  }
  // A file for a submitted or decided application is never stored, even when its intent pre-dates the lock.
  const owner = await db().seller.findUniqueOrThrow({ where: { id: doc.sellerId }, select: { status: true } });
  if (!isEditable(owner.status)) throw lockedApplication();
  if (normalizeMime(contentType) !== doc.mimeType) {
    throw new DomainError("VALIDATION_ERROR", "The file type does not match the upload.");
  }
  if (bytes.length !== doc.sizeBytes || bytes.length > MAX_KYC_BYTES) {
    throw new DomainError("VALIDATION_ERROR", "The file size does not match the upload.");
  }
  await storage.putQuarantine(doc.quarantineStorageKey, bytes, doc.mimeType);
}

/** Decode and re-encode one image. Output has no metadata and a bounded size. */
async function sanitizeImage(input: Buffer, mime: keyof typeof IMAGE_FORMAT): Promise<Buffer> {
  if (!SIGNATURES[mime]?.(input)) throw new KycRejection("The file is not the type it claims to be.");
  if (input.includes("%PDF-") || ACTIVE_CONTENT.test(input.toString("latin1").toLowerCase())) {
    throw new KycRejection("This file contains content that is not accepted.");
  }
  let meta: Metadata;
  try {
    // Header only: dimensions are judged before any pixel is decoded.
    meta = await sharp(input, { limitInputPixels: false, failOn: "error" }).metadata();
  } catch {
    throw new KycRejection(UNREADABLE_IMAGE);
  }
  if (meta.format !== IMAGE_FORMAT[mime]) throw new KycRejection("The file is not the image type it claims to be.");
  if ((meta.pages ?? 1) > 1) throw new KycRejection("Animated images are not accepted.");
  const width = meta.autoOrient?.width ?? meta.width ?? 0;
  const height = meta.autoOrient?.height ?? meta.height ?? 0;
  if (width < MIN_EDGE || height < MIN_EDGE) throw new KycRejection("Images must be at least " + MIN_EDGE + " × " + MIN_EDGE + " pixels.");
  if (width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) throw new KycRejection("This image is too large in pixels.");
  try {
    return await sharp(input, { limitInputPixels: MAX_PIXELS, failOn: "error" })
      .rotate()
      .resize({ width: OUTPUT_EDGE, height: OUTPUT_EDGE, fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer();
  } catch {
    throw new KycRejection(UNREADABLE_IMAGE);
  }
}

async function flattenPdf(pdfBytes: Buffer): Promise<Buffer[]> {
  let pages: Buffer[];
  try {
    pages = await pdfFlattenerAdapter().flattenPdf({
      pdfBytes, maxPages: MAX_PDF_PAGES, maxPixelsPerPage: MAX_PIXELS, timeoutMs: FLATTEN_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof DomainError) throw error;
    const rejection = error instanceof Error ? FLATTENER_REJECTIONS[error.message] : undefined;
    if (rejection) throw new KycRejection(rejection);
    // Outage or malformed provider reply: nothing is judged about the file, so it can retry.
    throw new DomainError("PROVIDER_UNAVAILABLE", "Document processing is unavailable. Try again shortly.");
  }
  if (!Array.isArray(pages) || pages.length < 1 || pages.length > MAX_PDF_PAGES ||
      !pages.every(page => Buffer.isBuffer(page) && page.length <= MAX_PAGE_BYTES)) {
    throw new KycRejection("This PDF could not be converted.");
  }
  const clean: Buffer[] = [];
  for (const page of pages) clean.push(await sanitizeImage(page, "image/png")); // one at a time: bounded memory
  return clean;
}

async function buildPages(doc: SellerKycDocument, bytes: Buffer): Promise<Buffer[]> {
  if (bytes.length === 0) throw new KycRejection("The uploaded file is empty.");
  if (bytes.length !== doc.sizeBytes || bytes.length > MAX_KYC_BYTES) throw new KycRejection("The uploaded file does not match its declared size.");
  const mime = doc.mimeType as KycMime;
  if (mime === "application/pdf") {
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new KycRejection("This file is not a PDF.");
    return flattenPdf(bytes);
  }
  return [await sanitizeImage(bytes, mime)];
}

const view = (doc: Pick<SellerKycDocument, "id" | "docType" | "status" | "artifactPages">) => ({
  docId: doc.id, docType: doc.docType, status: doc.status, artifactPages: doc.artifactPages,
});

function vendorReject(reason: string) {
  return new DomainError("VALIDATION_ERROR", reason, { fieldErrors: [{ field: "file", message: reason }] });
}

/** Best effort: if it fails the stored key stays set and the purge job removes the file. */
async function dropQuarantine(storage: KycStorage, doc: Pick<SellerKycDocument, "id" | "quarantineStorageKey">) {
  const key = doc.quarantineStorageKey;
  if (!key) return;
  try {
    await storage.deleteQuarantine(key);
    await db().sellerKycDocument.updateMany({ where: { id: doc.id, quarantineStorageKey: key }, data: { quarantineStorageKey: null } });
  } catch {
    logEvent("warn", "kyc_quarantine_cleanup_failed", { docId: doc.id });
  }
}

async function settled(storage: KycStorage, doc: SellerKycDocument) {
  await dropQuarantine(storage, doc);
  if (doc.status === "REJECTED") throw vendorReject(doc.rejectionReason ?? "This file was rejected.");
  return view(doc);
}

async function reject(storage: KycStorage, ctx: VendorContext, doc: SellerKycDocument, reason: string, requestId: string | null) {
  const updated = await transaction(async (tx) => {
    const changed = await tx.sellerKycDocument.updateMany({
      where: { id: doc.id, status: "QUARANTINED" }, data: { status: "REJECTED", rejectionReason: reason },
    });
    if (changed.count !== 1) return false;
    await enqueueKycPurge(tx, { docId: doc.id, reason: "REJECTED" });
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "seller_kyc_document", entityId: doc.id,
      action: "VENDOR_KYC_REJECTED", after: { reason }, requestId,
    });
    return true;
  });
  const current = await db().sellerKycDocument.findUniqueOrThrow({ where: { id: doc.id } });
  // If submission retired this file during conversion, fail closed rather than returning SUPERSEDED as success.
  if (!updated && (current.status === "SUPERSEDED" || current.status === "PURGED")) throw lockedApplication();
  return settled(storage, current);
}

export const EDITABLE_SELLER_STATUSES = ["DRAFT", "REJECTED"];
const isEditable = (status: string) => EDITABLE_SELLER_STATUSES.includes(status);
const lockedApplication = () => new DomainError("ACTION_NOT_ALLOWED", "This application can no longer be edited.");

/** A previous attempt may have written this exact page before its connection failed. */
async function putOrVerify(storage: KycStorage, key: string, page: Buffer) {
  try {
    await storage.putReviewedImmutable(key, page, "image/png");
  } catch (error) {
    const existing = await storage.readReviewed(key);
    if (!existing) throw error;
    if (!existing.equals(page)) {
      throw new DomainError("ACTION_NOT_ALLOWED", "This upload needs staff investigation.");
    }
  }
}

/**
 * Validates the quarantined upload and, only if it is clean, writes the re-encoded pages
 * to the reviewed bucket. Calling it again returns the same result.
 */
export async function finalizeKycDocument(ctx: VendorContext, docId: string, requestId: string | null) {
  const doc = await ownDocument(ctx, docId);
  const storage = kycStorage();
  // Fail closed on purged evidence or unpromoted/quarantine-bearing retired rows so delayed purge keys
  // are never cleared early and HTTP 200 never returns contract-invalid "PURGED" or null-page states.
  if (
    doc.status === "PURGED" ||
    (doc.status === "SUPERSEDED" && (doc.artifactPages === null || doc.quarantineStorageKey !== null))
  ) {
    throw lockedApplication();
  }
  if (doc.status !== "QUARANTINED") return settled(storage, doc);
  // A submitted application is frozen for review. Checked again under the seller lock before promotion.
  const owner = await db().seller.findUniqueOrThrow({ where: { id: doc.sellerId }, select: { status: true } });
  if (!isEditable(owner.status)) throw lockedApplication();
  if (!doc.quarantineStorageKey) throw new DomainError("ACTION_NOT_ALLOWED", "This upload has no file.");
  const bytes = await storage.readQuarantine(doc.quarantineStorageKey);
  if (!bytes) throw new DomainError("VALIDATION_ERROR", "Upload the file before finishing.");

  let pages: Buffer[];
  try {
    pages = await buildPages(doc, bytes);
  } catch (error) {
    if (error instanceof KycRejection) return reject(storage, ctx, doc, error.message, requestId);
    throw error;
  }

  const prefix = prefixOf(doc);
  // Bind retries to the whole sanitized document before writing any page. Leave
  // artifactPages null until promotion so an incomplete set can never be read.
  const digest = kycArtifactDigest(pages);
  const reserved = await db().sellerKycDocument.updateMany({
    where: { id: doc.id, status: "QUARANTINED", reviewedStorageKey: null },
    data: { reviewedStorageKey: prefix, artifactDigestSha256: digest },
  });
  if (reserved.count !== 1) {
    const latest = await db().sellerKycDocument.findUniqueOrThrow({ where: { id: doc.id } });
    // Retired while this call was converting it (the application was submitted): nothing was written.
    if (latest.status === "SUPERSEDED" || latest.status === "PURGED") throw lockedApplication();
    if (latest.status !== "QUARANTINED") return settled(storage, latest);
    if (latest.reviewedStorageKey !== prefix || latest.artifactDigestSha256 !== digest) {
      throw new DomainError("ACTION_NOT_ALLOWED", "This upload cannot be finalized.");
    }
  }
  for (const [index, page] of pages.entries()) await putOrVerify(storage, prefix + "/p" + (index + 1) + ".png", page);

  const promoted = await transaction(async (tx) => {
    // Lock order everywhere: the seller row first, then the per-document-type advisory lock. Submission
    // and staff decisions take the seller row too, so a promotion cannot land inside a review.
    const [lockedSeller] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM commerce.sellers WHERE id = ${doc.sellerId}::uuid FOR UPDATE`;
    // One promotion per seller and document type at a time, so exactly one stays current.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"beautybox:kyc:" + doc.sellerId + ":" + doc.docType}))`;
    if (!lockedSeller || !isEditable(lockedSeller.status)) {
      // Too late: the application was submitted or decided while this file was processed. Retire only
      // this file; the purge job removes every page already written, even if storage fails right now.
      const retired = await tx.sellerKycDocument.updateMany({
        where: { id: doc.id, status: "QUARANTINED", reviewedStorageKey: prefix, artifactDigestSha256: digest },
        data: { status: "SUPERSEDED", artifactPages: pages.length },
      });
      if (retired.count === 1) await enqueueKycPurge(tx, { docId: doc.id, reason: "SUPERSEDED" });
      return "STALE_SELLER" as const;
    }
    const changed = await tx.sellerKycDocument.updateMany({
      where: { id: doc.id, status: "QUARANTINED", reviewedStorageKey: prefix, artifactDigestSha256: digest },
      data: { status: "REVIEW_READY", artifactPages: pages.length },
    });
    if (changed.count !== 1) return "LOST" as const;
    const older = await tx.sellerKycDocument.findMany({
      where: { sellerId: doc.sellerId, docType: doc.docType, status: "REVIEW_READY", id: { not: doc.id } },
      select: { id: true },
    });
    for (const { id } of older) {
      await tx.sellerKycDocument.update({ where: { id }, data: { status: "SUPERSEDED" } });
      await enqueueKycPurge(tx, { docId: id, reason: "SUPERSEDED" });
    }
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "seller_kyc_document", entityId: doc.id,
      // pageBytes: what a reviewer downloads to open every page (Staff → Vendors shows it before opening one).
      action: "VENDOR_KYC_PROMOTED", after: { pages: pages.length, pageBytes: pages.reduce((sum, page) => sum + page.length, 0), digest, superseded: older.length }, requestId,
    });
    return "PROMOTED" as const;
  });
  if (promoted === "STALE_SELLER") throw lockedApplication();
  const current = await db().sellerKycDocument.findUniqueOrThrow({ where: { id: doc.id } });
  if (promoted === "LOST" && current.reviewedStorageKey !== prefix) {
    // Someone else settled this document without these pages: nothing references them.
    for (let page = 1; page <= pages.length; page++) {
      await storage.deleteReviewed(prefix + "/p" + page + ".png").catch(() => undefined);
    }
  }
  // Retired while this call was writing its pages (submission or the abandoned-upload sweep): fail closed.
  // Any page already written stays referenced by the row and is removed by its purge job.
  if (promoted === "LOST" && (current.status === "SUPERSEDED" || current.status === "PURGED")) throw lockedApplication();
  return settled(storage, current);
}

/** Only evidence staff can act on is readable. Superseded, quarantined and purged files are not. */
const READABLE_KYC_STATUSES = new Set<KycDocStatus>(["REVIEW_READY", "APPROVED", "REJECTED"]);

/** Staff read of one verified page. Every page is re-hashed on every read. */
export async function readReviewedKycArtifact(staff: StaffIdentity, sellerId: string, docId: string, page: number) {
  if (!can(staff.role, "vendors.readKyc")) throw new DomainError("FORBIDDEN", "Your role does not allow viewing identity documents.");
  const doc = isUuid(sellerId) && isUuid(docId)
    ? await db().sellerKycDocument.findFirst({ where: { id: docId, sellerId } })
    : null;
  if (
    !doc?.reviewedStorageKey || !doc.artifactDigestSha256 || !doc.artifactPages ||
    !READABLE_KYC_STATUSES.has(doc.status) ||
    !Number.isInteger(page) || page < 1 || page > doc.artifactPages
  ) throw notFound();

  const storage = kycStorage();
  const pages: Buffer[] = [];
  for (let n = 1; n <= doc.artifactPages; n++) {
    const bytes = await storage.readReviewed(doc.reviewedStorageKey + "/p" + n + ".png");
    if (bytes) pages.push(bytes);
  }
  if (pages.length !== doc.artifactPages || !constantTimeEqual(kycArtifactDigest(pages), doc.artifactDigestSha256)) {
    logEvent("error", "kyc_integrity_failed", { docId: doc.id });
    throw new DomainError("INTERNAL_ERROR", "This document failed an integrity check and cannot be shown.");
  }
  await transaction((tx) =>
    audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "seller_kyc_document", entityId: doc.id,
      action: "VENDOR_KYC_VIEWED", after: { sellerId, page },
    }),
  );
  const bytes = pages[page - 1]!;
  return {
    bytes,
    pages: doc.artifactPages,
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(bytes.length),
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      ETag: '"' + doc.artifactDigestSha256 + '"',
    },
  };
}
