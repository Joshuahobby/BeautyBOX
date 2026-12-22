import { HOURS_PRESETS } from "@/lib/weekly-hours";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { kycStorage, mediaStorage, setAdaptersForTests } from "@/adapters/registry";
import type { LocalMediaStorage } from "@/adapters/storage/local";
import { createCategory, createProduct, seedBaseConfiguration } from "@/modules/dev/fixtures";
import { runDueJobs } from "@/modules/jobs/worker";
import { updateSettings } from "@/modules/settings/admin";
import type { SettingsInput } from "@/modules/settings/admin";
import { currentSettings } from "@/modules/settings/settings";
import { DomainError } from "@/modules/shared/errors";
import { applyVendorDecision, resetVendorMfa, updateVendorCommercial } from "@/modules/staff/vendors";
import type { StaffIdentity } from "@/modules/staff/identity";
import { requireEligibleVendorContext } from "@/modules/vendors/identity";
import { createKycUploadIntent, finalizeKycDocument, kycArtifactDigest, uploadLocalKycQuarantine } from "@/modules/vendors/kyc";
import { markVendorMfaVerified, resetVendorMfaByAdmin } from "@/modules/vendors/mfa";
import { issueVendorOnboardingStepUp, submitVendorOnboarding } from "@/modules/vendors/onboarding";
import { decryptField, encryptField } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { maskPhone } from "@/modules/shared/phone";
import { AGREEMENT_VERSION, vendorSubmitInput } from "@/server/http/vendor-schemas";
import * as listRoute from "@/app/api/v1/staff/vendors/route";
import * as detailRoute from "@/app/api/v1/staff/vendors/[sellerId]/route";
import * as decisionRoute from "@/app/api/v1/staff/vendors/[sellerId]/decision/route";
import * as kycRoute from "@/app/api/v1/staff/vendors/[sellerId]/kyc/[docId]/route";
import * as mfaRoute from "@/app/api/v1/staff/vendors/[sellerId]/mfa-reset/route";
import * as settingsRoute from "@/app/api/v1/staff/settings/route";
import { now } from "@/modules/shared/clock";
import { advanceSeconds, ownerQuery, resetDatabase } from "./harness";

// Staff vendor review console (Phase 2 M1, Task 6): queue, detail, decisions, commercial overrides,
// two-step reset, identity-document reads and the vendor-related settings switches. Everything runs
// against the real test database through the real route handlers.

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Role = "ADMIN" | "OPERATIONS" | "FINANCE" | "SUPPORT";
type CallOptions = { as?: string; body?: unknown; params?: Record<string, string>; key?: string | null; origin?: boolean };

const origin = () => process.env.APP_ORIGIN!;
const tokenKey = () => `test-${randomUUID()}`;
let authAdmin: FakeAuthAdminAdapter;
const turnstile = { verify: async ({ token }: { token: string }) => token === "test-pass" };

async function call(handler: unknown, method: string, path: string, opts: CallOptions = {}) {
  const headers: Record<string, string> = {};
  if (opts.origin !== false) headers.origin = origin();
  if (opts.as) headers["x-test-staff"] = opts.as;
  if (method !== "GET") {
    headers["content-type"] = "application/json";
    if (opts.key !== null) headers["idempotency-key"] = opts.key ?? tokenKey();
  }
  const response = await (handler as Handler)(
    new NextRequest(`${origin()}/api/v1${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
    { params: Promise.resolve(opts.params ?? {}) },
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  const isJson = (response.headers.get("content-type") ?? "").includes("json");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, headers: response.headers, bytes, body: (isJson && bytes.length ? JSON.parse(bytes.toString("utf8")) : null) as Record<string, any> };
}

const staffCache = new Map<Role, string>();
async function staff(role: Role) {
  const cached = staffCache.get(role);
  if (cached) return cached;
  const authUserId = randomUUID();
  await db().staffMember.create({ data: { authUserId, email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`, displayName: `Test ${role}`, role } });
  const header = `${authUserId}:aal2`;
  staffCache.set(role, header);
  return header;
}

async function adminIdentity(): Promise<StaffIdentity> {
  const authUserId = (await staff("ADMIN")).split(":")[0]!;
  const row = await db().staffMember.findFirstOrThrow({ where: { authUserId } });
  return { staffId: row.id, authUserId, role: "ADMIN", roleVersion: row.roleVersion, displayName: row.displayName, email: row.email };
}

const PHONE = "+250788123456";
const TIN = "123456789";
const PAYOUT = "+250788123457";
const png = (color: string) => sharp({ create: { width: 400, height: 400, channels: 3, background: color } }).png().toBuffer();

async function seedDoc(sellerId: string, docType: string, status = "REVIEW_READY", pages = 1) {
  const docId = randomUUID();
  const prefix = `reviewed/${sellerId}/${docId}`;
  const buffers: Buffer[] = [];
  for (let n = 1; n <= pages; n++) {
    const page = await png(n === 1 ? "teal" : "navy");
    buffers.push(page);
    await kycStorage().putReviewedImmutable(`${prefix}/p${n}.png`, page, "image/png");
  }
  return db().sellerKycDocument.create({
    data: {
      id: docId, sellerId, docType: docType as never, status: status as never, mimeType: "image/png", sizeBytes: buffers[0]!.length,
      uploadedByAuthUserId: randomUUID(), reviewedStorageKey: prefix, artifactDigestSha256: kycArtifactDigest(buffers), artifactPages: pages,
    },
  });
}

type SeedOptions = {
  status?: string; entity?: "REGISTERED_BUSINESS" | "INDIVIDUAL" | null; docs?: string[] | null; dispatch?: boolean; agreement?: boolean;
  payout?: boolean; isPaused?: boolean;
};

async function seedVendor(over: SeedOptions = {}) {
  const authUserId = randomUUID();
  const tag = randomUUID().slice(0, 8);
  const entity = over.entity === undefined ? "REGISTERED_BUSINESS" : over.entity;
  const seller = await db().seller.create({
    data: {
      name: `Amina Beauty ${tag}`, kycHolderName: "Amina Uwase", type: "THIRD_PARTY", status: (over.status ?? "PENDING_APPROVAL") as never, isActive: true, isPaused: over.isPaused ?? false,
      slug: `amina-${tag}`, neighborhood: "Remera", entityType: entity, bio: "Skincare made in Kigali.",
      contactEmail: `vendor-${tag}@example.test`, contactPhoneEncrypted: encryptField(PHONE), contactPhoneMasked: maskPhone(PHONE),
      businessTinEncrypted: entity === "REGISTERED_BUSINESS" ? encryptField(TIN) : null,
      ...(over.payout === false ? {} : {
        payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField(PAYOUT), payoutDestinationMasked: maskPhone(PAYOUT), payoutAccountHolderName: "Amina Uwase",
      }),
      draftDispatch: { label: "Amina studio", addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1, hours: HOURS_PRESETS.MON_SAT.hours },
      ...(over.agreement === false ? {} : { agreementVersion: AGREEMENT_VERSION, agreementAcceptedAt: new Date() }),
      lastSubmittedAt: new Date(), onboardingStep: 4,
      memberships: { create: { authUserId, email: `owner-${tag}@example.test`, displayName: "Amina", role: "OWNER", mfaState: "VERIFIED_REQUIRED" } },
    },
  });
  if (over.dispatch !== false) {
    await db().dispatchLocation.create({
      data: {
        sellerId: seller.id, label: "Amina studio", addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1, isActive: true,
        approvalState: "PROPOSED", dataOrigin: "VERIFIED", parcelRules: { maxTotalUnits: 20 },
      },
    });
  }
  const docTypes = over.docs === undefined ? (entity === "INDIVIDUAL" ? ["NATIONAL_ID"] : ["RDB_CERTIFICATE", "TIN_CERTIFICATE"]) : (over.docs ?? []);
  const docs = [];
  for (const docType of docTypes) docs.push(await seedDoc(seller.id, docType));
  return { seller, authUserId, docs };
}

async function setSettings(patch: Record<string, unknown>) {
  const settings = await currentSettings();
  await db().settingsVersion.create({
    data: {
      ...settings, id: randomUUID(), version: settings.version + 1, createdAt: new Date(),
      supportContact: settings.supportContact ?? undefined, reason: "Test settings", ...patch,
    },
  });
}

const decideRaw = (sellerId: string, body: Record<string, unknown>, as?: string, key?: string | null) =>
  call(decisionRoute.POST, "POST", `/staff/vendors/${sellerId}/decision`, { as, params: { sellerId }, body, key });
/** The documents a reviewer has on screen: an approval names them with the digest of what was shown. */
async function shownDocuments(sellerId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(sellerId)) return [];
  const rows = await db().sellerKycDocument.findMany({
    where: { sellerId, status: { in: ["REVIEW_READY", "APPROVED"] }, artifactDigestSha256: { not: null } }, orderBy: { createdAt: "asc" },
  });
  return rows.map((row) => ({ docId: row.id, sha256: row.artifactDigestSha256! }));
}
const decide = async (sellerId: string, body: Record<string, unknown>, as?: string, key?: string | null) =>
  decideRaw(sellerId, body.decision === "APPROVE" ? { documents: await shownDocuments(sellerId), ...body } : body, as, key);
const seller = (id: string) => db().seller.findUniqueOrThrow({ where: { id } });
const jobs = (type: string) => db().outboxJob.findMany({ where: { type: type as never } });
const everything = async () => JSON.stringify(await db().auditEvent.findMany());

let firstParty: { id: string };

// A submission needs a step-up code, and a code is only issued while e-mail can be sent.
const email = new FakeEmailAdapter({ persist: false });

beforeEach(async () => {
  await resetDatabase();
  staffCache.clear();
  const base = await seedBaseConfiguration();
  firstParty = base.seller;
  await createCategory({ slug: "skincare", title: "Skincare" });
  authAdmin = new FakeAuthAdminAdapter();
  setAdaptersForTests({ authAdmin, turnstile, email });
});
afterEach(() => {
  vi.restoreAllMocks();
  setAdaptersForTests({});
});

describe("queue and detail", () => {
  it("lets every staff role read the queue, but only third-party shops are listed and ordered oldest submission first", async () => {
    const older = await seedVendor();
    await db().seller.update({ where: { id: older.seller.id }, data: { lastSubmittedAt: new Date(Date.now() - 86_400_000) } });
    const newer = await seedVendor();
    const approved = await seedVendor({ status: "APPROVED" });
    for (const role of ["ADMIN", "OPERATIONS", "FINANCE", "SUPPORT"] as const) {
      const list = await call(listRoute.GET, "GET", "/staff/vendors", { as: await staff(role) });
      expect(list.status).toBe(200);
      const ids = (list.body.items as { sellerId: string }[]).map((item) => item.sellerId);
      expect(ids).toContain(older.seller.id);
      expect(ids).not.toContain(firstParty.id);
    }
    const pending = await call(listRoute.GET, "GET", "/staff/vendors?status=PENDING_APPROVAL", { as: await staff("OPERATIONS") });
    const pendingIds = (pending.body.items as { sellerId: string }[]).map((item) => item.sellerId);
    expect(pendingIds).toEqual([older.seller.id, newer.seller.id]);
    expect(pendingIds).not.toContain(approved.seller.id);
    expect(pending.body.nextCursor).toBeNull();
    expect(pending.headers.get("cache-control")).toContain("no-store");

    const page = await call(listRoute.GET, "GET", "/staff/vendors?limit=2", { as: await staff("ADMIN") });
    expect(page.body.items).toHaveLength(2);
    expect(typeof page.body.nextCursor).toBe("string");
    const next = await call(listRoute.GET, "GET", `/staff/vendors?limit=2&cursor=${page.body.nextCursor}`, { as: await staff("ADMIN") });
    expect(next.body.items).toHaveLength(1);
    expect(next.body.nextCursor).toBeNull();

    const search = await call(listRoute.GET, "GET", `/staff/vendors?q=${encodeURIComponent(older.seller.slug!)}`, { as: await staff("SUPPORT") });
    expect((search.body.items as unknown[]).length).toBe(1);
    expect((await call(listRoute.GET, "GET", "/staff/vendors?status=BOGUS", { as: await staff("ADMIN") })).status).toBe(422);
    expect((await call(listRoute.GET, "GET", "/staff/vendors?limit=0", { as: await staff("ADMIN") })).status).toBe(422);
    expect((await call(listRoute.GET, "GET", "/staff/vendors")).status).toBe(401);
  });

  it("pages through every shop exactly once, including shops that never submitted", async () => {
    const expected: string[] = [];
    for (let n = 0; n < 4; n++) expected.push((await seedVendor()).seller.id);
    for (let n = 0; n < 3; n++) {
      const draft = await seedVendor({ status: "DRAFT" });
      await db().seller.update({ where: { id: draft.seller.id }, data: { lastSubmittedAt: null } });
      expected.push(draft.seller.id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let round = 0; round < 10; round++) {
      const page: Awaited<ReturnType<typeof call>> = await call(listRoute.GET, "GET", `/staff/vendors?limit=2${cursor ? `&cursor=${cursor}` : ""}`, { as: await staff("ADMIN") });
      seen.push(...(page.body.items as { sellerId: string }[]).map((item) => item.sellerId));
      cursor = page.body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(7);
    expect([...seen].sort()).toEqual([...expected].sort());
  });

  it("returns masked detail, readiness and KYC metadata only to staff who may read identity documents", async () => {
    const vendor = await seedVendor();
    const sellerId = vendor.seller.id;
    // A file refused when it was uploaded never produced pages, so staff are not shown it.
    await db().sellerKycDocument.create({
      data: { sellerId, docType: "PASSPORT", status: "REJECTED", mimeType: "image/png", sizeBytes: 5, uploadedByAuthUserId: randomUUID(), rejectionReason: "Not an image." },
    });
    for (const role of ["ADMIN", "OPERATIONS"] as const) {
      const detail = await call(detailRoute.GET, "GET", `/staff/vendors/${sellerId}`, { as: await staff(role), params: { sellerId } });
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({
        sellerId, status: "PENDING_APPROVAL", entityType: "REGISTERED_BUSINESS", contactPhoneMasked: "+250 7•• ••• 456", businessTinMasked: "•••••6789",
        payout: { method: "MTN_MOMO_RWA", destinationMasked: "+250 7•• ••• 457", accountHolderName: "Amina Uwase" },
        dispatch: { label: "Amina studio" }, agreement: { version: AGREEMENT_VERSION }, canViewKyc: true,
        readiness: { complete: true, missing: [] }, version: 1,
      });
      expect(detail.body.kycDocuments).toHaveLength(2);
      expect(detail.body.kycDocuments[0]).toMatchObject({ status: "REVIEW_READY", artifactPages: 1, mimeType: "image/png" });
      expect(detail.body.kycDocuments[0].artifactPath).toBe(`/api/v1/staff/vendors/${sellerId}/kyc/${detail.body.kycDocuments[0].docId}`);
    }
    for (const role of ["FINANCE", "SUPPORT"] as const) {
      const detail = await call(detailRoute.GET, "GET", `/staff/vendors/${sellerId}`, { as: await staff(role), params: { sellerId } });
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({ canViewKyc: false, kycDocuments: [] });
    }
  });

  it("never returns raw personal data, ciphertext or storage keys", async () => {
    const vendor = await seedVendor();
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const outputs = [
      JSON.stringify((await call(listRoute.GET, "GET", "/staff/vendors", { as: admin })).body),
      JSON.stringify((await call(detailRoute.GET, "GET", `/staff/vendors/${sellerId}`, { as: admin, params: { sellerId } })).body),
      JSON.stringify((await call(kycRoute.GET, "GET", `/staff/vendors/${sellerId}/kyc/${vendor.docs[0]!.id}?meta=1`, { as: admin, params: { sellerId, docId: vendor.docs[0]!.id } })).body),
    ];
    const approved = await decide(sellerId, { expectedVersion: 1, decision: "APPROVE", reason: "Documents match." }, admin);
    expect(approved.status).toBe(200);
    outputs.push(JSON.stringify(approved.body), await everything());
    for (const text of outputs) {
      expect(text).not.toContain("788123456");
      expect(text).not.toContain("788123457");
      expect(text).not.toContain(TIN);
      expect(text).not.toMatch(/v1\.[A-Za-z0-9_-]{10,}/);
      expect(text).not.toContain("reviewed/");
      expect(text).not.toMatch(/Encrypted|StorageKey|artifactDigest/);
    }
  });

  it("treats the BeautyBOX seller, malformed ids and unknown ids as missing on every endpoint, writing nothing", async () => {
    const admin = await staff("ADMIN");
    const vendor = await seedVendor();
    const realDoc = vendor.docs[0]!.id;
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions");
    const auditBefore = await db().auditEvent.count();
    const keysBefore = await db().idempotencyRecord.count();
    const reason = "Checked the file.";

    for (const sellerId of [firstParty.id, "not-a-uuid", randomUUID()]) {
      const params = { sellerId };
      const results = {
        detail: await call(detailRoute.GET, "GET", `/staff/vendors/${sellerId}`, { as: admin, params }),
        patch: await call(detailRoute.PATCH, "PATCH", `/staff/vendors/${sellerId}`, { as: admin, params, body: { expectedVersion: 1, reason, trustedAutoPublish: true } }),
        decision: await decide(sellerId, { expectedVersion: 1, decision: "APPROVE", reason }, admin),
        reset: await call(mfaRoute.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { as: admin, params, body: { reason } }),
        kycMeta: await call(kycRoute.GET, "GET", `/staff/vendors/${sellerId}/kyc/${realDoc}?meta=1`, { as: admin, params: { sellerId, docId: realDoc } }),
        kycPage: await call(kycRoute.GET, "GET", `/staff/vendors/${sellerId}/kyc/${realDoc}?page=1`, { as: admin, params: { sellerId, docId: realDoc } }),
      };
      for (const [name, result] of Object.entries(results)) expect(result.status, `${sellerId} ${name}`).toBe(404);
    }
    // A real third-party shop with a malformed or unknown document id.
    const real = vendor.seller.id;
    for (const docId of ["nope", randomUUID()]) {
      for (const query of ["?meta=1", "?page=1"]) {
        const result = await call(kycRoute.GET, "GET", `/staff/vendors/${real}/kyc/${docId}${query}`, { as: admin, params: { sellerId: real, docId } });
        expect(result.status, `${docId}${query}`).toBe(404);
      }
    }
    expect(revoke).not.toHaveBeenCalled();
    expect(await db().auditEvent.count()).toBe(auditBefore);
    expect(await db().idempotencyRecord.count()).toBe(keysBefore);
    expect(await seller(real)).toMatchObject({ status: "PENDING_APPROVAL", version: 1, trustedAutoPublish: false });
  });
});

describe("decisions", () => {
  it("approves a complete application, marking documents and the dispatch location, and notifies the owner", async () => {
    const vendor = await seedVendor();
    const sellerId = vendor.seller.id;
    const ops = await staff("OPERATIONS");
    const key = tokenKey();
    const approved = await decide(sellerId, { expectedVersion: 1, decision: "APPROVE", reason: "  Documents match.  " }, ops, key);
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ sellerId, status: "APPROVED", isPaused: false, version: 2, reviewNote: null });
    const row = await seller(sellerId);
    expect(row).toMatchObject({ status: "APPROVED", isPaused: false, pauseReason: null, version: 2, reviewNote: null });
    expect(row.reviewedByStaffId).not.toBeNull();
    expect(row.reviewedAt).not.toBeNull();
    const docs = await db().sellerKycDocument.findMany({ where: { sellerId } });
    expect(docs.map((doc) => doc.status)).toEqual(["APPROVED", "APPROVED"]);
    expect(docs.every((doc) => doc.reviewedByStaffId === row.reviewedByStaffId && doc.reviewedAt)).toBe(true);
    expect((await db().dispatchLocation.findFirstOrThrow({ where: { sellerId } })).approvalState).toBe("APPROVED");
    const mail = await db().vendorNotification.findMany({ where: { sellerId, eventType: "VENDOR_APPROVED" } });
    expect(mail).toHaveLength(1);
    expect(mail[0]!.dedupeKey).toBe(`vendor-decision:${sellerId}:2:APPROVED`);
    expect(mail[0]!.recipientEmail).toMatch(/^owner-/);
    const audit = await db().auditEvent.findMany({ where: { action: "VENDOR_APPROVED", entityId: sellerId } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ reason: "Documents match.", actorType: "STAFF" });
    expect(audit[0]!.beforeSummary).toMatchObject({ status: "PENDING_APPROVAL" });
    expect(audit[0]!.afterSummary).toMatchObject({ status: "APPROVED" });

    // The same request replays without a second effect; the same key for another decision conflicts.
    const replay = await decide(sellerId, { expectedVersion: 1, decision: "APPROVE", reason: "  Documents match.  " }, ops, key);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ status: "APPROVED", version: 2 });
    expect(await db().auditEvent.count({ where: { action: "VENDOR_APPROVED", entityId: sellerId } })).toBe(1);
    expect(await db().vendorNotification.count({ where: { sellerId, eventType: "VENDOR_APPROVED" } })).toBe(1);
    const conflict = await decide(sellerId, { expectedVersion: 1, decision: "REJECT", reason: "Different" }, ops, key);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("approves an individual with an identity document and refuses incomplete applications with field errors", async () => {
    const individual = await seedVendor({ entity: "INDIVIDUAL" });
    const admin = await staff("ADMIN");
    expect((await decide(individual.seller.id, { expectedVersion: 1, decision: "APPROVE", reason: "ID matches." }, admin)).status).toBe(200);

    const cases: [string, SeedOptions, string][] = [
      ["a missing TIN certificate", { docs: ["RDB_CERTIFICATE"] }, "documents.TIN_CERTIFICATE"],
      ["no identity document", { entity: "INDIVIDUAL", docs: [] }, "documents.IDENTITY"],
      ["no payout details", { payout: false }, "payout"],
      ["no dispatch location", { dispatch: false }, "dispatch"],
      ["no agreement", { agreement: false }, "agreement"],
      ["no entity type", { entity: null }, "entityType"],
    ];
    for (const [label, over, field] of cases) {
      const vendor = await seedVendor(over);
      const result = await decide(vendor.seller.id, { expectedVersion: 1, decision: "APPROVE", reason: "Try" }, admin);
      expect(result.status, label).toBe(422);
      expect(result.body.fieldErrors.map((e: { field: string }) => e.field), label).toContain(field);
      expect(await seller(vendor.seller.id), label).toMatchObject({ status: "PENDING_APPROVAL", version: 1 });
      expect(await db().vendorNotification.count({ where: { sellerId: vendor.seller.id } }), label).toBe(0);
    }
    // A superseded or rejected document does not count as usable evidence.
    const stale = await seedVendor({ docs: ["RDB_CERTIFICATE"] });
    await seedDoc(stale.seller.id, "TIN_CERTIFICATE", "REJECTED");
    expect((await decide(stale.seller.id, { expectedVersion: 1, decision: "APPROVE", reason: "Try" }, admin)).status).toBe(422);
  });

  it("rejects with the reason, keeps the feedback for the vendor and schedules the document purge", async () => {
    const vendor = await seedVendor();
    const sellerId = vendor.seller.id;
    const result = await decide(sellerId, { expectedVersion: 1, decision: "REJECT", reason: "The certificate is unreadable." }, await staff("OPERATIONS"));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: "REJECTED", reviewNote: "The certificate is unreadable.", version: 2 });
    const docs = await db().sellerKycDocument.findMany({ where: { sellerId } });
    expect(docs.map((doc) => doc.status)).toEqual(["REJECTED", "REJECTED"]);
    expect(docs.every((doc) => doc.rejectionReason === "The certificate is unreadable.")).toBe(true);
    const purge = await jobs("KYC_PURGE");
    expect(purge.map((job) => job.entityId).sort()).toEqual(vendor.docs.map((doc) => doc.id).sort());
    expect(purge.every((job) => (job.payload as { reason: string }).reason === "REJECTED")).toBe(true);
    expect(await db().vendorNotification.count({ where: { sellerId, eventType: "VENDOR_REJECTED" } })).toBe(1);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_REJECTED", entityId: sellerId } })).toBe(1);
    expect((await seller(sellerId)).status).toBe("REJECTED");
  });

  it("suspends only an approved shop and resumes only a suspended one", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    expect((await decide(sellerId, { expectedVersion: 1, decision: "RESUME", reason: "Back" }, admin)).status).toBe(409);
    const suspended = await decide(sellerId, { expectedVersion: 1, decision: "SUSPEND", reason: "Counterfeit complaint." }, admin);
    expect(suspended.body).toMatchObject({ status: "SUSPENDED", isPaused: true, version: 2 });
    expect(await seller(sellerId)).toMatchObject({ status: "SUSPENDED", isPaused: true, pauseReason: "Counterfeit complaint." });
    expect((await decide(sellerId, { expectedVersion: 2, decision: "SUSPEND", reason: "Again" }, admin)).status).toBe(409);
    expect((await decide(sellerId, { expectedVersion: 2, decision: "APPROVE", reason: "No" }, admin)).status).toBe(409);
    const resumed = await decide(sellerId, { expectedVersion: 2, decision: "RESUME", reason: "Resolved." }, admin);
    expect(resumed.body).toMatchObject({ status: "APPROVED", isPaused: false, version: 3 });
    expect(await seller(sellerId)).toMatchObject({ status: "APPROVED", isPaused: false, pauseReason: null });
    for (const [type, count] of [["VENDOR_SUSPENDED", 1], ["VENDOR_RESUMED", 1]] as const) {
      expect(await db().vendorNotification.count({ where: { sellerId, eventType: type } })).toBe(count);
      expect(await db().auditEvent.count({ where: { action: type, entityId: sellerId } })).toBe(count);
    }
    // A pending application cannot be suspended or resumed, and a decided one cannot be decided again.
    const pending = await seedVendor();
    expect((await decide(pending.seller.id, { expectedVersion: 1, decision: "SUSPEND", reason: "No" }, admin)).status).toBe(409);
    const rejected = await seedVendor();
    await decide(rejected.seller.id, { expectedVersion: 1, decision: "REJECT", reason: "No" }, admin);
    expect((await decide(rejected.seller.id, { expectedVersion: 2, decision: "APPROVE", reason: "Again" }, admin)).status).toBe(409);
    expect((await decide(rejected.seller.id, { expectedVersion: 2, decision: "REJECT", reason: "Again" }, admin)).status).toBe(409);
  });

  it("is version-guarded and validated at the boundary", async () => {
    const vendor = await seedVendor();
    const sellerId = vendor.seller.id;
    const ops = await staff("OPERATIONS");
    const stale = await decide(sellerId, { expectedVersion: 5, decision: "APPROVE", reason: "Ok" }, ops);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("VERSION_CONFLICT");
    for (const body of [
      { expectedVersion: 1, decision: "CLOSE", reason: "x" },
      { expectedVersion: 1, decision: "APPROVE", reason: "   " },
      { expectedVersion: 1, decision: "APPROVE", reason: "x".repeat(501) },
      { expectedVersion: 0, decision: "APPROVE", reason: "x" },
      { expectedVersion: 1, decision: "APPROVE", reason: "x", status: "APPROVED" },
      { decision: "APPROVE", reason: "x" },
    ]) expect((await decide(sellerId, body, ops)).status).toBe(422);
    expect((await decide(sellerId, { expectedVersion: 1, decision: "APPROVE", reason: "x" }, ops, null)).status).toBe(400);
    expect((await call(decisionRoute.POST, "POST", `/staff/vendors/${sellerId}/decision`, {
      as: ops, params: { sellerId }, origin: false, body: { expectedVersion: 1, decision: "APPROVE", reason: "x" },
    })).status).toBe(403);
    expect(await seller(sellerId)).toMatchObject({ status: "PENDING_APPROVAL", version: 1 });
  });

  it("allows only administrators and operations to decide", async () => {
    const vendor = await seedVendor();
    for (const role of ["FINANCE", "SUPPORT"] as const) {
      const denied = await decide(vendor.seller.id, { expectedVersion: 1, decision: "APPROVE", reason: "x" }, await staff(role));
      expect(denied.status).toBe(403);
    }
    expect((await decide(vendor.seller.id, { expectedVersion: 1, decision: "APPROVE", reason: "x" })).status).toBe(401);
    expect(await seller(vendor.seller.id)).toMatchObject({ status: "PENDING_APPROVAL", version: 1 });
  });

  it("refuses a missing Origin or Idempotency-Key on every staff vendor write", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const writes: [unknown, string, string, Record<string, unknown>][] = [
      [decisionRoute.POST, "POST", `/staff/vendors/${sellerId}/decision`, { expectedVersion: 1, decision: "SUSPEND", reason: "Complaint." }],
      [detailRoute.PATCH, "PATCH", `/staff/vendors/${sellerId}`, { expectedVersion: 1, reason: "Terms.", trustedAutoPublish: true }],
      [mfaRoute.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { reason: "Lost authenticator." }],
    ];
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions");
    for (const [handler, method, path, body] of writes) {
      expect((await call(handler, method, path, { as: admin, params: { sellerId }, body, origin: false })).status, path + " origin").toBe(403);
      expect((await call(handler, method, path, { as: admin, params: { sellerId }, body, key: null })).status, path + " key").toBe(400);
    }
    expect(revoke).not.toHaveBeenCalled();
    expect(await seller(sellerId)).toMatchObject({ status: "APPROVED", version: 1, trustedAutoPublish: false });
    expect(await db().auditEvent.count({ where: { entityId: sellerId } })).toBe(0);
  });

  it("serialises two decisions for the same version so exactly one wins", async () => {
    const vendor = await seedVendor();
    const ops = await staff("OPERATIONS");
    const results = await Promise.all([
      decide(vendor.seller.id, { expectedVersion: 1, decision: "APPROVE", reason: "A" }, ops),
      decide(vendor.seller.id, { expectedVersion: 1, decision: "REJECT", reason: "B" }, ops),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await seller(vendor.seller.id)).version).toBe(2);
  });
});

describe("public photo copies follow seller visibility", () => {
  async function photoFor(sellerId: string, locationId: string, slug: string) {
    const { product } = await createProduct({
      sellerId, locationId, dataOrigin: "VERIFIED", brand: "Brand", description: "Reviewed", categorySlug: "skincare", slug, title: slug,
      moderationState: sellerId === firstParty.id ? "NOT_REQUIRED" : "APPROVED",
      variants: [{ sku: `${slug}-sku`, priceRwf: 5000, lots: [] }],
    });
    // A real stored photo, so the immediate public-copy sync settles instead of queueing a follow-up job.
    const storageKey = `products/${randomUUID()}.webp`;
    await mediaStorage().putPrivate(storageKey, await sharp({ create: { width: 800, height: 800, channels: 3, background: "teal" } }).webp().toBuffer(), "image/webp");
    const approved = await db().productMedia.create({
      data: { productId: product.id, storageKey, alt: "front", width: 800, height: 800, reviewState: "APPROVED" },
    });
    await db().productMedia.create({
      data: { productId: product.id, storageKey: `products/${randomUUID()}.webp`, alt: "pending", width: 800, height: 800, reviewState: "PENDING" },
    });
    return approved;
  }
  // One paginated batch job per change (M2c), never one job per photo.
  const batchScopes = async () => {
    expect(await jobs("MEDIA_PUBLIC_SYNC")).toHaveLength(0);
    const queued = await db().outboxJob.findMany({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH" }, orderBy: { createdAt: "asc" } });
    return queued.map((job) => (job.payload as { scope: unknown }).scope);
  };

  async function withProduct(status: string) {
    const vendor = await seedVendor({ status });
    // Visible to shoppers (DR-183), so approval, suspension and the marketplace switch decide below.
    await db().seller.update({ where: { id: vendor.seller.id }, data: { visibleToShoppers: true } });
    const location = await db().dispatchLocation.findFirstOrThrow({ where: { sellerId: vendor.seller.id } });
    const photo = await photoFor(vendor.seller.id, location.id, `vendor-${randomUUID().slice(0, 6)}`);
    return { vendor, photo, location };
  }

  it("queues one batch sync of the shop's photos when approval, suspension and resumption change what shoppers can see", async () => {
    await setSettings({ marketplaceEnabled: true });
    const { vendor, photo } = await withProduct("PENDING_APPROVAL");
    const admin = await staff("ADMIN");
    const sellerId = vendor.seller.id;
    const shop = { kind: "SELLER", sellerId };

    await decide(sellerId, { expectedVersion: 1, decision: "APPROVE", reason: "Ok" }, admin);
    const isPublic = () => (mediaStorage() as LocalMediaStorage).isPublic(photo.storageKey);
    expect(await batchScopes()).toEqual([shop]);
    expect(await isPublic(), "applied right after the commit").toBe(true);
    await decide(sellerId, { expectedVersion: 2, decision: "SUSPEND", reason: "Complaint" }, admin);
    expect(await batchScopes()).toEqual([shop, shop]);
    expect(await isPublic()).toBe(false);
    await decide(sellerId, { expectedVersion: 3, decision: "RESUME", reason: "Resolved" }, admin);
    expect(await batchScopes()).toEqual([shop, shop, shop]);
    expect(await isPublic()).toBe(true);
  });

  it("does not queue syncs for a rejection, or while third-party shops are not yet visible to shoppers", async () => {
    const { vendor } = await withProduct("PENDING_APPROVAL");
    const admin = await staff("ADMIN");
    await decide(vendor.seller.id, { expectedVersion: 1, decision: "APPROVE", reason: "Ok" }, admin);
    await decide(vendor.seller.id, { expectedVersion: 2, decision: "SUSPEND", reason: "Complaint" }, admin);
    expect(await batchScopes()).toEqual([]);

    await setSettings({ marketplaceEnabled: true });
    const second = await withProduct("PENDING_APPROVAL");
    await decide(second.vendor.seller.id, { expectedVersion: 1, decision: "REJECT", reason: "No" }, admin);
    expect(await batchScopes()).toEqual([]);
  });

  it("also queues one batch sync from the settings switch (third-party photos only, see phase2-m2c-media-batch)", async () => {
    const { photo } = await withProduct("APPROVED");
    const location = await db().dispatchLocation.findFirstOrThrow({ where: { sellerId: firstParty.id } });
    await photoFor(firstParty.id, location.id, "first-party-photo");
    const admin = await staff("ADMIN");
    const current = (await call(settingsRoute.GET, "GET", "/staff/settings", { as: admin })).body;
    expect(current).toMatchObject({ marketplaceEnabled: false, vendorSignupEnabled: false });
    const { version: _v, publicationBlocks: _p, ...editable } = current;

    const same = await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      as: admin, body: { expectedVersion: current.version, settings: { ...editable, vendorSignupEnabled: true }, reason: "Open sign-up only" },
    });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ vendorSignupEnabled: true, marketplaceEnabled: false });
    expect(await batchScopes()).toEqual([]);
    const marketplace = { kind: "MARKETPLACE" };

    const flipKey = tokenKey();
    const flipBody = { expectedVersion: same.body.version, settings: { ...editable, vendorSignupEnabled: true, marketplaceEnabled: true } as unknown as SettingsInput, reason: "Open the marketplace" };
    const identity = await adminIdentity();
    const flipped = await updateSettings(identity, flipBody, flipKey, null);
    expect(flipped).toMatchObject({ vendorSignupEnabled: true, marketplaceEnabled: true });
    expect(await batchScopes()).toEqual([marketplace]);
    // The first photos are applied right after the commit; the batch job does the rest.
    expect(await (mediaStorage() as LocalMediaStorage).isPublic(photo.storageKey)).toBe(true);
    // The audit trail records both switches before and after.
    const flipAudit = await db().auditEvent.findFirstOrThrow({ where: { action: "SETTINGS_UPDATED", reason: "Open the marketplace" } });
    expect(flipAudit.beforeSummary).toMatchObject({ vendorSignupEnabled: true, marketplaceEnabled: false });
    expect(flipAudit.afterSummary).toMatchObject({ vendorSignupEnabled: true, marketplaceEnabled: true });
    // Replaying the same request neither writes a new version nor queues the photos twice.
    expect(await updateSettings(identity, flipBody, flipKey, null)).toMatchObject({ marketplaceEnabled: true, version: flipped.version });
    expect(await batchScopes()).toEqual([marketplace]);
    expect(await db().auditEvent.count({ where: { action: "SETTINGS_UPDATED", reason: "Open the marketplace" } })).toBe(1);

    // Writing the same value again is not a change.
    await updateSettings(identity, { expectedVersion: flipped.version, settings: { ...editable, marketplaceEnabled: true } as unknown as SettingsInput, reason: "Unchanged" }, tokenKey(), null);
    expect(await batchScopes()).toEqual([marketplace]);

    // Closing it queues the same photos again so the public copies can be taken away.
    const closed = await call(settingsRoute.GET, "GET", "/staff/settings", { as: admin });
    await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      as: admin, body: { expectedVersion: closed.body.version, settings: { ...editable, marketplaceEnabled: false }, reason: "Close it" },
    });
    expect(await batchScopes()).toEqual([marketplace, marketplace]);
    expect(await (mediaStorage() as LocalMediaStorage).isPublic(photo.storageKey)).toBe(false);
  });

  it("keeps both switches when an older client leaves them out", async () => {
    const admin = await staff("ADMIN");
    await setSettings({ marketplaceEnabled: true, vendorSignupEnabled: true, sameDayCutoffKigali: "15:00", defaultCommissionBps: 1200 });
    const current = (await call(settingsRoute.GET, "GET", "/staff/settings", { as: admin })).body;
    const { version: _v, publicationBlocks: _p, marketplaceEnabled: _m, vendorSignupEnabled: _s, ...legacy } = current;
    const saved = await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      as: admin, body: { expectedVersion: current.version, settings: legacy, reason: "Older editor" },
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ marketplaceEnabled: true, vendorSignupEnabled: true });
    const latest = await db().settingsVersion.findFirstOrThrow({ orderBy: { version: "desc" } });
    expect(latest).toMatchObject({ marketplaceEnabled: true, vendorSignupEnabled: true });
    // Columns this editor does not send must survive the new settings row.
    expect(latest.sameDayCutoffKigali).toBe("15:00");
    expect(latest.defaultCommissionBps).toBe(1200);
    const audited = await db().auditEvent.findFirstOrThrow({ where: { action: "SETTINGS_UPDATED", reason: "Older editor" } });
    expect(audited.beforeSummary).toMatchObject({ vendorSignupEnabled: true, marketplaceEnabled: true });
    expect(audited.afterSummary).toMatchObject({ vendorSignupEnabled: true, marketplaceEnabled: true });
    expect(await jobs("MEDIA_PUBLIC_SYNC")).toHaveLength(0);
    const bad = await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      as: admin, body: { expectedVersion: saved.body.version, settings: { ...legacy, marketplaceEnabled: "yes" }, reason: "Bad" },
    });
    expect(bad.status).toBe(422);
  });
});

describe("commercial overrides", () => {
  it("lets only administrators set the commission override and trusted publishing, audited and replayable", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const patch = (body: Record<string, unknown>, as?: string, key?: string) =>
      call(detailRoute.PATCH, "PATCH", `/staff/vendors/${sellerId}`, { as, params: { sellerId }, body, key });
    const body = { expectedVersion: 1, reason: "Founding partner terms.", commissionBpsOverride: 800, trustedAutoPublish: true };
    for (const role of ["OPERATIONS", "FINANCE", "SUPPORT"] as const) expect((await patch(body, await staff(role))).status).toBe(403);
    expect((await patch(body)).status).toBe(401);

    const admin = await staff("ADMIN");
    const key = tokenKey();
    const saved = await patch(body, admin, key);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ commissionBpsOverride: 800, trustedAutoPublish: true, version: 2, status: "APPROVED" });
    expect(await seller(sellerId)).toMatchObject({ commissionBpsOverride: 800, trustedAutoPublish: true, version: 2 });
    const audit = await db().auditEvent.findMany({ where: { action: "VENDOR_COMMERCIAL_UPDATED", entityId: sellerId } });
    expect(audit).toHaveLength(1);
    expect(audit[0]!.beforeSummary).toMatchObject({ commissionBpsOverride: null, trustedAutoPublish: false });
    expect(audit[0]!.afterSummary).toMatchObject({ commissionBpsOverride: 800, trustedAutoPublish: true });
    expect(audit[0]!.reason).toBe("Founding partner terms.");

    expect((await patch(body, admin, key)).body).toMatchObject({ version: 2 });
    expect(await db().auditEvent.count({ where: { action: "VENDOR_COMMERCIAL_UPDATED", entityId: sellerId } })).toBe(1);
    expect((await patch({ ...body, commissionBpsOverride: 900 }, admin, key)).status).toBe(409);

    // One field at a time; null returns to the platform rate.
    const cleared = await patch({ expectedVersion: 2, reason: "Back to standard.", commissionBpsOverride: null }, admin);
    expect(cleared.body).toMatchObject({ commissionBpsOverride: null, trustedAutoPublish: true, version: 3 });
    const trust = await patch({ expectedVersion: 3, reason: "Withdrawn.", trustedAutoPublish: false }, admin);
    expect(trust.body).toMatchObject({ commissionBpsOverride: null, trustedAutoPublish: false, version: 4 });
  });

  it("validates the range, requires a change and a reason, and honours the version", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const patch = (body: Record<string, unknown>) => call(detailRoute.PATCH, "PATCH", `/staff/vendors/${sellerId}`, { as: admin, params: { sellerId }, body });
    for (const body of [
      { expectedVersion: 1, reason: "x", commissionBpsOverride: -1 },
      { expectedVersion: 1, reason: "x", commissionBpsOverride: 5001 },
      { expectedVersion: 1, reason: "x", commissionBpsOverride: 12.5 },
      { expectedVersion: 1, reason: "x" },
      { expectedVersion: 1, reason: "  ", trustedAutoPublish: true },
      { expectedVersion: 1, reason: "x", trustedAutoPublish: true, status: "APPROVED" },
    ]) expect((await patch(body)).status).toBe(422);
    expect((await patch({ expectedVersion: 1, reason: "Edge", commissionBpsOverride: 0 })).status).toBe(200);
    expect((await patch({ expectedVersion: 2, reason: "Edge", commissionBpsOverride: 5000 })).status).toBe(200);
    const stale = await patch({ expectedVersion: 2, reason: "Late", commissionBpsOverride: 100 });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("VERSION_CONFLICT");
  });
});

describe("two-step reset", () => {
  const reset = (sellerId: string, as?: string, key?: string, body: Record<string, unknown> = { reason: "Lost authenticator." }) =>
    call(mfaRoute.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { as, params: { sellerId }, body, key });

  it("starts recovery, holds payouts, revokes sessions once and replays the same key without a second reset", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions");
    for (const role of ["OPERATIONS", "FINANCE", "SUPPORT"] as const) expect((await reset(sellerId, await staff(role))).status).toBe(403);
    expect((await reset(sellerId)).status).toBe(401);
    expect(revoke).not.toHaveBeenCalled();

    const admin = await staff("ADMIN");
    const key = tokenKey();
    const done = await reset(sellerId, admin, key);
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ sellerId, mfaState: "RECOVERY_PENDING" });
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith(vendor.authUserId);
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 2 });
    expect((await seller(sellerId)).payoutHoldActive).toBe(true);
    expect(await db().vendorNotification.count({ where: { sellerId, eventType: "VENDOR_MFA_RESET" } })).toBe(1);

    const replay = await reset(sellerId, admin, key);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ sellerId, mfaState: "RECOVERY_PENDING" });
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await db().auditEvent.count({ where: { action: { in: ["VENDOR_MFA_RESET", "VENDOR_MFA_REVOCATION_RETRY"] }, entityType: "SellerMembership" } })).toBe(1);
    const conflict = await reset(sellerId, admin, key, { reason: "Another reason." });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
    expect((await reset(sellerId, admin, tokenKey(), { reason: "   " })).status).toBe(422);
    expect((await reset(sellerId, admin, tokenKey(), { reason: "x", extra: 1 })).status).toBe(422);
  });

  it("keeps a provider failure retryable under the same key and completes the key only after revocation succeeds", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockRejectedValueOnce(new Error("provider down"));
    const key = tokenKey();
    const failed = await reset(sellerId, admin, key);
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe("PROVIDER_UNAVAILABLE");
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 2 });
    // The key is held by the failed attempt but marked retryable, never completed.
    const records = await db().idempotencyRecord.findMany({ where: { scope: { contains: "vendor-mfa-reset" } } });
    expect(records.map((record) => record.responseStatus)).toEqual([503]);

    // The old factor may still be enrolled at the provider, so signing in with it proves nothing yet: the
    // owner cannot recover, and the reset's payout hold stays, until revocation has succeeded.
    const recovery = { allowRecoveryEnrollment: true };
    const signIn = (session: string) => {
      const auth = vendorAuth(vendor.authUserId, session);
      auth.headers.set("x-test-vendor-auth-at", String(now().getTime()));
      return auth;
    };
    advanceSeconds(2);
    const afterFailure = signIn("after-failure");
    await expect(requireEligibleVendorContext(afterFailure, recovery)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).toMatchObject({ mfaState: "RECOVERY_PENDING" });
    expect((await seller(sellerId)).payoutHoldActive).toBe(true);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOKED" } })).toBe(0);

    advanceSeconds(2);
    const retried = await reset(sellerId, admin, key);
    expect(retried.status).toBe(200);
    expect(await db().auditEvent.findMany({ where: { action: "VENDOR_MFA_REVOKED" } })).toHaveLength(1);
    expect(await db().auditEvent.findFirstOrThrow({ where: { action: "VENDOR_MFA_REVOKED" } }))
      .toMatchObject({ actorType: "STAFF", entityType: "SellerMembership", afterSummary: { credentialEpoch: 2 } });
    // Proof from before the successful revocation stays refused; proof after it is accepted.
    await expect(requireEligibleVendorContext(afterFailure, recovery)).rejects.toMatchObject({ code: "FORBIDDEN" });
    advanceSeconds(2);
    const fresh = await requireEligibleVendorContext(signIn("after-retry"), recovery);
    await markVendorMfaVerified(fresh, randomUUID());
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).toMatchObject({ mfaState: "VERIFIED_REQUIRED", credentialEpoch: 2 });
    expect((await seller(sellerId)).payoutHoldActive).toBe(false);
    expect((await db().idempotencyRecord.findMany({ where: { scope: { contains: "vendor-mfa-reset" } } })).map((record) => record.responseStatus)).toEqual([200]);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOCATION_RETRY", entityType: "SellerMembership" } })).toBe(1);
    expect((await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).credentialEpoch).toBe(2);

    expect((await reset(sellerId, admin, key)).status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(2);
  });
});

describe("identity documents", () => {
  const readDoc = (sellerId: string, docId: string, query = "", as?: string) =>
    call(kycRoute.GET, "GET", `/staff/vendors/${sellerId}/kyc/${docId}${query}`, { as, params: { sellerId, docId } });

  it("serves verified pages with the security headers to administrators and operations only", async () => {
    const vendor = await seedVendor({ docs: [] });
    const doc = await seedDoc(vendor.seller.id, "NATIONAL_ID", "REVIEW_READY", 2);
    const sellerId = vendor.seller.id;
    for (const role of ["FINANCE", "SUPPORT"] as const) {
      expect((await readDoc(sellerId, doc.id, "", await staff(role))).status).toBe(403);
      expect((await readDoc(sellerId, doc.id, "?meta=1", await staff(role))).status).toBe(403);
    }
    expect((await readDoc(sellerId, doc.id)).status).toBe(401);

    for (const role of ["ADMIN", "OPERATIONS"] as const) {
      const first = await readDoc(sellerId, doc.id, "", await staff(role));
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toBe("image/png");
      expect(first.headers.get("x-content-type-options")).toBe("nosniff");
      expect(first.headers.get("cache-control")).toBe("private, no-store");
      expect(first.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
      expect(first.headers.get("content-disposition")).toBe("inline");
      expect(first.headers.get("etag")).toBe(`"${doc.artifactDigestSha256}"`);
      expect(first.headers.get("x-request-id")).toBeTruthy();
      expect(Number(first.headers.get("content-length"))).toBe(first.bytes.length);
      expect((await sharp(first.bytes).metadata()).format).toBe("png");
    }
    const second = await readDoc(sellerId, doc.id, "?page=2", await staff("ADMIN"));
    const firstPage = await readDoc(sellerId, doc.id, "?page=1", await staff("ADMIN"));
    expect(second.status).toBe(200);
    expect(second.bytes.equals(firstPage.bytes)).toBe(false);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_KYC_VIEWED", entityId: doc.id } })).toBe(4);
  });

  it("answers metadata as JSON and refuses bad pages, missing documents and unusable states", async () => {
    const vendor = await seedVendor({ docs: [] });
    const doc = await seedDoc(vendor.seller.id, "PASSPORT", "REVIEW_READY", 2);
    const sellerId = vendor.seller.id;
    const ops = await staff("OPERATIONS");
    const meta = await readDoc(sellerId, doc.id, "?meta=1", ops);
    expect(meta.status).toBe(200);
    expect(meta.body).toEqual({
      docId: doc.id, sellerId, docType: "PASSPORT", status: "REVIEW_READY", artifactPages: 2, mimeType: "image/png", reviewedAt: null, rejectionReason: null,
    });
    expect((await readDoc(sellerId, doc.id, "?meta=true", ops)).status).toBe(200);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_KYC_VIEWED" } })).toBe(0);

    for (const page of ["0", "11", "abc", "1.5", "-1"]) {
      const bad = await readDoc(sellerId, doc.id, `?page=${page}`, ops);
      expect(bad.status, page).toBe(422);
      expect(bad.body.fieldErrors.map((e: { field: string }) => e.field), page).toEqual(["page"]);
    }
    const badMeta = await readDoc(sellerId, doc.id, "?meta=0", ops);
    expect(badMeta.status).toBe(422);
    expect(badMeta.body.fieldErrors.map((e: { field: string }) => e.field)).toEqual(["meta"]);
    const unknown = await readDoc(sellerId, doc.id, "?other=1", ops);
    expect(unknown.status).toBe(422);
    expect(unknown.body.fieldErrors.map((e: { field: string }) => e.field)).toEqual(["other"]);
    expect((await readDoc(sellerId, doc.id, "?page=3", ops)).status).toBe(404);
    expect((await readDoc(sellerId, randomUUID(), "?meta=1", ops)).status).toBe(404);

    const other = await seedVendor({ docs: [] });
    expect((await readDoc(other.seller.id, doc.id, "?meta=1", ops)).status).toBe(404);
    for (const status of ["QUARANTINED", "PURGED"]) {
      const hidden = await seedDoc(sellerId, "TIN_CERTIFICATE", status);
      expect((await readDoc(sellerId, hidden.id, "?meta=1", ops)).status, status).toBe(404);
      expect((await readDoc(sellerId, hidden.id, "", ops)).status, status).toBe(404);
    }
    const rejected = await seedDoc(sellerId, "RDB_CERTIFICATE", "REJECTED");
    expect((await readDoc(sellerId, rejected.id, "?meta=1", ops)).body.status).toBe("REJECTED");
  });

  it("does not serve a superseded document, although its pages are still stored until the purge", async () => {
    const vendor = await seedVendor({ docs: [] });
    const sellerId = vendor.seller.id;
    const ops = await staff("OPERATIONS");
    const old = await seedDoc(sellerId, "NATIONAL_ID", "REVIEW_READY", 2);
    const current = await seedDoc(sellerId, "NATIONAL_ID", "REVIEW_READY");
    // What a later upload of the same type does to the earlier file.
    await db().sellerKycDocument.update({ where: { id: old.id }, data: { status: "SUPERSEDED" } });
    expect(await kycStorage().readReviewed(`${old.reviewedStorageKey}/p1.png`)).not.toBeNull();

    expect((await readDoc(sellerId, old.id, "?meta=1", ops)).status).toBe(404);
    expect((await readDoc(sellerId, old.id, "", ops)).status).toBe(404);
    expect((await readDoc(sellerId, old.id, "?page=2", ops)).status).toBe(404);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_KYC_VIEWED", entityId: old.id } })).toBe(0);

    const detail = await call(detailRoute.GET, "GET", `/staff/vendors/${sellerId}`, { as: ops, params: { sellerId } });
    expect((detail.body.kycDocuments as { docId: string }[]).map((doc) => doc.docId)).toEqual([current.id]);
    expect((await readDoc(sellerId, current.id, "", ops)).status).toBe(200);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_KYC_VIEWED", entityId: current.id } })).toBe(1);
  });
});

describe("two-step reset under concurrency", () => {
  const reset = (sellerId: string, as: string, key: string, reason = "Lost authenticator.") =>
    call(mfaRoute.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { as, params: { sellerId }, body: { reason }, key });
  const retryAudits = async (sellerId: string) => {
    const owner = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
    return db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOCATION_RETRY", entityId: owner.id } });
  };

  /** A revocation that stays in flight until released. */
  function blockedRevocation() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockImplementationOnce(() => gate);
    return { revoke, release };
  }

  it("answers a second request with the same key and reason while the first is revoking, without a second revocation", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const { revoke, release } = blockedRevocation();
    const key = tokenKey();

    const first = reset(sellerId, admin, key);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    const second = await reset(sellerId, admin, key);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await retryAudits(sellerId)).toBe(0);

    release();
    const done = await first;
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ sellerId, mfaState: "RECOVERY_PENDING" });
    const replay = await reset(sellerId, admin, key);
    expect(replay.status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await retryAudits(sellerId)).toBe(0);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_RESET" } })).toBe(1);
    expect((await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).credentialEpoch).toBe(2);
  });

  it("answers the same key with a different reason as a conflict without reaching the provider or the audit trail", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const { revoke, release } = blockedRevocation();
    const key = tokenKey();

    const first = reset(sellerId, admin, key);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    const other = await reset(sellerId, admin, key, "A different reason.");
    expect(other.status).toBe(409);
    expect(other.body.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await retryAudits(sellerId)).toBe(0);
    expect(await db().auditEvent.count({ where: { reason: "A different reason." } })).toBe(0);
    release();
    expect((await first).status).toBe(200);
  });

  it("lets a provider failure be retried under the same key, then replays the finished request", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockRejectedValueOnce(new Error("provider down"));
    const key = tokenKey();
    expect((await reset(sellerId, admin, key)).status).toBe(503);
    expect((await reset(sellerId, admin, key)).status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect((await reset(sellerId, admin, key)).status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(await retryAudits(sellerId)).toBe(1);
  });

  it("takes over an attempt that was abandoned without finishing", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const { revoke, release } = blockedRevocation();
    const key = tokenKey();
    const first = reset(sellerId, admin, key);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    advanceSeconds(120);
    // Nothing has finished the key for two minutes: a new request may finish the job.
    const takeover = await reset(sellerId, admin, key);
    expect(takeover.status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(2);
    release();
    await first;
  });
});

describe("sensitive identifiers in staff reasons", () => {
  const unsafe = [
    "0788123456", "123456789", "v1.abcdef123456", "quarantine/01234567-89ab",
    "0788.123.456", "(0788) 123 456", "+250 (788) 123 456", "123.456.789",
    "0788/123/456", "0788\u2013123\u2013456", "0788\u2011123\u2011456",
    "07/88/12/34/56 3 times", "Attempt 2 / (07) 88 (123) 456", "Attempt 2 / [07] 88 [123] 456",
    "Attempt 2 / \uFF0807\uFF09 88 \uFF08123\uFF09 456", "Attempt 2 / \uFF3B07\uFF3D 88 \uFF3B123\uFF3D 456",
    "Attempt 2 / 0788\u30FC123\u30FC456", "\uFF10\uFF17\uFF18\uFF18\uFF0E\uFF11\uFF12\uFF13\uFF0E\uFF14\uFF15\uFF16",
    "\u0660\u0667\u0668\u0668 \u0661\u0662\u0663 \u0664\u0665\u0666",
    "Called \uFF0807\uFF09 2026\uFF0D12\uFF0D15 3 times", "Called \uFF3B07\uFF3D 2026\uFF0D12\uFF0D15 3 times",
    "TIN 1\u201315-12-2026", "Account 15-12-2026\u201312345678", "TIN 1 15-12-2026",
    "Account No. 2026-12-17\u20132026-12-19", "Account No. 2026-12-17 \u2013 2026-12-19",
    "TIN 12345678-9:30% withheld",
    "Account ID. #2026-12-17\u20132026-12-19",
  ];
  const staffIdentity = (): StaffIdentity => ({
    staffId: randomUUID(), authUserId: randomUUID(), role: "ADMIN", roleVersion: 1, displayName: "Admin", email: "admin@example.test",
  });

  it("refuses them in reject, suspend, commercial and reset requests and stores nothing", async () => {
    const pending = await seedVendor();
    const live = await seedVendor({ status: "APPROVED" });
    const admin = await staff("ADMIN");
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions");
    for (const text of unsafe) {
      const reason = `Owner said ${text} on the call`;
      const results = [
        await decide(pending.seller.id, { expectedVersion: 1, decision: "REJECT", reason }, admin),
        await decide(live.seller.id, { expectedVersion: 1, decision: "SUSPEND", reason }, admin),
        await call(detailRoute.PATCH, "PATCH", `/staff/vendors/${live.seller.id}`, {
          as: admin, params: { sellerId: live.seller.id }, body: { expectedVersion: 1, reason, trustedAutoPublish: true },
        }),
        await call(mfaRoute.POST, "POST", `/staff/vendors/${live.seller.id}/mfa-reset`, {
          as: admin, params: { sellerId: live.seller.id }, body: { reason },
        }),
      ];
      for (const result of results) {
        expect(result.status, text).toBe(422);
        expect(result.body.fieldErrors.map((e: { field: string }) => e.field), text).toContain("reason");
        expect(JSON.stringify(result.body), text).not.toContain(text);
      }
    }
    expect(await seller(pending.seller.id)).toMatchObject({ status: "PENDING_APPROVAL", reviewNote: null, version: 1 });
    expect(await seller(live.seller.id)).toMatchObject({ status: "APPROVED", pauseReason: null, trustedAutoPublish: false, version: 1 });
    expect((await db().sellerKycDocument.findMany({ where: { sellerId: pending.seller.id } })).map((doc) => [doc.status, doc.rejectionReason]))
      .toEqual([["REVIEW_READY", null], ["REVIEW_READY", null]]);
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId: live.seller.id } })).toMatchObject({ mfaState: "VERIFIED_REQUIRED", credentialEpoch: 1 });
    expect(revoke).not.toHaveBeenCalled();
    expect(await db().auditEvent.count()).toBe(0);
    expect(await db().sellerKycDocument.count({ where: { rejectionReason: { not: null } } })).toBe(0);
  });

  it("refuses them in the domain functions too, for callers that skip the request schemas", async () => {
    const pending = await seedVendor();
    const live = await seedVendor({ status: "APPROVED" });
    const staffMember = staffIdentity();
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions");
    const expect422 = async (promise: Promise<unknown>) => {
      const error = await promise.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code: "VALIDATION_ERROR", httpStatus: 422, fieldErrors: [{ field: "reason" }] });
    };
    for (const text of unsafe) {
      const reason = `Owner said ${text}`;
      await expect422(applyVendorDecision(staffMember, pending.seller.id, { expectedVersion: 1, decision: "REJECT", reason }, tokenKey(), null));
      await expect422(applyVendorDecision(staffMember, live.seller.id, { expectedVersion: 1, decision: "SUSPEND", reason }, tokenKey(), null));
      await expect422(updateVendorCommercial(staffMember, live.seller.id, { expectedVersion: 1, reason, trustedAutoPublish: true }, tokenKey(), null));
      await expect422(resetVendorMfa(staffMember, live.seller.id, { reason }, tokenKey(), randomUUID()));
      await expect422(resetVendorMfaByAdmin(staffMember, live.seller.id, { reason, requestId: randomUUID() }));
    }
    expect(revoke).not.toHaveBeenCalled();
    expect(await seller(pending.seller.id)).toMatchObject({ status: "PENDING_APPROVAL", reviewNote: null, version: 1 });
    expect(await db().auditEvent.count()).toBe(0);
    expect(await db().idempotencyRecord.count()).toBe(0);
  });

  it("still accepts a normal reason that mentions a date or an amount", async () => {
    const vendor = await seedVendor();
    const reason = "Resubmit the certificate dated after 2026-12-15, with fees of 12,500 RWF shown.";
    const rejected = await decide(vendor.seller.id, { expectedVersion: 1, decision: "REJECT", reason }, await staff("OPERATIONS"));
    expect(rejected.status).toBe(200);
    expect(rejected.body.reviewNote).toBe(reason);
    expect(await seller(vendor.seller.id)).toMatchObject({ status: "REJECTED", reviewNote: reason });
  });

  it("accepts a reason that carries a date and a time of day, in a rejection and a suspension", async () => {
    const pending = await seedVendor();
    const live = await seedVendor({ status: "APPROVED" });
    const admin = await staff("ADMIN");
    const reason = "Reviewed on 2026-12-15 10:30 Kigali: the certificate is unreadable.";
    expect((await decide(pending.seller.id, { expectedVersion: 1, decision: "REJECT", reason }, admin)).status).toBe(200);
    expect((await decide(live.seller.id, { expectedVersion: 1, decision: "SUSPEND", reason }, admin)).status).toBe(200);
    expect(await seller(pending.seller.id)).toMatchObject({ status: "REJECTED", reviewNote: reason });
    expect(await seller(live.seller.id)).toMatchObject({ status: "SUSPENDED", pauseReason: reason });
    expect((await db().auditEvent.findMany({ where: { reason } })).map((event) => event.action).sort()).toEqual(["VENDOR_REJECTED", "VENDOR_SUSPENDED"]);
  });
});

const submitMeta = { remoteIp: "203.0.113.7", requestId: null };
const vendorAuth = (authUserId: string, session = "first") => ({
  cookies: { getAll: () => [] },
  headers: new Headers({ "x-test-vendor": `${authUserId}:aal2`, "x-test-vendor-session": session }),
});
const vendorCtx = (authUserId: string) =>
  requireEligibleVendorContext(vendorAuth(authUserId), { allowDraft: true, allowPending: true });

async function submitInput(ctx: Awaited<ReturnType<typeof vendorCtx>>) {
  const { challengeId } = await issueVendorOnboardingStepUp(ctx, { action: "VENDOR_ONBOARDING_SUBMIT" });
  const message = await db().vendorNotification.findFirstOrThrow({
    where: { eventType: "VENDOR_STEP_UP_OTP", payload: { path: ["challengeId"], equals: challengeId } },
  });
  const { version } = await db().seller.findUniqueOrThrow({ where: { id: ctx.sellerId } });
  return vendorSubmitInput.parse({
    expectedVersion: version, challengeId, otp: decryptField((message.payload as { encryptedOtp: string }).encryptedOtp),
    turnstileToken: "test-pass", agreementVersion: AGREEMENT_VERSION, agreementAccepted: true,
  });
}

/** A replacement certificate that has been uploaded to quarantine and is ready to finish. */
async function uploadReplacementPdf(ctx: Awaited<ReturnType<typeof vendorCtx>>) {
  const pdf = Buffer.from("%PDF-1.7\nsynthetic");
  const { docId } = await createKycUploadIntent(ctx, { docType: "RDB_CERTIFICATE", mimeType: "application/pdf", sizeBytes: pdf.length }, randomUUID(), null);
  await uploadLocalKycQuarantine(ctx, docId, pdf, "application/pdf");
  return docId;
}

describe("a document that finishes processing after the application was submitted", () => {
  it.each(["conversion", "page write"] as const)("is refused when the submission lands during %s, leaves the submitted evidence alone and cannot be approved by staff", async (stage) => {
    const vendor = await seedVendor({ status: "DRAFT" });
    const sellerId = vendor.seller.id;
    const ctx = await vendorCtx(vendor.authUserId);
    const reviewed = vendor.docs.map((doc) => doc.id).sort();

    // A replacement certificate is uploaded; either its PDF conversion or its first page write is slow.
    const docId = await uploadReplacementPdf(ctx);
    let release!: () => void;
    let started!: () => void;
    const hasStarted = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const page = await png("navy");
    const storage = kycStorage();
    if (stage === "conversion") {
      setAdaptersForTests({ authAdmin, turnstile, email, pdfFlattener: { flattenPdf: async () => { started(); await gate; return [page]; } } });
    } else {
      setAdaptersForTests({ authAdmin, turnstile, email, pdfFlattener: { flattenPdf: async () => [page] } });
      const put = storage.putReviewedImmutable.bind(storage);
      vi.spyOn(storage, "putReviewedImmutable").mockImplementation(async (...args) => { started(); await gate; return put(...args); });
    }
    const late = finalizeKycDocument(ctx, docId, null).then(() => null, (error: unknown) => error);
    await hasStarted;
    const quarantineKey = (await db().sellerKycDocument.findUniqueOrThrow({ where: { id: docId } })).quarantineStorageKey!;

    // Meanwhile the vendor submits the application with the evidence that was already reviewable.
    const submitted = await submitVendorOnboarding(ctx, await submitInput(ctx), randomUUID(), submitMeta);
    expect(submitted.status).toBe("PENDING_APPROVAL");
    // Freezing the application retired the unused upload at once, with its keys recorded for the purge.
    expect(await db().sellerKycDocument.findUniqueOrThrow({ where: { id: docId } })).toMatchObject({ status: "SUPERSEDED", quarantineStorageKey: quarantineKey });
    release();

    expect(await late).toMatchObject({ code: "ACTION_NOT_ALLOWED", httpStatus: 409 });
    const lateDoc = await db().sellerKycDocument.findUniqueOrThrow({ where: { id: docId } });
    expect(lateDoc).toMatchObject({ status: "SUPERSEDED", artifactPages: null });
    expect(lateDoc.reviewedStorageKey === null).toBe(stage === "conversion");
    if (stage === "page write") expect(await storage.readReviewed(`${lateDoc.reviewedStorageKey}/p1.png`)).not.toBeNull();
    const ready = await db().sellerKycDocument.findMany({ where: { sellerId, status: "REVIEW_READY" } });
    expect(ready.map((doc) => doc.id).sort()).toEqual(reviewed);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_KYC_PROMOTED", entityId: docId } })).toBe(0);
    const purge = await jobs("KYC_PURGE");
    expect(purge.map((job) => [job.entityId, (job.payload as { reason: string }).reason])).toEqual([[docId, "SUPERSEDED"]]);

    // Staff approve exactly what was submitted; the late file is neither listed nor readable.
    const ops = await staff("OPERATIONS");
    const detail = await call(detailRoute.GET, "GET", `/staff/vendors/${sellerId}`, { as: ops, params: { sellerId } });
    expect((detail.body.kycDocuments as { docId: string }[]).map((doc) => doc.docId).sort()).toEqual(reviewed);
    expect((await call(kycRoute.GET, "GET", `/staff/vendors/${sellerId}/kyc/${docId}?meta=1`, { as: ops, params: { sellerId, docId } })).status).toBe(404);
    const approved = await decide(sellerId, { expectedVersion: detail.body.version, decision: "APPROVE", reason: "Documents match." }, ops);
    expect(approved.status).toBe(200);
    const after = await db().sellerKycDocument.findMany({ where: { sellerId } });
    expect(after.filter((doc) => doc.status === "APPROVED").map((doc) => doc.id).sort()).toEqual(reviewed);
    expect(after.find((doc) => doc.id === docId)!.status).toBe("SUPERSEDED");

    // After 30 days the purge job removes every page the late file wrote and its quarantined upload.
    advanceSeconds(30 * 86_400 + 60);
    await runDueJobs({ batchSize: 20, maxRuntimeMs: 5000 });
    if (lateDoc.reviewedStorageKey) expect(await storage.readReviewed(`${lateDoc.reviewedStorageKey}/p1.png`)).toBeNull();
    expect(await storage.readQuarantine(quarantineKey)).toBeNull();
    expect((await db().sellerKycDocument.findUniqueOrThrow({ where: { id: docId } })).status).toBe("PURGED");
  });

  it("removes the partial pages and the quarantined file of an interrupted replacement after submission, leaving the submitted certificate readable", async () => {
    const vendor = await seedVendor({ status: "DRAFT" });
    const ctx = await vendorCtx(vendor.authUserId);
    const original = vendor.docs.find((doc) => doc.docType === "RDB_CERTIFICATE")!;
    const originalBytes = await kycStorage().readReviewed(`${original.reviewedStorageKey}/p1.png`);
    expect(originalBytes).not.toBeNull();

    // The replacement is a two-page PDF whose second page cannot be written: the first page stays behind.
    const docId = await uploadReplacementPdf(ctx);
    const pages = [await png("navy"), await png("maroon")];
    setAdaptersForTests({ authAdmin, turnstile, email, pdfFlattener: { flattenPdf: async () => pages } });
    const storage = kycStorage();
    const put = storage.putReviewedImmutable.bind(storage);
    vi.spyOn(storage, "putReviewedImmutable").mockImplementation(async (...args) => {
      if (args[0].endsWith("/p2.png")) throw new Error("storage down");
      return put(...args);
    });
    await expect(finalizeKycDocument(ctx, docId, null)).rejects.toThrow("storage down");
    const stranded = await db().sellerKycDocument.findUniqueOrThrow({ where: { id: docId } });
    expect(stranded).toMatchObject({ status: "QUARANTINED", artifactPages: null });
    expect(stranded.reviewedStorageKey).toBe(`reviewed/${vendor.seller.id}/${docId}`);
    expect(await storage.readReviewed(`${stranded.reviewedStorageKey}/p1.png`)).not.toBeNull();
    expect(await storage.readReviewed(`${stranded.reviewedStorageKey}/p2.png`)).toBeNull();
    expect(await storage.readQuarantine(stranded.quarantineStorageKey!)).not.toBeNull();
    vi.restoreAllMocks();

    // The vendor submits with the earlier certificate; the application is frozen and cannot retry.
    expect((await submitVendorOnboarding(ctx, await submitInput(ctx), randomUUID(), submitMeta)).status).toBe("PENDING_APPROVAL");
    expect(await db().sellerKycDocument.findUniqueOrThrow({ where: { id: docId } })).toMatchObject({
      status: "SUPERSEDED", reviewedStorageKey: stranded.reviewedStorageKey, quarantineStorageKey: stranded.quarantineStorageKey,
    });
    expect((await jobs("KYC_PURGE")).map((job) => job.entityId)).toEqual([docId]);

    advanceSeconds(30 * 86_400 + 1);
    await runDueJobs({ batchSize: 20, maxRuntimeMs: 5000 });
    expect(await db().sellerKycDocument.findUniqueOrThrow({ where: { id: docId } })).toMatchObject({
      status: "PURGED", reviewedStorageKey: null, quarantineStorageKey: null,
    });
    expect(await storage.readReviewed(`${stranded.reviewedStorageKey}/p1.png`)).toBeNull();
    expect(await storage.readReviewed(`${stranded.reviewedStorageKey}/p2.png`)).toBeNull();
    expect(await storage.readQuarantine(stranded.quarantineStorageKey!)).toBeNull();

    // The submitted certificate is untouched and still a valid image.
    expect(await db().sellerKycDocument.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({ status: "REVIEW_READY", reviewedStorageKey: original.reviewedStorageKey });
    const kept = await storage.readReviewed(`${original.reviewedStorageKey}/p1.png`);
    expect(kept!.equals(originalBytes!)).toBe(true);
    expect(await sharp(kept!).metadata()).toMatchObject({ format: "png", width: 400, height: 400 });
  });

  it("returns 409 ACTION_NOT_ALLOWED when a delayed invalid PDF finishes after submission retired it", async () => {
    const vendor = await seedVendor({ status: "DRAFT" });
    const ctx = await vendorCtx(vendor.authUserId);
    const docId = await uploadReplacementPdf(ctx);
    let release!: () => void;
    let started!: () => void;
    const hasStarted = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    setAdaptersForTests({
      authAdmin, turnstile, email,
      pdfFlattener: {
        flattenPdf: async () => {
          started();
          await gate;
          throw new Error("INVALID_PDF");
        },
      },
    });
    const late = finalizeKycDocument(ctx, docId, null).then(() => null, (error: unknown) => error);
    await hasStarted;

    expect((await submitVendorOnboarding(ctx, await submitInput(ctx), randomUUID(), submitMeta)).status).toBe("PENDING_APPROVAL");
    expect((await db().sellerKycDocument.findUniqueOrThrow({ where: { id: docId } })).status).toBe("SUPERSEDED");
    release();

    expect(await late).toMatchObject({ code: "ACTION_NOT_ALLOWED", httpStatus: 409 });
    expect((await db().sellerKycDocument.findUniqueOrThrow({ where: { id: docId } })).status).toBe("SUPERSEDED");
    expect(await db().auditEvent.count({ where: { action: "VENDOR_KYC_REJECTED", entityId: docId } })).toBe(0);
  });
});

describe("a submission and a two-step reset that overlap", () => {
  /** Sees every transaction the application aborts, even those it retries on its own. */
  function watchAbortedTransactions() {
    const client = db();
    const aborted: string[] = [];
    const original = client.$transaction.bind(client) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(client, "$transaction").mockImplementation(((...args: unknown[]) =>
      original(...args).catch((error: unknown) => {
        const text = `${(error as Error)?.message ?? ""} ${JSON.stringify((error as { meta?: unknown })?.meta ?? {})}`;
        if (/40P01|deadlock detected/i.test(text)) aborted.push(text);
        throw error;
      })) as never);
    return aborted;
  }
  const waiting = async () => Number((await ownerQuery("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted")).rows[0].n);

  it.each(["reset", "submit"] as const)("never deadlocks when the %s reaches the owner first, and ends in a consistent state", async (first) => {
    const vendor = await seedVendor({ status: "DRAFT" });
    const sellerId = vendor.seller.id;
    const ctx = await vendorCtx(vendor.authUserId);
    const input = await submitInput(ctx);
    const admin = await staff("ADMIN");
    const aborted = watchAbortedTransactions();

    // Hold the owner's membership row so both requests queue on it, in the order chosen here.
    let held!: () => void;
    let releaseOwner!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const ownerGate = new Promise<void>((resolve) => { releaseOwner = resolve; });
    const barrier = transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM commerce.seller_memberships WHERE seller_id = ${sellerId}::uuid FOR UPDATE`;
      held();
      await ownerGate;
    });
    await holding;
    const startReset = () => call(mfaRoute.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { as: admin, params: { sellerId }, body: { reason: "Lost authenticator." } });
    const startSubmit = () => submitVendorOnboarding(ctx, input, randomUUID(), submitMeta).then(() => null, (error: unknown) => error);
    const order = first === "reset" ? [startReset, startSubmit] : [startSubmit, startReset];
    const pending: Promise<unknown>[] = [];
    for (const [index, start] of order.entries()) {
      pending.push(start());
      await vi.waitFor(async () => expect(await waiting()).toBeGreaterThanOrEqual(index + 1), { timeout: 5000 });
    }
    releaseOwner();
    await barrier;
    const results = await Promise.all(pending);
    const [resetResult, submitResult] = (first === "reset" ? results : [results[1], results[0]]) as [{ status: number }, unknown];

    expect(aborted).toEqual([]);
    expect(resetResult.status).toBe(200);
    const owner = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
    expect(owner).toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 2 });
    expect((await seller(sellerId)).payoutHoldActive).toBe(true);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_RESET", entityId: owner.id } })).toBe(1);
    if (first === "reset") {
      // The reset voided the open code before the submission could use it.
      expect(submitResult).toMatchObject({ code: "UNAUTHORIZED" });
      expect((await seller(sellerId)).status).toBe("DRAFT");
    } else {
      expect(submitResult).toBeNull();
      expect((await seller(sellerId)).status).toBe("PENDING_APPROVAL");
    }
  });
});

describe("two-step reset ownership", () => {
  const reset = (sellerId: string, as: string, key: string, reason = "Lost authenticator.") =>
    call(mfaRoute.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { as, params: { sellerId }, body: { reason }, key });
  const records = () => db().idempotencyRecord.findMany({ where: { scope: { contains: "vendor-mfa-reset" } }, orderBy: { createdAt: "asc" } });

  it("keeps a takeover's result when the attempt it replaced fails afterwards", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    let fail!: () => void;
    const stalled = new Promise<void>((_, reject) => { fail = () => reject(new Error("provider down")); });
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockImplementationOnce(() => stalled);
    const key = tokenKey();

    const first = reset(sellerId, admin, key);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    advanceSeconds(120);
    expect((await reset(sellerId, admin, key)).status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(2);
    const [finished] = await records();
    expect(finished).toMatchObject({ responseStatus: 200, resourceType: "seller_mfa_reset" });

    fail();
    expect((await first).status).toBe(503);
    // The attempt that lost the key could not change what the new owner recorded.
    expect(await records()).toEqual([finished]);
    expect((await reset(sellerId, admin, key)).status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect((await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).credentialEpoch).toBe(2);
  });

  it("does not let a replaced attempt mark the key failed while its successor is still revoking", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    let fail!: () => void;
    let finish!: () => void;
    const stalled = new Promise<void>((_, reject) => { fail = () => reject(new Error("provider down")); });
    const successor = new Promise<void>((resolve) => { finish = resolve; });
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockImplementationOnce(() => stalled).mockImplementationOnce(() => successor);
    const key = tokenKey();

    const first = reset(sellerId, admin, key);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    advanceSeconds(120);
    const second = reset(sellerId, admin, key);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(2));

    fail();
    expect((await first).status).toBe(503);
    expect((await records()).map((record) => record.responseStatus)).toEqual([null]);
    finish();
    expect((await second).status).toBe(200);
    expect((await records()).map((record) => record.responseStatus)).toEqual([200]);
    expect((await reset(sellerId, admin, key)).status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it("refuses a failed key after the owner recovered, without a new reset, hold, revocation or audit event", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockRejectedValueOnce(new Error("provider down"));
    const keyA = tokenKey();
    expect((await reset(sellerId, admin, keyA)).status).toBe(503);
    expect((await reset(sellerId, admin, tokenKey())).status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(2);

    // The owner signs in again, enrols both factors and recovers; the payout hold the reset added is lifted.
    advanceSeconds(2);
    const fresh = await requireEligibleVendorContext(vendorAuth(vendor.authUserId, "fresh"), { allowRecoveryEnrollment: true });
    await markVendorMfaVerified(fresh, randomUUID());
    const owner = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
    expect(owner).toMatchObject({ mfaState: "VERIFIED_REQUIRED", credentialEpoch: 2 });
    expect((await seller(sellerId)).payoutHoldActive).toBe(false);
    const before = {
      audits: await db().auditEvent.count(), notices: await db().vendorNotification.count(), seller: await seller(sellerId), owner,
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      const stale = await reset(sellerId, admin, keyA);
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe("ACTION_NOT_ALLOWED");
    }
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).toEqual(before.owner);
    expect(await seller(sellerId)).toEqual(before.seller);
    expect(await db().auditEvent.count()).toBe(before.audits);
    expect(await db().vendorNotification.count()).toBe(before.notices);
    expect((await records()).map((record) => record.responseStatus).sort()).toEqual([200, 409]);
  });

  it("replays cleanly without overwriting when attempt A commits 200 while a takeover awaits the membership lock", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    let finishFirst!: () => void;
    const stalled = new Promise<void>((resolve) => { finishFirst = resolve; });
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockImplementationOnce(() => stalled);
    const key = tokenKey();

    // Attempt A reaches provider revocation cleanly while pending in idempotency_records.
    const first = reset(sellerId, admin, key);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));

    // Clock advances past PENDING_RESET_WINDOW_MS and a barrier holds seller_memberships FOR UPDATE.
    advanceSeconds(120);
    let held!: () => void;
    let releaseOwner!: () => void;
    let barrierPid = 0;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const ownerGate = new Promise<void>((resolve) => { releaseOwner = resolve; });
    const barrier = transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      barrierPid = rows[0]!.pid;
      await tx.$executeRaw`SELECT id FROM commerce.seller_memberships WHERE seller_id = ${sellerId}::uuid FOR UPDATE`;
      held();
      await ownerGate;
    });
    await holding;

    // Attempt B reads the expired pending record, then blocks waiting specifically on our barrier's owner lock.
    const waiting = async () =>
      Number(
        (
          await ownerQuery(
            `SELECT count(*)::int AS n FROM pg_stat_activity a
             WHERE $1::int = ANY(pg_blocking_pids(a.pid))
               AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = $1::int AND l.granted AND l.relation = 'commerce.seller_memberships'::regclass)`,
            [barrierPid],
          )
        ).rows[0].n,
      );
    const takeover = reset(sellerId, admin, key);
    await vi.waitFor(async () => expect(await waiting()).toBeGreaterThanOrEqual(1), { timeout: 5000 });

    // While B is waiting on seller_memberships, A completes revocation and commits responseStatus = 200.
    finishFirst();
    expect((await first).status).toBe(200);
    expect((await records()).map((record) => record.responseStatus)).toEqual([200]);

    // Release seller_memberships: B's conditional CAS sees the lost race, rolls back retry audit, and replays 200.
    releaseOwner();
    await barrier;
    expect((await takeover).status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect((await records()).map((record) => record.responseStatus)).toEqual([200]);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOCATION_RETRY" } })).toBe(0);
    expect((await reset(sellerId, admin, key)).status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  const secondAdmin = async () => {
    const authUserId = randomUUID();
    await db().staffMember.create({ data: { authUserId, email: `admin2-${authUserId.slice(0, 6)}@example.test`, displayName: "Second admin", role: "ADMIN" } });
    return `${authUserId}:aal2`;
  };
  const signedIn = (authUserId: string, session: string) => {
    const auth = vendorAuth(authUserId, session);
    auth.headers.set("x-test-vendor-auth-at", String(now().getTime()));
    return auth;
  };
  const revokedFor = (ownerId: string, epoch: number) =>
    db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOKED", entityType: "SellerMembership", entityId: ownerId, afterSummary: { path: ["credentialEpoch"], equals: epoch } } });

  it.each([false, true])("starts a new epoch when a second reset follows a finished revocation, so a session between the two cannot recover (existing hold: %s)", async (existingHold) => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    if (existingHold) await db().seller.update({ where: { id: sellerId }, data: { payoutHoldActive: true } });
    let fail!: () => void;
    const stalled = new Promise<void>((_, reject) => { fail = () => reject(new Error("provider down")); });
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions");
    const recovery = { allowRecoveryEnrollment: true };
    const owner = () => db().sellerMembership.findFirstOrThrow({ where: { sellerId } });

    // Reset 1 finishes: epoch 2 is revoked, and the owner signs in again but has not yet enrolled.
    expect((await reset(sellerId, admin, tokenKey())).status).toBe(200);
    const { id: ownerId } = await owner();
    expect(await owner()).toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 2 });
    expect(await revokedFor(ownerId, 2)).toBe(1);
    advanceSeconds(2);
    const between = signedIn(vendor.authUserId, "between-resets");
    const betweenCtx = await requireEligibleVendorContext(between, recovery);
    expect(betweenCtx).toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 2 });

    // Reset 2 (a lost device or a suspected compromise during recovery) opens a new epoch at once.
    advanceSeconds(2);
    const key = tokenKey();
    revoke.mockImplementationOnce(() => stalled);
    const second = reset(sellerId, admin, key);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(2));
    expect(await owner()).toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 3 });
    expect(await revokedFor(ownerId, 3)).toBe(0);
    expect((await seller(sellerId)).payoutHoldActive).toBe(true);
    // While the second revocation is running, the session from between the resets proves nothing.
    await expect(requireEligibleVendorContext(between, recovery)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(markVendorMfaVerified(betweenCtx, randomUUID())).rejects.toMatchObject({ code: "FORBIDDEN" });
    advanceSeconds(2);
    await expect(requireEligibleVendorContext(signedIn(vendor.authUserId, "during-second"), recovery)).rejects.toMatchObject({ code: "FORBIDDEN" });

    // It fails at the provider: still closed, still no record for epoch 3.
    fail();
    expect((await second).status).toBe(503);
    expect(await revokedFor(ownerId, 3)).toBe(0);
    await expect(requireEligibleVendorContext(between, recovery)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await owner()).toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 3 });

    // The retry under the same key finishes epoch 3; the same two proofs are still older than the revocation.
    advanceSeconds(2);
    expect((await reset(sellerId, admin, key)).status).toBe(200);
    expect(await revokedFor(ownerId, 3)).toBe(1);
    expect(await owner()).toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 3 });
    await expect(requireEligibleVendorContext(between, recovery)).rejects.toMatchObject({ code: "FORBIDDEN" });
    advanceSeconds(2);
    const fresh = await requireEligibleVendorContext(signedIn(vendor.authUserId, "after-second"), recovery);
    expect(fresh.credentialEpoch).toBe(3);
    await markVendorMfaVerified(fresh, randomUUID());
    expect(await owner()).toMatchObject({ mfaState: "VERIFIED_REQUIRED", credentialEpoch: 3 });
    // The hold belongs to whoever added it first: the reset's own hold goes, a hold the shop already had stays.
    expect((await seller(sellerId)).payoutHoldActive).toBe(existingHold);
    const resets = await db().auditEvent.findMany({ where: { action: "VENDOR_MFA_RESET", entityId: ownerId } });
    expect(resets.map((event) => (event.afterSummary as { credentialEpoch: number; holdAddedByMfaReset: boolean }))
      .sort((a, b) => a.credentialEpoch - b.credentialEpoch)).toEqual([
      expect.objectContaining({ credentialEpoch: 2, holdAddedByMfaReset: !existingHold }),
      expect.objectContaining({ credentialEpoch: 3, holdAddedByMfaReset: !existingHold }),
    ]);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_RECOVERED", entityId: ownerId } })).toBe(1);
    expect(await db().vendorNotification.count({ where: { sellerId, eventType: "VENDOR_MFA_RESET" } })).toBe(2);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOCATION_RETRY", entityId: ownerId } })).toBe(1);
  });

  it("lets only one reset reach the provider for an epoch, then retires the stalled one so it can neither succeed nor record a revocation after recovery", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const adminA = await staff("ADMIN");
    const adminB = await secondAdmin();
    let finish!: () => void;
    const stalled = new Promise<void>((resolve) => { finish = resolve; });
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockImplementationOnce(() => stalled);
    const keyA = tokenKey();
    const keyB = tokenKey();

    const first = reset(sellerId, adminA, keyA);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    const { id: ownerId } = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
    // A different key (and a different admin) cannot join an epoch whose revocation is running.
    for (const [as, key] of [[adminB, keyB], [adminA, tokenKey()]] as const) {
      const refused = await reset(sellerId, as, key);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe("IDEMPOTENCY_CONFLICT");
    }
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOCATION_RETRY" } })).toBe(0);
    expect((await records()).map((record) => record.responseStatus)).toEqual([null]);

    // Two minutes on, the first attempt counts as abandoned: the other key takes over and retires it.
    advanceSeconds(120);
    const taken = await reset(sellerId, adminB, keyB);
    expect(taken.status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect((await records()).map((record) => record.responseStatus).sort()).toEqual([200, 409]);
    expect(await revokedFor(ownerId, 2)).toBe(1);
    expect((await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).credentialEpoch).toBe(2);

    // The owner recovers.
    advanceSeconds(2);
    const fresh = await requireEligibleVendorContext(signedIn(vendor.authUserId, "recovered"), { allowRecoveryEnrollment: true });
    await markVendorMfaVerified(fresh, randomUUID());
    const recovered = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
    expect(recovered).toMatchObject({ mfaState: "VERIFIED_REQUIRED", credentialEpoch: 2 });
    const audits = await db().auditEvent.count();

    // The stalled first attempt wakes up: it is refused and records nothing.
    finish();
    const late = await first;
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("ACTION_NOT_ALLOWED");
    expect(await revokedFor(ownerId, 2)).toBe(1);
    expect(await db().auditEvent.count()).toBe(audits);
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).toEqual(recovered);
    expect((await records()).map((record) => record.responseStatus).sort()).toEqual([200, 409]);
  });

  it("does not report success to a replaced attempt whose successor is still revoking or failed", async () => {
    const admin = await staff("ADMIN");
    const gates: { finish: () => void; fail: () => void }[] = [];
    const provider = () => new Promise<void>((resolve, reject) => { gates.push({ finish: resolve, fail: () => reject(new Error("provider down")) }); });
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockImplementation(provider);

    // Shop 1: B replaced A and is still revoking when A's provider call finishes.
    const one = await seedVendor({ status: "APPROVED" });
    const keyOne = tokenKey();
    const attemptA = reset(one.seller.id, admin, keyOne);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    advanceSeconds(120);
    const attemptB = reset(one.seller.id, admin, keyOne);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(2));
    gates[0]!.finish();
    const lateA = await attemptA;
    expect(lateA.status).toBe(409);
    expect(lateA.body.code).toBe("IDEMPOTENCY_CONFLICT");
    const ownerOne = (await db().sellerMembership.findFirstOrThrow({ where: { sellerId: one.seller.id } })).id;
    expect(await revokedFor(ownerOne, 2)).toBe(0);
    gates[1]!.finish();
    expect((await attemptB).status).toBe(200);
    expect(await revokedFor(ownerOne, 2)).toBe(1);

    // Shop 2: B replaced A and failed at the provider before A's call finished.
    const two = await seedVendor({ status: "APPROVED" });
    const keyTwo = tokenKey();
    const attemptC = reset(two.seller.id, admin, keyTwo);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(3));
    advanceSeconds(120);
    const attemptD = reset(two.seller.id, admin, keyTwo);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(4));
    gates[3]!.fail();
    expect((await attemptD).status).toBe(503);
    gates[2]!.finish();
    const lateC = await attemptC;
    expect(lateC.status).toBe(409);
    expect(lateC.body.code).toBe("IDEMPOTENCY_CONFLICT");
    const ownerTwo = (await db().sellerMembership.findFirstOrThrow({ where: { sellerId: two.seller.id } })).id;
    expect(await revokedFor(ownerTwo, 2)).toBe(0);
  });

  it("opens epoch 3 (and retires bound 503 retries) if keyA commits revocation during keyB settleCompetingResets barrier", async () => {
    // 1. Fresh distinct keyB races keyA Phase 2 completion across idempotency_records.
    const vendor = await seedVendor({ status: "APPROVED" });
    const sellerId = vendor.seller.id;
    const ownerId = (await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).id;
    const adminA = await staff("ADMIN");
    const adminB = await secondAdmin();
    let finishA!: () => void;
    const stalledA = new Promise<void>((resolve) => { finishA = resolve; });
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockImplementationOnce(() => stalledA);
    const keyA = tokenKey();
    const keyB = tokenKey();

    const first = reset(sellerId, adminA, keyA);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
    const [recA] = await records();

    let held!: () => void;
    let releaseBarrier!: () => void;
    let barrierPid = 0;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const gate = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    const barrier = transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      barrierPid = rows[0]!.pid;
      await tx.$executeRaw`SELECT id FROM commerce.idempotency_records WHERE id = ${recA!.id}::uuid FOR UPDATE`;
      held();
      await gate;
    });
    const waitersOf = async (pid: number) =>
      (
        await ownerQuery(
          `SELECT a.pid::int AS pid FROM pg_stat_activity a WHERE $1::int = ANY(pg_blocking_pids(a.pid))`,
          [pid],
        )
      ).rows.map((r: { pid: number }) => r.pid);

    let second: ReturnType<typeof reset> | null = null;
    try {
      await holding;
      advanceSeconds(120);
      finishA();
      let firstPid = 0;
      await vi.waitFor(async () => {
        const waiters = await waitersOf(barrierPid);
        expect(waiters).toHaveLength(1);
        firstPid = waiters[0]!;
      }, { timeout: 5000 });

      second = reset(sellerId, adminB, keyB);
      // In PostgreSQL UPDATE, second queues directly on first's tuple lock on recA before seeing barrier's XID lock.
      await vi.waitFor(async () => expect(await waitersOf(firstPid)).toHaveLength(1), { timeout: 5000 });
    } finally {
      releaseBarrier();
      await barrier.catch(() => undefined);
    }
    expect((await first).status).toBe(200);
    expect((await second!).status).toBe(200);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } }))
      .toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 3 });
    expect(await revokedFor(ownerId, 2)).toBe(1);
    expect(await revokedFor(ownerId, 3)).toBe(1);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOCATION_RETRY", entityId: ownerId } })).toBe(0);

    // 2. Bound 503 retry of an older key1 queueing behind another keyA Phase 2 completion is retired to 409.
    const vendor2 = await seedVendor({ status: "APPROVED" });
    const seller2 = vendor2.seller.id;
    const owner2 = (await db().sellerMembership.findFirstOrThrow({ where: { sellerId: seller2 } })).id;
    const key1 = tokenKey();
    const key2 = tokenKey();
    revoke.mockRejectedValueOnce(new Error("provider down"));
    expect((await reset(seller2, adminA, key1)).status).toBe(503);

    let finish2!: () => void;
    const stalled2 = new Promise<void>((resolve) => { finish2 = resolve; });
    revoke.mockImplementationOnce(() => stalled2);
    advanceSeconds(120);
    const active = reset(seller2, adminB, key2);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(4));
    const rec2 = (await db().idempotencyRecord.findMany({ where: { scope: { contains: seller2 } }, orderBy: { createdAt: "asc" } })).at(-1)!;

    let held2!: () => void;
    let releaseBarrier2!: () => void;
    let barrier2Pid = 0;
    const holding2 = new Promise<void>((resolve) => { held2 = resolve; });
    const gate2 = new Promise<void>((resolve) => { releaseBarrier2 = resolve; });
    const barrier2 = transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      barrier2Pid = rows[0]!.pid;
      await tx.$executeRaw`SELECT id FROM commerce.idempotency_records WHERE id = ${rec2.id}::uuid FOR UPDATE`;
      held2();
      await gate2;
    });
    let boundRetry: ReturnType<typeof reset> | null = null;
    try {
      await holding2;
      advanceSeconds(120);
      finish2();
      let activePid = 0;
      await vi.waitFor(async () => {
        const waiters = await waitersOf(barrier2Pid);
        expect(waiters).toHaveLength(1);
        activePid = waiters[0]!;
      }, { timeout: 5000 });

      boundRetry = reset(seller2, adminA, key1);
      await vi.waitFor(async () => expect(await waitersOf(activePid)).toHaveLength(1), { timeout: 5000 });
    } finally {
      releaseBarrier2();
      await barrier2.catch(() => undefined);
    }
    expect((await active).status).toBe(200);
    const retryOutcome = await boundRetry!;
    expect(retryOutcome.status).toBe(409);
    expect(retryOutcome.body.code).toBe("ACTION_NOT_ALLOWED");
    expect(revoke).toHaveBeenCalledTimes(4);
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId: seller2 } }))
      .toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 2 });
    expect(await revokedFor(owner2, 2)).toBe(1);
    // One retry audit was written by `active` stepping into `key1`'s failed 503; `boundRetry` rolled back and added none.
    expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOCATION_RETRY", entityId: owner2 } })).toBe(1);
  });
});

describe("a suspension and the marketplace switch", () => {
  it("are serialised, so the public photo copy matches the final state", async () => {
    const vendor = await seedVendor({ status: "APPROVED" });
    const location = await db().dispatchLocation.findFirstOrThrow({ where: { sellerId: vendor.seller.id } });
    const { product } = await createProduct({
      sellerId: vendor.seller.id, locationId: location.id, dataOrigin: "VERIFIED", brand: "Brand", description: "Reviewed", categorySlug: "skincare",
      moderationState: "APPROVED",
      slug: `race-${randomUUID().slice(0, 6)}`, title: "Race", variants: [{ sku: `race-${randomUUID().slice(0, 6)}`, priceRwf: 5000, lots: [] }],
    });
    const storageKey = `products/${randomUUID()}.webp`;
    await mediaStorage().putPrivate(storageKey, await sharp({ create: { width: 800, height: 800, channels: 3, background: "teal" } }).webp().toBuffer(), "image/webp");
    await db().productMedia.create({ data: { productId: product.id, storageKey, alt: "front", width: 800, height: 800, reviewState: "APPROVED" } });
    const publicCopy = () => (mediaStorage() as LocalMediaStorage).isPublic(storageKey);
    const admin = await staff("ADMIN");
    const sellerId = vendor.seller.id;
    const current = (await call(settingsRoute.GET, "GET", "/staff/settings", { as: admin })).body;
    const { version, publicationBlocks: _blocks, ...editable } = current;
    expect(await publicCopy()).toBe(false);

    const advisory = async (granted: boolean, mode?: string) =>
      Number((await ownerQuery(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted = $1" + (mode ? " AND mode = $2" : ""),
        mode ? [granted, mode] : [granted],
      )).rows[0].n);

    // Hold the shop's row so the suspension is mid-flight (it already holds the shared settings lock).
    let lockedResolve!: () => void;
    let releaseRow!: () => void;
    const locked = new Promise<void>((resolve) => { lockedResolve = resolve; });
    const rowGate = new Promise<void>((resolve) => { releaseRow = resolve; });
    const holding = transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM commerce.sellers WHERE id = ${sellerId}::uuid FOR UPDATE`;
      lockedResolve();
      await rowGate;
    });
    await locked;
    const suspension = decide(sellerId, { expectedVersion: 1, decision: "SUSPEND", reason: "Counterfeit complaint." }, admin);
    await vi.waitFor(async () => expect(await advisory(true, "ShareLock")).toBe(1));

    const activation = updateSettings(
      await adminIdentity(), { expectedVersion: version, settings: { ...editable, marketplaceEnabled: true } as unknown as SettingsInput, reason: "Open the marketplace" }, tokenKey(), null,
    );
    await vi.waitFor(async () => expect(await advisory(false)).toBe(1));
    // The switch waits for the suspension instead of publishing the photos of a shop about to be suspended.
    const first = await Promise.race([
      activation.then(() => "activation"), suspension.then(() => "suspension"), new Promise<string>((resolve) => setTimeout(() => resolve("neither"), 300)),
    ]);
    expect(first).toBe("neither");

    releaseRow();
    await holding;
    const [suspended, activated] = await Promise.all([suspension, activation]);
    expect(suspended.status).toBe(200);
    expect(activated.marketplaceEnabled).toBe(true);
    expect(await seller(sellerId)).toMatchObject({ status: "SUSPENDED", isPaused: true });
    await runDueJobs({ batchSize: 50, maxRuntimeMs: 5000 });
    expect(await publicCopy()).toBe(false);
  });
});

describe("opening hours in review", () => {
  it("shows the seller's hours and will not approve a dispatch point saved without them", async () => {
    const vendor = await seedVendor();
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const detail = () => call(detailRoute.GET, "GET", `/staff/vendors/${sellerId}`, { as: admin, params: { sellerId } });
    expect((await detail()).body.dispatch.hours).toEqual(HOURS_PRESETS.MON_SAT.hours);

    await db().seller.update({
      where: { id: sellerId }, data: { draftDispatch: { label: "Amina studio", addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1 } },
    });
    expect((await detail()).body).toMatchObject({ dispatch: { hours: null }, readiness: { complete: false, missing: ["dispatchHours"] } });
    expect((await decide(sellerId, { expectedVersion: 1, decision: "APPROVE", reason: "Try" }, admin)).status).toBe(422);
    expect((await seller(sellerId)).status).toBe("PENDING_APPROVAL");
  });
});

describe("the marketplace switch before shoppers can see seller shops", () => {
  it("cannot be turned on over the API", async () => {
    const admin = await staff("ADMIN");
    const current = (await call(settingsRoute.GET, "GET", "/staff/settings", { as: admin })).body;
    const { version, publicationBlocks: _blocks, ...editable } = current;
    const refused = await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      as: admin, body: { expectedVersion: version, settings: { ...editable, marketplaceEnabled: true }, reason: "Open early" },
    });
    expect(refused.status).toBe(422);
    expect(refused.body.fieldErrors).toEqual([
      { field: "settings.marketplaceEnabled", message: "Showing seller shops to shoppers is not available yet." },
    ]);
    expect((await currentSettings()).marketplaceEnabled).toBe(false);
    expect((await currentSettings()).version).toBe(version);
  });
});

describe("an approval is bound to the documents the reviewer saw", () => {
  const approval = { expectedVersion: 1, decision: "APPROVE", reason: "Documents match." };

  it("shows each document's digest and uploaded size", async () => {
    const vendor = await seedVendor();
    const admin = await staff("ADMIN");
    const detail = await call(detailRoute.GET, "GET", `/staff/vendors/${vendor.seller.id}`, { as: admin, params: { sellerId: vendor.seller.id } });
    expect(detail.body.kycDocuments.map((doc: { docId: string; sha256: string; sizeBytes: number }) => [doc.docId, doc.sha256, doc.sizeBytes]))
      .toEqual(vendor.docs.map((doc) => [doc.id, doc.artifactDigestSha256, doc.sizeBytes]));
  });

  it("refuses an approval that names no documents, other digests or only some of them", async () => {
    const vendor = await seedVendor();
    const sellerId = vendor.seller.id;
    const admin = await staff("ADMIN");
    const shown = await shownDocuments(sellerId);

    const none = await decideRaw(sellerId, approval, admin);
    expect(none.status).toBe(422);
    expect(none.body.fieldErrors).toMatchObject([{ field: "documents" }]);
    for (const documents of [
      shown.slice(1),
      shown.map((doc, i) => (i === 0 ? { ...doc, sha256: "b".repeat(64) } : doc)),
      [...shown, { docId: randomUUID(), sha256: "c".repeat(64) }],
      [shown[0]!, shown[0]!],
    ]) {
      const result = await decideRaw(sellerId, { ...approval, documents }, admin);
      expect(result.status).toBe(409);
      expect(result.body.code).toBe("VERSION_CONFLICT");
    }
    expect((await seller(sellerId)).status).toBe("PENDING_APPROVAL");
    expect((await db().sellerKycDocument.findMany({ where: { sellerId } })).map((doc) => doc.status)).toEqual(["REVIEW_READY", "REVIEW_READY"]);

    expect((await decideRaw(sellerId, { ...approval, documents: [...shown].reverse() }, admin)).status).toBe(200);
  });

  it("refuses when a page set was replaced after the screen loaded, even at the same version", async () => {
    const vendor = await seedVendor();
    const sellerId = vendor.seller.id;
    const shown = await shownDocuments(sellerId);
    await db().sellerKycDocument.update({ where: { id: vendor.docs[0]!.id }, data: { artifactDigestSha256: "d".repeat(64) } });
    const result = await decideRaw(sellerId, { ...approval, documents: shown }, await staff("ADMIN"));
    expect(result.status).toBe(409);
    expect((await seller(sellerId)).status).toBe("PENDING_APPROVAL");
  });
});

describe("the two holder names", () => {
  it("are returned side by side with a flag when they differ", async () => {
    const vendor = await seedVendor();
    const sellerId = vendor.seller.id;
    const detail = async () => (await call(detailRoute.GET, "GET", `/staff/vendors/${sellerId}`, { as: await staff("ADMIN"), params: { sellerId } })).body;
    expect(await detail()).toMatchObject({ kycHolderName: "Amina Uwase", holderNameMismatch: false });
    await db().seller.update({ where: { id: sellerId }, data: { kycHolderName: "Grace Mukamana" } });
    expect(await detail()).toMatchObject({ kycHolderName: "Grace Mukamana", holderNameMismatch: true });
    await db().seller.update({ where: { id: sellerId }, data: { kycHolderName: null } });
    expect((await detail()).readiness.missing).toEqual(["kycHolderName"]);
  });
});
