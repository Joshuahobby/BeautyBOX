import { HOURS_PRESETS } from "@/lib/weekly-hours";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { kycStorage, mediaStorage, setAdaptersForTests } from "@/adapters/registry";
import { now } from "@/modules/shared/clock";
import { GUEST_COOKIE } from "@/modules/session/guest-session";
import { db } from "@/server/db";
import { AGREEMENT_VERSION } from "@/server/http/vendor-schemas";
import * as signupRoute from "@/app/api/v1/vendor/signup/route";
import * as onboardingRoute from "@/app/api/v1/vendor/onboarding/route";
import * as submitRoute from "@/app/api/v1/vendor/onboarding/submit/route";
import * as stepUpRoute from "@/app/api/v1/vendor/step-up/route";
import * as vendorMfaRoute from "@/app/api/v1/vendor/mfa/route";
import * as kycIntents from "@/app/api/v1/vendor/kyc/upload-intents/route";
import * as kycContent from "@/app/api/v1/vendor/kyc/[docId]/content/route";
import * as kycFinalize from "@/app/api/v1/vendor/kyc/[docId]/finalize/route";
import * as mediaIntents from "@/app/api/v1/vendor/media/upload-intents/route";
import * as mediaContent from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import * as mediaFinalize from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import * as staffList from "@/app/api/v1/staff/vendors/route";
import * as staffDetail from "@/app/api/v1/staff/vendors/[sellerId]/route";
import * as staffDecision from "@/app/api/v1/staff/vendors/[sellerId]/decision/route";
import * as staffKyc from "@/app/api/v1/staff/vendors/[sellerId]/kyc/[docId]/route";
import * as staffMfaReset from "@/app/api/v1/staff/vendors/[sellerId]/mfa-reset/route";
import * as staffSettings from "@/app/api/v1/staff/settings/route";
import { advanceSeconds, drainJobs, newCustomer, ownerQuery, resetDatabase, seedShop } from "./harness";

// Phase 2 M1 two-tenant IDOR and persona-isolation suite (Task 7, Review Focus #1). Vendor A and
// Vendor B are real shops created through the real sign-up route; every attack goes through the real
// Next route handlers against the real test database. A shop id, upload id or document id that
// belongs to another tenant must behave exactly like one that does not exist.

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type CallOptions = {
  vendor?: string; staff?: string; body?: unknown; raw?: Buffer; contentType?: string; params?: Record<string, string>;
  origin?: boolean; key?: string | null; headers?: Record<string, string>;
};

const origin = () => process.env.APP_ORIGIN!;
const tokenKey = () => `test-${randomUUID()}`;
const turnstile = { verify: vi.fn(async ({ token }: { token: string }) => token === "test-pass") };
let authAdmin: FakeAuthAdminAdapter;
let firstPartyId: string;
const staffCache = new Map<string, string>();

async function call(handler: unknown, method: string, path: string, opts: CallOptions = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.origin !== false) headers.origin = origin();
  if (opts.vendor) headers["x-test-vendor"] = opts.vendor;
  if (opts.staff) headers["x-test-staff"] = opts.staff;
  if (method !== "GET") {
    headers["content-type"] = opts.contentType ?? "application/json";
    if (opts.key !== null) headers["idempotency-key"] = opts.key ?? tokenKey();
  }
  const body = opts.raw ? new Uint8Array(opts.raw) : opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const response = await (handler as Handler)(
    new NextRequest(`${origin()}/api/v1${path}`, { method, headers, body }),
    { params: Promise.resolve(opts.params ?? {}) },
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  const isJson = (response.headers.get("content-type") ?? "").includes("json");
  // The response shape differs per route; each test asserts the fields it needs.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, headers: response.headers, bytes, body: (isJson && bytes.length ? JSON.parse(bytes.toString("utf8")) : null) as Record<string, any> };
}

const png = (background = "teal") => sharp({ create: { width: 400, height: 400, channels: 3, background } }).png().toBuffer();

async function staff(role: "ADMIN" | "OPERATIONS") {
  const cached = staffCache.get(role);
  if (cached) return cached;
  const authUserId = randomUUID();
  await db().staffMember.create({ data: { authUserId, email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`, displayName: role, role } });
  const header = `${authUserId}:aal2`;
  staffCache.set(role, header);
  return header;
}

async function enableSignup() {
  const admin = await staff("ADMIN");
  const current = (await call(staffSettings.GET, "GET", "/staff/settings", { staff: admin })).body;
  const { version, publicationBlocks: _blocks, ...editable } = current;
  const saved = await call(staffSettings.PUT, "PUT", "/staff/settings", {
    staff: admin, body: { expectedVersion: version, settings: { ...editable, vendorSignupEnabled: true }, reason: "Open sign-up" },
  });
  expect(saved.status).toBe(200);
}

type Vendor = { name: string; email: string; authUserId: string; sellerId: string; aal1: string; aal2: string };

async function signUp(name: string): Promise<Vendor> {
  const address = `${name.toLowerCase().replace(/\W+/g, "-")}-${randomUUID().slice(0, 6)}@example.test`;
  const response = await call(signupRoute.POST, "POST", "/vendor/signup", {
    body: { email: address, password: "correct horse 9 staple", displayName: name, turnstileToken: "test-pass" }, key: null,
  });
  expect(response.status).toBe(201);
  const membership = await db().sellerMembership.findFirstOrThrow({ where: { email: address } });
  return { name, email: address, authUserId: membership.authUserId, sellerId: membership.sellerId, aal1: `${membership.authUserId}:aal1`, aal2: `${membership.authUserId}:aal2` };
}

const readOnboarding = (vendor: Vendor, as = vendor.aal1, extra: Pick<CallOptions, "headers"> & { query?: string } = {}) =>
  call(onboardingRoute.GET, "GET", `/vendor/onboarding${extra.query ?? ""}`, { vendor: as, headers: extra.headers });

async function putDraft(vendor: Vendor, patch: Record<string, unknown>, step = 1) {
  const state = (await readOnboarding(vendor)).body;
  return call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", {
    vendor: vendor.aal1, body: { expectedVersion: state.version, onboardingStep: step, ...patch },
  });
}

/** A write whose version comes from a session that may read, so only the writing session decides the outcome. */
async function writeAs(vendor: Vendor, as: string, patch: Record<string, unknown>, headers?: Record<string, string>) {
  const version = (await sellerOf(vendor.sellerId)).version;
  return call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", { vendor: as, headers, body: { expectedVersion: version, onboardingStep: 1, ...patch } });
}

async function branding(vendor: Vendor, bytes: Buffer, finalize: boolean) {
  const intent = await call(mediaIntents.POST, "POST", "/vendor/media/upload-intents", {
    vendor: vendor.aal1, body: { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: bytes.length },
  });
  expect(intent.status).toBe(200);
  const uploadId = intent.body.uploadId as string;
  expect((await call(mediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, { vendor: vendor.aal1, params: { uploadId }, raw: bytes, contentType: "image/png" })).status).toBe(200);
  if (finalize) {
    const done = await call(mediaFinalize.POST, "POST", `/vendor/media/${uploadId}/finalize`, { vendor: vendor.aal1, params: { uploadId }, body: { alt: "Logo" } });
    expect(done.body).toMatchObject({ state: "FINALIZED" });
  }
  return uploadId;
}

async function kyc(vendor: Vendor, docType: string, bytes: Buffer, finalize: boolean) {
  const intent = await call(kycIntents.POST, "POST", "/vendor/kyc/upload-intents", {
    vendor: vendor.aal1, body: { docType, mimeType: "image/png", sizeBytes: bytes.length },
  });
  expect(intent.status).toBe(200);
  const docId = intent.body.docId as string;
  expect((await call(kycContent.PUT, "PUT", `/vendor/kyc/${docId}/content`, { vendor: vendor.aal1, params: { docId }, raw: bytes, contentType: "image/png" })).status).toBe(200);
  if (finalize) {
    const done = await call(kycFinalize.POST, "POST", `/vendor/kyc/${docId}/finalize`, { vendor: vendor.aal1, params: { docId }, body: {} });
    expect(done.body).toMatchObject({ status: "REVIEW_READY" });
  }
  return docId;
}

const draftFor = (name: string, slug: string) => ({
  shopName: name, slug, bio: `${name} sells skincare.`, neighborhood: "Remera", entityType: "REGISTERED_BUSINESS",
  contactPhone: "0788 123 456", businessTin: "123456789",
  dispatch: { label: `${name} studio`, addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1, hours: HOURS_PRESETS.MON_SAT.hours },
  kycHolderName: "Amina Uwase",
  payout: { method: "MTN_MOMO_RWA", destination: "0788 123 457", accountHolderName: "Owner" },
});

/**
 * A shop with a complete draft: finalized logo and both business documents, plus an unfinished
 * document upload and an unfinished branding upload whose bytes sit in private staging storage.
 */
async function readyVendor(name: string, slug: string) {
  const vendor = await signUp(name);
  const logoUploadId = await branding(vendor, await png(), true);
  expect((await putDraft(vendor, { ...draftFor(name, slug), logoUploadId }, 4)).status).toBe(200);
  const rdb = await kyc(vendor, "RDB_CERTIFICATE", await png("white"), true);
  const tin = await kyc(vendor, "TIN_CERTIFICATE", await png("silver"), true);
  const pendingDoc = await kyc(vendor, "PASSPORT", await png("navy"), false);
  const pendingUpload = await branding(vendor, await png("gold"), false);
  return { vendor, logoUploadId, rdb, tin, pendingDoc, pendingUpload };
}

async function mailboxCode(address: string) {
  const { rows } = await ownerQuery(
    `SELECT body FROM devsim.email_messages WHERE recipient = $1 AND subject = 'BeautyBOX - Your verification code'
       AND outcome = 'ACCEPTED' ORDER BY created_at DESC LIMIT 1`,
    [address],
  );
  const code = /verification code is (\d{6})\./.exec(rows[0]?.body ?? "")?.[1];
  if (!code) throw new Error("No verification code in the simulated mailbox");
  return code;
}

async function issueStepUp(vendor: Vendor, as = vendor.aal1) {
  advanceSeconds(61);
  const issued = await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: as, body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
  expect(issued.status).toBe(200);
  await drainJobs();
  return { challengeId: issued.body.challengeId as string, otp: await mailboxCode(vendor.email) };
}

const submitBody = async (vendor: Vendor, challengeId: string, otp: string) => ({
  expectedVersion: (await readOnboarding(vendor)).body.version, challengeId, otp, turnstileToken: "test-pass",
  agreementVersion: AGREEMENT_VERSION, agreementAccepted: true,
});

const sellerOf = (id: string) => db().seller.findUniqueOrThrow({ where: { id } });
const refusal = (response: { status: number; body: Record<string, unknown> | null }) => ({ status: response.status, code: response.body?.code, message: response.body?.message });

let A: Awaited<ReturnType<typeof readyVendor>>;
let B: Awaited<ReturnType<typeof readyVendor>>;

beforeEach(async () => {
  await resetDatabase();
  staffCache.clear();
  firstPartyId = (await seedShop()).seller.id;
  turnstile.verify.mockClear();
  authAdmin = new FakeAuthAdminAdapter();
  setAdaptersForTests({ authAdmin, turnstile, email: new FakeEmailAdapter() });
  await enableSignup();
  A = await readyVendor("Vendor A Shop", "vendor-a-shop");
  B = await readyVendor("Vendor B Shop", "vendor-b-shop");
});
afterEach(() => {
  vi.restoreAllMocks();
  setAdaptersForTests({});
});

describe("KYC documents", () => {
  it("answers Vendor B's reads, uploads and finalizations of Vendor A's documents exactly like a missing document, changing nothing", async () => {
    const b = B.vendor.aal1;
    const storage = kycStorage();
    const rowsBefore = await db().sellerKycDocument.findMany({ where: { sellerId: A.vendor.sellerId }, orderBy: { id: "asc" } });
    const pendingBefore = rowsBefore.find((row) => row.id === A.pendingDoc)!;
    expect(pendingBefore).toMatchObject({ status: "QUARANTINED", sellerId: A.vendor.sellerId });
    const quarantineBytes = await storage.readQuarantine(pendingBefore.quarantineStorageKey!);
    expect(quarantineBytes).not.toBeNull();
    const finalized = rowsBefore.find((row) => row.id === A.rdb)!;
    const pageBytes = await storage.readReviewed(`${finalized.reviewedStorageKey}/p1.png`);
    expect(pageBytes).not.toBeNull();

    const attacker = await png("red");
    const missing = randomUUID();
    for (const docId of [A.pendingDoc, A.rdb, A.tin]) {
      const attempts = {
        content: await call(kycContent.PUT, "PUT", `/vendor/kyc/${docId}/content`, { vendor: b, params: { docId }, raw: attacker, contentType: "image/png" }),
        finalize: await call(kycFinalize.POST, "POST", `/vendor/kyc/${docId}/finalize`, { vendor: b, params: { docId }, body: {} }),
      };
      const control = {
        content: await call(kycContent.PUT, "PUT", `/vendor/kyc/${missing}/content`, { vendor: b, params: { docId: missing }, raw: attacker, contentType: "image/png" }),
        finalize: await call(kycFinalize.POST, "POST", `/vendor/kyc/${missing}/finalize`, { vendor: b, params: { docId: missing }, body: {} }),
      };
      for (const step of ["content", "finalize"] as const) {
        expect(attempts[step].status, `${docId} ${step}`).toBe(404);
        expect(refusal(attempts[step]), `${docId} ${step} must not tell a real id from a missing one`).toEqual(refusal(control[step]));
      }
    }
    expect(await db().sellerKycDocument.findMany({ where: { sellerId: A.vendor.sellerId }, orderBy: { id: "asc" } })).toEqual(rowsBefore);
    expect(await storage.readQuarantine(pendingBefore.quarantineStorageKey!)).toEqual(quarantineBytes);
    expect(await storage.readReviewed(`${finalized.reviewedStorageKey}/p1.png`)).toEqual(pageBytes);
    expect(await db().sellerKycDocument.count({ where: { sellerId: B.vendor.sellerId, id: { in: [A.pendingDoc, A.rdb, A.tin] } } })).toBe(0);
    // Vendor B's own view never lists A's documents, and A can still finish its own upload.
    expect(JSON.stringify((await readOnboarding(B.vendor)).body.documents)).not.toMatch(new RegExp(`${A.rdb}|${A.tin}|${A.pendingDoc}`));
    const own = await call(kycFinalize.POST, "POST", `/vendor/kyc/${A.pendingDoc}/finalize`, { vendor: A.vendor.aal1, params: { docId: A.pendingDoc }, body: {} });
    expect(own.body).toMatchObject({ docId: A.pendingDoc, status: "REVIEW_READY" });
  });
});

describe("shop branding uploads", () => {
  it("hides Vendor A's uploads from Vendor B and refuses to attach them to Vendor B's shop", async () => {
    const b = B.vendor.aal1;
    const storageBefore = await db().mediaUpload.findMany({ where: { sellerId: A.vendor.sellerId }, orderBy: { id: "asc" } });
    const pending = storageBefore.find((row) => row.id === A.pendingUpload)!;
    expect(pending).toMatchObject({ state: "INTENT", purpose: "SHOP_BRANDING" });
    const staged = await mediaStorage().readStaging(pending.stagingKey);
    expect(staged).not.toBeNull();
    expect(staged!.length).toBeGreaterThan(0);
    const finalized = storageBefore.find((row) => row.id === A.logoUploadId)!;
    expect(finalized.state).toBe("FINALIZED");
    const privateBytes = await mediaStorage().readPrivate(finalized.storageKey!);
    expect(privateBytes).not.toBeNull();
    expect(privateBytes!.length).toBeGreaterThan(0);

    const attacker = await png("red");
    const missing = randomUUID();
    for (const uploadId of [A.pendingUpload, A.logoUploadId]) {
      const content = await call(mediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, { vendor: b, params: { uploadId }, raw: attacker, contentType: "image/png" });
      const finalize = await call(mediaFinalize.POST, "POST", `/vendor/media/${uploadId}/finalize`, { vendor: b, params: { uploadId }, body: { alt: "x" } });
      const controlContent = await call(mediaContent.PUT, "PUT", `/vendor/media/${missing}/content`, { vendor: b, params: { uploadId: missing }, raw: attacker, contentType: "image/png" });
      const controlFinalize = await call(mediaFinalize.POST, "POST", `/vendor/media/${missing}/finalize`, { vendor: b, params: { uploadId: missing }, body: { alt: "x" } });
      expect(content.status).toBe(404);
      expect(finalize.status).toBe(404);
      expect(refusal(content)).toEqual(refusal(controlContent));
      expect(refusal(finalize)).toEqual(refusal(controlFinalize));
    }
    expect(await db().mediaUpload.findMany({ where: { sellerId: A.vendor.sellerId }, orderBy: { id: "asc" } })).toEqual(storageBefore);
    expect(await mediaStorage().readStaging(pending.stagingKey)).toEqual(staged);
    expect(await mediaStorage().readPrivate(finalized.storageKey!)).toEqual(privateBytes);

    // Attaching A's finished upload as B's logo or banner is refused, and B's shop keeps no reference to it.
    for (const field of ["logoUploadId", "bannerUploadId"]) {
      const attach = await putDraft(B.vendor, { [field]: A.logoUploadId });
      expect(attach.status, field).toBe(422);
      expect(attach.body.fieldErrors.map((error: { field: string }) => error.field), field).toContain(field);
      expect(JSON.stringify(attach.body)).not.toContain(finalized.storageKey!);
    }
    const ownLogo = await db().mediaUpload.findUniqueOrThrow({ where: { id: B.logoUploadId } });
    expect(await sellerOf(B.vendor.sellerId)).toMatchObject({ bannerStorageKey: null, logoStorageKey: ownLogo.storageKey });
    expect(ownLogo.storageKey).not.toBe(finalized.storageKey);

    // Control: the owner can still finish its own unfinished upload, which Vendor B could not touch.
    const own = await call(mediaFinalize.POST, "POST", `/vendor/media/${A.pendingUpload}/finalize`, {
      vendor: A.vendor.aal1, params: { uploadId: A.pendingUpload }, body: { alt: "Banner" },
    });
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ uploadId: A.pendingUpload, state: "FINALIZED" });
    expect((await db().mediaUpload.findUniqueOrThrow({ where: { id: A.pendingUpload } })).storageKey).toMatch(/^branding\//);
  });
});

describe("a screen opened for another account changes nothing (Phase 2 M2b, CC-51)", () => {
  it("rejects stale uploads and submit before writing either application or any object", async () => {
    const { challengeId, otp } = await issueStepUp(B.vendor);
    const snapshot = () => Promise.all([
      sellerOf(A.vendor.sellerId), sellerOf(B.vendor.sellerId),
      db().sellerKycDocument.findMany({ orderBy: { id: "asc" } }),
      db().mediaUpload.findMany({ orderBy: { id: "asc" } }),
      db().auditEvent.count(), db().idempotencyRecord.count(),
    ]);
    const before = await snapshot();
    const storage = [
      vi.spyOn(kycStorage(), "quarantineUploadTarget"), vi.spyOn(kycStorage(), "putQuarantine"),
      vi.spyOn(kycStorage(), "putReviewedImmutable"), vi.spyOn(mediaStorage(), "uploadTarget"),
      vi.spyOn(mediaStorage(), "putStaging"), vi.spyOn(mediaStorage(), "putPrivate"),
    ];
    const vendor = B.vendor.aal1;
    const expectedSellerId = A.vendor.sellerId;
    const raw = await png("pink");
    const file = { expectedSellerId, mimeType: "image/png", sizeBytes: raw.length };
    const content = { vendor, raw, contentType: file.mimeType };
    const query = "?expectedSellerId=" + expectedSellerId;
    const results = [
      await call(kycIntents.POST, "POST", "/vendor/kyc/upload-intents", { vendor, body: { ...file, docType: "PASSPORT" } }),
      await call(mediaIntents.POST, "POST", "/vendor/media/upload-intents", { vendor, body: { ...file, purpose: "SHOP_BRANDING" } }),
      await call(kycContent.PUT, "PUT", "/vendor/kyc/" + B.pendingDoc + "/content" + query, { ...content, params: { docId: B.pendingDoc } }),
      await call(mediaContent.PUT, "PUT", "/vendor/media/" + B.pendingUpload + "/content" + query, { ...content, params: { uploadId: B.pendingUpload } }),
      await call(kycFinalize.POST, "POST", "/vendor/kyc/" + B.pendingDoc + "/finalize" + query, { vendor, params: { docId: B.pendingDoc } }),
      await call(mediaFinalize.POST, "POST", "/vendor/media/" + B.pendingUpload + "/finalize" + query, { vendor, params: { uploadId: B.pendingUpload }, body: { alt: "Logo" } }),
      await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", { vendor, body: { ...await submitBody(B.vendor, challengeId, otp), expectedSellerId } }),
    ];
    expect(results.map(({ status, body }) => [status, body.code])).toEqual(Array(7).fill([409, "ACCOUNT_CHANGED"]));
    for (const operation of storage) expect(operation).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it("returns private revision hints only to a bound wizard and distinguishes equal masks", async () => {
    const vendor = A.vendor;
    const bound = async () => (await readOnboarding(vendor, vendor.aal1, { query: "?expectedSellerId=" + vendor.sellerId })).body;
    const legacy = (await readOnboarding(vendor)).body;
    expect(legacy).not.toHaveProperty("phoneRevision");
    expect(legacy).not.toHaveProperty("tinRevision");
    expect(legacy.payout).not.toHaveProperty("version");
    const before = await bound();
    const after = (await putDraft(vendor, {
      expectedSellerId: vendor.sellerId, contactPhone: "0788 333 456", businessTin: "987656789",
      payout: { method: "MTN_MOMO_RWA", destination: "0788 333 457", accountHolderName: "Owner" },
    })).body;
    expect(after.contactPhoneMasked).toBe(before.contactPhoneMasked);
    expect(after.businessTinMasked).toBe(before.businessTinMasked);
    expect(after.phoneRevision).not.toBe(before.phoneRevision);
    expect(after.tinRevision).not.toBe(before.tinRevision);
    expect(after.payout.version).toBe(before.payout.version + 1);
    expect(await bound()).toEqual(after);
  });

  it("allows a final save to follow only its own in-flight autosave", async () => {
    const vendor = A.vendor.aal1;
    const save = (expectedVersion: number, bio: string, key: string, supersedes?: string) =>
      call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", {
        vendor, key, body: { expectedSellerId: A.vendor.sellerId, expectedVersion, onboardingStep: 1, autosave: true, bio, supersedes },
      });
    const base = (await sellerOf(A.vendor.sellerId)).version;
    const prior = tokenKey();
    expect((await save(base, "Earlier", prior)).status).toBe(200);
    expect((await save(base, "Later text", tokenKey(), prior)).status).toBe(200);
    expect((await sellerOf(A.vendor.sellerId)).bio).toBe("Later text");
    expect((await save(base + 2, "Other screen", tokenKey())).status).toBe(200);
    expect((await save(base + 2, "Outdated", tokenKey(), prior)).status).toBe(409);
    expect((await sellerOf(A.vendor.sellerId)).bio).toBe("Other screen");
    expect((await save(base + 3, "Final first", tokenKey(), tokenKey())).status).toBe(200);
    expect((await save(base + 3, "Slower", tokenKey())).status).toBe(409);
  });

  it("refuses seller A's stale body sent with seller B's session, for both sellers, even at equal versions", async () => {
    // Line the two versions up, so the version check alone would let the write through.
    const aBefore = await sellerOf(A.vendor.sellerId);
    let bNow = await sellerOf(B.vendor.sellerId);
    while (bNow.version < aBefore.version) {
      expect((await putDraft(B.vendor, { bio: `B bio ${bNow.version}` })).status).toBe(200);
      bNow = await sellerOf(B.vendor.sellerId);
    }
    let aNow = aBefore;
    while (aNow.version < bNow.version) {
      expect((await putDraft(A.vendor, { bio: `A bio ${aNow.version}` })).status).toBe(200);
      aNow = await sellerOf(A.vendor.sellerId);
    }
    expect(aNow.version).toBe(bNow.version);
    const auditBefore = await db().auditEvent.count();

    // Seller A's old tab, with seller B now signed in: a save while typing and a Save and continue.
    const stale = { expectedSellerId: A.vendor.sellerId, expectedVersion: aNow.version, onboardingStep: 2, shopName: "A typed this", kycHolderName: "A Holder Name" };
    for (const body of [{ ...stale, autosave: true }, stale]) {
      const refused = await call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", { vendor: B.vendor.aal1, body });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: "ACCOUNT_CHANGED" });
    }
    // Reading for the old account is refused too, so B's draft is never shown on A's screen.
    const read = await call(onboardingRoute.GET, "GET", `/vendor/onboarding?expectedSellerId=${A.vendor.sellerId}`, { vendor: B.vendor.aal1 });
    expect(read.status).toBe(409);
    expect(read.body).toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(JSON.stringify(read.body)).not.toContain("Vendor B Shop");

    expect(await sellerOf(A.vendor.sellerId)).toEqual(aNow);
    expect(await sellerOf(B.vendor.sellerId)).toEqual(bNow);
    expect(await db().auditEvent.count()).toBe(auditBefore);

    // Control: B's own screen, naming B, saves as before.
    const own = await call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", {
      vendor: B.vendor.aal1, body: { expectedSellerId: B.vendor.sellerId, expectedVersion: bNow.version, onboardingStep: 2, autosave: true, bio: "B typed this" },
    });
    expect(own.status).toBe(200);
    expect((await sellerOf(B.vendor.sellerId)).bio).toBe("B typed this");
    const ownRead = await call(onboardingRoute.GET, "GET", `/vendor/onboarding?expectedSellerId=${B.vendor.sellerId}`, { vendor: B.vendor.aal1 });
    expect(ownRead.status).toBe(200);
  });

  it("counts saves made while typing apart from Save and continue", async () => {
    // Use up the allowance for saves while typing.
    let refused: Awaited<ReturnType<typeof call>> | null = null;
    // Up to two windows, in case a fixed window starts again while the loop runs.
    for (let i = 0; i < 260 && !refused; i++) {
      const version = (await sellerOf(B.vendor.sellerId)).version;
      const saved = await call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", {
        vendor: B.vendor.aal1, body: { expectedSellerId: B.vendor.sellerId, expectedVersion: version, onboardingStep: 1, autosave: true, bio: `typing ${i}` },
      });
      if (saved.status === 429) refused = saved;
      else expect(saved.status).toBe(200);
    }
    expect(refused?.body).toMatchObject({ code: "RATE_LIMITED" });
    // Save and continue still has its own allowance.
    const version = (await sellerOf(B.vendor.sellerId)).version;
    const manual = await call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", {
      vendor: B.vendor.aal1, body: { expectedSellerId: B.vendor.sellerId, expectedVersion: version, onboardingStep: 1, bio: "Saved by hand" },
    });
    expect(manual.status).toBe(200);
    expect((await sellerOf(B.vendor.sellerId)).bio).toBe("Saved by hand");
  });
});

describe("shop identity comes from the session only", () => {
  it("ignores a sellerId in the query string, the x-seller-id header or the path, and rejects one in the body", async () => {
    const aBefore = await sellerOf(A.vendor.sellerId);
    const spoof = { query: `?sellerId=${A.vendor.sellerId}&seller_id=${A.vendor.sellerId}`, headers: { "x-seller-id": A.vendor.sellerId } };
    const read = await readOnboarding(B.vendor, B.vendor.aal1, spoof);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ shopName: "Vendor B Shop", slug: "vendor-b-shop" });
    expect(JSON.stringify(read.body)).not.toContain("Vendor A Shop");

    const version = read.body.version;
    for (const extra of [{ sellerId: A.vendor.sellerId }, { seller_id: A.vendor.sellerId }, { sellerId: A.vendor.sellerId, shopName: "Hacked" }]) {
      const rejected = await call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", {
        vendor: B.vendor.aal1, body: { expectedVersion: version, onboardingStep: 4, shopName: "Hacked", ...extra },
      });
      expect(rejected.status, JSON.stringify(extra)).toBe(422);
    }
    const written = await call(onboardingRoute.PUT, "PUT", `/vendor/onboarding?sellerId=${A.vendor.sellerId}&seller_id=${A.vendor.sellerId}`, {
      vendor: B.vendor.aal1, headers: spoof.headers, body: { expectedVersion: version, onboardingStep: 4, shopName: "Vendor B Renamed" },
    });
    expect(written.status).toBe(200);
    expect(written.body.shopName).toBe("Vendor B Renamed");
    expect((await sellerOf(B.vendor.sellerId)).name).toBe("Vendor B Renamed");
    expect(await sellerOf(A.vendor.sellerId)).toEqual(aBefore);

    // Step-up, document intents and media intents are bound to the caller's own shop too.
    const challenge = await call(stepUpRoute.POST, "POST", `/vendor/step-up?sellerId=${A.vendor.sellerId}`, {
      vendor: B.vendor.aal1, headers: spoof.headers, body: { action: "VENDOR_ONBOARDING_SUBMIT" },
    });
    expect(challenge.status).toBe(200);
    expect(await db().stepUpChallenge.findUniqueOrThrow({ where: { id: challenge.body.challengeId } }))
      .toMatchObject({ sellerId: B.vendor.sellerId, actorAuthUserId: B.vendor.authUserId, resourceId: B.vendor.sellerId });
    expect((await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: B.vendor.aal1, body: { action: "VENDOR_ONBOARDING_SUBMIT", sellerId: A.vendor.sellerId } })).status).toBe(422);
    const doc = await call(kycIntents.POST, "POST", `/vendor/kyc/upload-intents?sellerId=${A.vendor.sellerId}`, {
      vendor: B.vendor.aal1, headers: spoof.headers, body: { docType: "NATIONAL_ID", mimeType: "image/png", sizeBytes: 100 },
    });
    expect(doc.status).toBe(200);
    expect((await db().sellerKycDocument.findUniqueOrThrow({ where: { id: doc.body.docId } })).sellerId).toBe(B.vendor.sellerId);
    expect((await call(kycIntents.POST, "POST", "/vendor/kyc/upload-intents", {
      vendor: B.vendor.aal1, body: { docType: "NATIONAL_ID", mimeType: "image/png", sizeBytes: 100, sellerId: A.vendor.sellerId },
    })).status).toBe(422);
    const upload = await call(mediaIntents.POST, "POST", `/vendor/media/upload-intents?sellerId=${A.vendor.sellerId}`, {
      vendor: B.vendor.aal1, headers: spoof.headers, body: { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: 100 },
    });
    expect(upload.status).toBe(200);
    expect((await db().mediaUpload.findUniqueOrThrow({ where: { id: upload.body.uploadId } })).sellerId).toBe(B.vendor.sellerId);
    expect((await call(mediaIntents.POST, "POST", "/vendor/media/upload-intents", {
      vendor: B.vendor.aal1, body: { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: 100, seller_id: A.vendor.sellerId },
    })).status).toBe(422);

    // A body that names Vendor A's shop, in either spelling, is a schema error before any code is checked.
    const { challengeId, otp } = await issueStepUp(B.vendor);
    const challengeBefore = await db().stepUpChallenge.findUniqueOrThrow({ where: { id: challengeId } });
    const clean = await submitBody(B.vendor, challengeId, otp);
    for (const extra of [{ sellerId: A.vendor.sellerId }, { seller_id: A.vendor.sellerId }]) {
      const submit = await call(submitRoute.POST, "POST", `/vendor/onboarding/submit?sellerId=${A.vendor.sellerId}`, {
        vendor: B.vendor.aal1, headers: spoof.headers, body: { ...clean, ...extra },
      });
      expect(submit.status, JSON.stringify(extra)).toBe(422);
      expect(await db().stepUpChallenge.findUniqueOrThrow({ where: { id: challengeId } }), JSON.stringify(extra)).toEqual(challengeBefore);
      expect((await sellerOf(B.vendor.sellerId)).status).toBe("DRAFT");
      expect(await sellerOf(A.vendor.sellerId)).toEqual(aBefore);
    }
    expect(await db().dispatchLocation.count({ where: { sellerId: { in: [A.vendor.sellerId, B.vendor.sellerId] } } })).toBe(0);

    // Vendor B's own valid, unmodified submission with Vendor A's identifiers in the query and a header
    // reaches the service and applies to Vendor B alone.
    const notesBefore = await db().vendorNotification.count({ where: { eventType: "VENDOR_ONBOARDING_SUBMITTED" } });
    const accepted = await call(submitRoute.POST, "POST", `/vendor/onboarding/submit?sellerId=${A.vendor.sellerId}&seller_id=${A.vendor.sellerId}`, {
      vendor: B.vendor.aal1, headers: spoof.headers, body: clean,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ status: "PENDING_APPROVAL", shopName: "Vendor B Renamed" });
    expect(await sellerOf(B.vendor.sellerId)).toMatchObject({ status: "PENDING_APPROVAL" });
    expect((await db().stepUpChallenge.findUniqueOrThrow({ where: { id: challengeId } })).consumedAt).toBeInstanceOf(Date);
    expect(await db().dispatchLocation.count({ where: { sellerId: B.vendor.sellerId } })).toBe(1);
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_ONBOARDING_SUBMITTED" } })).toBe(notesBefore + 1);
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_ONBOARDING_SUBMITTED", sellerId: B.vendor.sellerId, recipientEmail: B.vendor.email } })).toBe(1);
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_ONBOARDING_SUBMITTED", sellerId: A.vendor.sellerId } })).toBe(0);
    expect(await db().dispatchLocation.count({ where: { sellerId: A.vendor.sellerId } })).toBe(0);
    expect(await sellerOf(A.vendor.sellerId)).toEqual(aBefore);
  });

  it("refuses every privileged or evidence field a vendor tries to send, leaving the shop's status, terms and type unchanged", async () => {
    const before = await sellerOf(A.vendor.sellerId);
    const forbidden: Record<string, unknown>[] = [
      { status: "APPROVED" }, { commissionBpsOverride: 0 }, { trustedAutoPublish: true }, { isPaused: false }, { reviewNote: "ok" },
      { type: "FIRST_PARTY" }, { proof: "x" }, { stepUpProof: "x" }, { storageKey: "branding/x.webp" }, { logoStorageKey: "branding/x.webp" },
      { bannerStorageKey: "branding/x.webp" }, { reviewedStorageKey: "reviewed/x" }, { quarantineStorageKey: "quarantine/x" }, { payoutHoldActive: false },
    ];
    const email = `intruder-${randomUUID().slice(0, 6)}@example.test`;
    const sellersBefore = await db().seller.count();
    const idempotencyBefore = await db().idempotencyRecord.count();
    const verificationsBefore = turnstile.verify.mock.calls.length;
    for (const extra of forbidden) {
      const draft = await call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", {
        vendor: A.vendor.aal1, body: { expectedVersion: before.version, onboardingStep: 4, shopName: "Hacked", ...extra },
      });
      expect(draft.status, `PUT ${JSON.stringify(extra)}`).toBe(422);
      const submit = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", {
        vendor: A.vendor.aal1, body: {
          expectedVersion: before.version, challengeId: randomUUID(), otp: "123456", turnstileToken: "test-pass",
          agreementVersion: AGREEMENT_VERSION, agreementAccepted: true, ...extra,
        },
      });
      expect(submit.status, `submit ${JSON.stringify(extra)}`).toBe(422);
      const signup = await call(signupRoute.POST, "POST", "/vendor/signup", {
        body: { email, password: "correct horse 9 staple", displayName: "Intruder", turnstileToken: "test-pass", ...extra }, key: null,
      });
      expect(signup.status, `signup ${JSON.stringify(extra)}`).toBe(422);
    }
    expect(await sellerOf(A.vendor.sellerId)).toEqual(before);
    expect(before).toMatchObject({ type: "THIRD_PARTY", status: "DRAFT", isPaused: false, trustedAutoPublish: false, commissionBpsOverride: null });
    expect(await db().seller.count()).toBe(sellersBefore);
    expect(await db().sellerMembership.count({ where: { email } })).toBe(0);
    expect(await db().idempotencyRecord.count()).toBe(idempotencyBefore);
    // Every refused request carried a Turnstile token the fake would accept, yet none reached verification.
    expect(turnstile.verify.mock.calls.length - verificationsBefore).toBe(0);
  });
});

describe("disjoint personas", () => {
  it("denies a staff member's identity on every vendor route, and a vendor's identity on every staff route", async () => {
    const admin = await staff("ADMIN");
    const staffId = admin.split(":")[0]!;
    const asStaff = `${staffId}:aal2`;
    const sellersBefore = await db().seller.findMany({ orderBy: { id: "asc" } });
    const auditBefore = new Set((await db().auditEvent.findMany({ select: { id: true } })).map((event) => event.id));
    const doc = randomUUID();
    const vendorCalls: [string, unknown, string, string, Partial<CallOptions>][] = [
      ["onboarding GET", onboardingRoute.GET, "GET", "/vendor/onboarding", {}],
      ["onboarding PUT", onboardingRoute.PUT, "PUT", "/vendor/onboarding", { body: { expectedVersion: 1, onboardingStep: 1, shopName: "Staff shop" } }],
      ["submit", submitRoute.POST, "POST", "/vendor/onboarding/submit", { body: { expectedVersion: 1, challengeId: randomUUID(), otp: "123456", turnstileToken: "test-pass", agreementVersion: AGREEMENT_VERSION, agreementAccepted: true } }],
      ["step-up", stepUpRoute.POST, "POST", "/vendor/step-up", { body: { action: "VENDOR_ONBOARDING_SUBMIT" } }],
      ["mfa GET", vendorMfaRoute.GET, "GET", "/vendor/mfa", {}],
      ["mfa POST", vendorMfaRoute.POST, "POST", "/vendor/mfa", { body: {} }],
      ["kyc intent", kycIntents.POST, "POST", "/vendor/kyc/upload-intents", { body: { docType: "PASSPORT", mimeType: "image/png", sizeBytes: 100 } }],
      ["kyc content", kycContent.PUT, "PUT", `/vendor/kyc/${doc}/content`, { params: { docId: doc }, raw: Buffer.from("x"), contentType: "image/png" }],
      ["kyc finalize", kycFinalize.POST, "POST", `/vendor/kyc/${doc}/finalize`, { params: { docId: doc }, body: {} }],
      ["media intent", mediaIntents.POST, "POST", "/vendor/media/upload-intents", { body: { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: 100 } }],
      ["media content", mediaContent.PUT, "PUT", `/vendor/media/${doc}/content`, { params: { uploadId: doc }, raw: Buffer.from("x"), contentType: "image/png" }],
      ["media finalize", mediaFinalize.POST, "POST", `/vendor/media/${doc}/finalize`, { params: { uploadId: doc }, body: { alt: "x" } }],
    ];
    for (const [label, handler, method, path, opts] of vendorCalls) {
      const spoofed = await call(handler, method, path, { ...opts, vendor: asStaff });
      expect([401, 403], `staff on vendor ${label}`).toContain(spoofed.status);
      expect(spoofed.bytes.toString()).not.toContain("Vendor A Shop");
    }

    // An administrator's identity in the vendor cookie, sent with no vendor header, still opens nothing
    // (even at aal2), while a vendor's own cookie opens its own shop.
    const cookieOnly = (value: string) => call(onboardingRoute.GET, "GET", "/vendor/onboarding", { headers: { cookie: `bb_test_vendor=${value}` } });
    const staffCookie = await cookieOnly(asStaff);
    expect(staffCookie.status).toBe(403);
    expect(staffCookie.bytes.toString()).not.toContain("Vendor A Shop");
    const vendorCookie = await cookieOnly(A.vendor.aal1);
    expect(vendorCookie.status).toBe(200);
    expect(vendorCookie.body).toMatchObject({ shopName: "Vendor A Shop" });

    const sellerId = A.vendor.sellerId;
    const params = { sellerId };
    const asVendor = A.vendor.aal2;
    const staffCalls: [string, unknown, string, string, Partial<CallOptions>][] = [
      ["queue", staffList.GET, "GET", "/staff/vendors", {}],
      ["detail", staffDetail.GET, "GET", `/staff/vendors/${sellerId}`, { params }],
      ["override", staffDetail.PATCH, "PATCH", `/staff/vendors/${sellerId}`, { params, body: { expectedVersion: 1, reason: "x", trustedAutoPublish: true } }],
      ["decision", staffDecision.POST, "POST", `/staff/vendors/${sellerId}/decision`, { params, body: { expectedVersion: 1, decision: "APPROVE", reason: "x" } }],
      ["mfa-reset", staffMfaReset.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { params, body: { reason: "x" } }],
      ["kyc", staffKyc.GET, "GET", `/staff/vendors/${sellerId}/kyc/${A.rdb}?meta=1`, { params: { sellerId, docId: A.rdb } }],
      ["settings GET", staffSettings.GET, "GET", "/staff/settings", {}],
    ];
    for (const [label, handler, method, path, opts] of staffCalls) {
      const spoofed = await call(handler, method, path, { ...opts, staff: asVendor });
      expect([401, 403], `vendor on staff ${label}`).toContain(spoofed.status);
      const vendorCookie = await call(handler, method, path, { ...opts, headers: { cookie: `bb_test_vendor=${asVendor}` } });
      expect([401, 403], `vendor cookie on staff ${label}`).toContain(vendorCookie.status);
    }
    expect(await db().seller.findMany({ orderBy: { id: "asc" } })).toEqual(sellersBefore);
    // Only the denial records the staff gate writes for a signed-in non-staff identity (one per staff
    // endpoint called with the vendor's identity); nothing about any shop changed.
    expect((await db().auditEvent.findMany()).filter((event) => !auditBefore.has(event.id)).map((event) => event.action))
      .toEqual(Array(staffCalls.length).fill("NON_STAFF_DENIED"));
    expect(await db().sellerMembership.count({ where: { authUserId: staffId } })).toBe(0);
  });

  it("refuses a staff member's e-mail at sign-up, and a customer guest cookie opens no vendor session", async () => {
    const staffEmail = "Staff.Owner@Example.test";
    await db().staffMember.create({ data: { authUserId: randomUUID(), email: staffEmail, displayName: "Owner", role: "SUPPORT" } });
    const create = vi.spyOn(authAdmin, "createVendorUser");
    const membershipsBefore = await db().sellerMembership.count();
    for (const address of [staffEmail, staffEmail.toLowerCase(), staffEmail.toUpperCase()]) {
      const signup = await call(signupRoute.POST, "POST", "/vendor/signup", {
        body: { email: address, password: "correct horse 9 staple", displayName: "Taker", turnstileToken: "test-pass" }, key: null,
      });
      expect(signup.status, address).toBe(409);
      expect(signup.body.message).toBe("We could not start your application. If you used Google, try Google again or contact BeautyBOX support.");
    }
    expect(create).not.toHaveBeenCalled();
    expect(await db().sellerMembership.count()).toBe(membershipsBefore);

    const guest = await newCustomer();
    const cookie = `${GUEST_COOKIE}=${guest.token}`;
    const handlers: [unknown, string, string, Partial<CallOptions>][] = [
      [onboardingRoute.GET, "GET", "/vendor/onboarding", {}],
      [vendorMfaRoute.GET, "GET", "/vendor/mfa", {}],
      [stepUpRoute.POST, "POST", "/vendor/step-up", { body: { action: "VENDOR_ONBOARDING_SUBMIT" } }],
      [kycIntents.POST, "POST", "/vendor/kyc/upload-intents", { body: { docType: "PASSPORT", mimeType: "image/png", sizeBytes: 100 } }],
      [mediaIntents.POST, "POST", "/vendor/media/upload-intents", { body: { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: 100 } }],
    ];
    for (const [handler, method, path, opts] of handlers) {
      expect((await call(handler, method, path, { ...opts, headers: { cookie } })).status, path).toBe(401);
    }
    expect((await call(staffList.GET, "GET", "/staff/vendors", { headers: { cookie } })).status).toBe(401);
  });

  it("requires strong sign-in for a vendor with authenticator enrolment, and never revives a pre-reset session once recovery finishes", async () => {
    const vendor = B.vendor;
    const sellerId = vendor.sellerId;
    const admin = await staff("ADMIN");
    const signedIn = (session: string, at: Date) => ({ "x-test-vendor-session": session, "x-test-vendor-auth-at": String(at.getTime()) });
    advanceSeconds(1);
    const oldSession = signedIn("old-sess", now());
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal1, body: {} })).status).toBe(403);
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers: oldSession })).body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    // Enrolled: a password-only session can no longer read or change the application, even with a valid version.
    expect((await readOnboarding(vendor, vendor.aal1)).status).toBe(403);
    expect((await writeAs(vendor, vendor.aal1, { shopName: "Changed" })).status).toBe(403);
    expect((await readOnboarding(vendor, vendor.aal2, { headers: oldSession })).status).toBe(200);
    expect((await sellerOf(sellerId)).name).toBe("Vendor B Shop");

    advanceSeconds(5);
    const beforeReset = now();
    advanceSeconds(5);
    const reset = await call(staffMfaReset.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { staff: admin, params: { sellerId }, body: { reason: "Lost authenticator." } });
    expect(reset.body).toEqual({ sellerId, mfaState: "RECOVERY_PENDING" });
    const stale = { "x-test-vendor-auth-at": String(beforeReset.getTime()) };
    for (const [label, status] of [
      ["aal1 onboarding", (await readOnboarding(vendor, vendor.aal1)).status],
      ["aal2 onboarding", (await readOnboarding(vendor, vendor.aal2)).status],
      ["aal1 mfa", (await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal1, body: {} })).status],
      ["stale aal2 mfa", (await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers: stale })).status],
      ["stale aal2 mfa status", (await call(vendorMfaRoute.GET, "GET", "/vendor/mfa", { vendor: vendor.aal2, headers: stale })).status],
    ] as const) expect(status, label).toBe(403);
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).toMatchObject({ mfaState: "RECOVERY_PENDING" });
    expect((await sellerOf(sellerId)).payoutHoldActive).toBe(true);

    advanceSeconds(2);
    const newSession = signedIn("new-sess", now());
    const fresh = await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers: newSession });
    expect(fresh.status).toBe(200);
    expect(fresh.body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    expect((await sellerOf(sellerId)).payoutHoldActive).toBe(false);

    // Recovery is complete. The session that signed in before the reset must stay locked out of every
    // vendor operation, including a protected write; the one that signed in after it works.
    for (const [label, status] of [
      ["old onboarding", (await readOnboarding(vendor, vendor.aal2, { headers: oldSession })).status],
      ["old write", (await writeAs(vendor, vendor.aal2, { shopName: "Written by the old session" }, oldSession)).status],
      ["old mfa status", (await call(vendorMfaRoute.GET, "GET", "/vendor/mfa", { vendor: vendor.aal2, headers: oldSession })).status],
      ["old mfa enrolment", (await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers: oldSession })).status],
    ] as const) expect(status, label).toBe(403);
    expect((await sellerOf(sellerId)).name).toBe("Vendor B Shop");
    expect((await readOnboarding(vendor, vendor.aal2, { headers: newSession })).status).toBe(200);
    expect((await call(vendorMfaRoute.GET, "GET", "/vendor/mfa", { vendor: vendor.aal2, headers: newSession })).body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers: newSession })).status).toBe(200);
    const written = await writeAs(vendor, vendor.aal2, { shopName: "Written by the new session" }, newSession);
    expect(written.status).toBe(200);
    expect((await sellerOf(sellerId)).name).toBe("Written by the new session");
    // Recovery of Vendor B never touched Vendor A.
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId: A.vendor.sellerId } })).toMatchObject({ mfaState: "OPTIONAL", credentialEpoch: 1 });
    expect((await readOnboarding(A.vendor)).status).toBe(200);
  });

  describe("a reset whose provider revocation has not finished", () => {
    const resetCall = (vendor: Vendor, admin: string, key: string) =>
      call(staffMfaReset.POST, "POST", `/staff/vendors/${vendor.sellerId}/mfa-reset`, { staff: admin, params: { sellerId: vendor.sellerId }, body: { reason: "Lost authenticator." }, key });
    const recover = (vendor: Vendor, headers?: Record<string, string>) =>
      call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers });
    const state = async (vendor: Vendor) => ({
      membership: await db().sellerMembership.findFirstOrThrow({ where: { sellerId: vendor.sellerId } }),
      seller: await sellerOf(vendor.sellerId),
    });
    const sessionAt = (id: string) => ({ "x-test-vendor-session": id, "x-test-vendor-auth-at": String(now().getTime()) });

    it("keeps recovery closed and the payout hold on while revocation is still running, then opens it only for sign-ins after it finished", async () => {
      const vendor = B.vendor;
      const admin = await staff("ADMIN");
      expect((await recover(vendor)).status).toBe(200);
      let finish!: () => void;
      const stalled = new Promise<void>((resolve) => { finish = resolve; });
      const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockImplementationOnce(() => stalled);

      const inflight = resetCall(vendor, admin, `test-${randomUUID()}`);
      await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1));
      expect(await state(vendor)).toMatchObject({ membership: { mfaState: "RECOVERY_PENDING", credentialEpoch: 2 }, seller: { payoutHoldActive: true } });
      advanceSeconds(2);
      const duringRevocation = sessionAt("during-revocation");
      expect((await recover(vendor, duringRevocation)).status).toBe(403);
      expect((await readOnboarding(vendor, vendor.aal2, { headers: duringRevocation })).status).toBe(403);
      expect(await state(vendor)).toMatchObject({ membership: { mfaState: "RECOVERY_PENDING" }, seller: { payoutHoldActive: true } });
      expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOKED", entityId: (await state(vendor)).membership.id } })).toBe(0);

      finish();
      expect((await inflight).status).toBe(200);
      expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOKED" } })).toBe(1);
      // Proof gathered while the provider was still revoking is older than the revocation.
      expect((await recover(vendor, duringRevocation)).status).toBe(403);
      expect(await state(vendor)).toMatchObject({ membership: { mfaState: "RECOVERY_PENDING" }, seller: { payoutHoldActive: true } });
      advanceSeconds(2);
      const recovered = await recover(vendor, sessionAt("after-revocation"));
      expect(recovered.status).toBe(200);
      expect(await state(vendor)).toMatchObject({ membership: { mfaState: "VERIFIED_REQUIRED" }, seller: { payoutHoldActive: false } });
    });

    it("keeps recovery closed after a failed revocation until a retry succeeds, and lifts only the hold the reset added", async () => {
      const vendor = A.vendor;
      const admin = await staff("ADMIN");
      await db().seller.update({ where: { id: vendor.sellerId }, data: { payoutHoldActive: true } });
      expect((await recover(vendor)).status).toBe(200);
      vi.spyOn(authAdmin, "revokeUserMfaAndSessions").mockRejectedValueOnce(new Error("provider down"));
      const key = `test-${randomUUID()}`;

      const failed = await resetCall(vendor, admin, key);
      expect(failed.status).toBe(503);
      expect(failed.body.code).toBe("PROVIDER_UNAVAILABLE");
      advanceSeconds(2);
      const afterFailure = sessionAt("after-failure");
      expect((await recover(vendor, afterFailure)).status).toBe(403);
      expect((await recover(vendor)).status).toBe(403);
      expect((await readOnboarding(vendor, vendor.aal2, { headers: afterFailure })).status).toBe(403);
      expect(await state(vendor)).toMatchObject({ membership: { mfaState: "RECOVERY_PENDING", credentialEpoch: 2 }, seller: { payoutHoldActive: true } });
      expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOKED" } })).toBe(0);

      advanceSeconds(2);
      expect((await resetCall(vendor, admin, key)).status).toBe(200);
      expect(await db().auditEvent.count({ where: { action: "VENDOR_MFA_REVOKED", entityId: (await state(vendor)).membership.id } })).toBe(1);
      // Signed in after the failure but before the retry succeeded: still not proof of the new factors.
      expect((await recover(vendor, afterFailure)).status).toBe(403);
      expect((await state(vendor)).membership.mfaState).toBe("RECOVERY_PENDING");
      advanceSeconds(2);
      const recovered = await recover(vendor, sessionAt("after-retry"));
      expect(recovered.status).toBe(200);
      const done = await state(vendor);
      expect(done.membership.mfaState).toBe("VERIFIED_REQUIRED");
      // The hold the owner had before the reset is the reset's to leave alone.
      expect(done.seller.payoutHoldActive).toBe(true);
      expect(await db().auditEvent.findFirstOrThrow({ where: { action: "VENDOR_MFA_RECOVERED", entityId: done.membership.id } }))
        .toMatchObject({ afterSummary: { mfaState: "VERIFIED_REQUIRED", payoutHoldCleared: false } });
      expect((await state(B.vendor)).membership).toMatchObject({ mfaState: "OPTIONAL", credentialEpoch: 1 });
    });
  });

  it("rejects Vendor B's use of Vendor A's step-up challenge and one-time code, leaving it valid for Vendor A", async () => {
    const a = await issueStepUp(A.vendor);
    const challengeBefore = await db().stepUpChallenge.findUniqueOrThrow({ where: { id: a.challengeId } });
    const b = await issueStepUp(B.vendor);
    const rival = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", {
      vendor: B.vendor.aal1, body: await submitBody(B.vendor, a.challengeId, a.otp),
    });
    expect(rival.status).toBe(401);
    expect(rival.body.code).toBe("UNAUTHORIZED");
    const ownCodeOnOtherChallenge = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", {
      vendor: B.vendor.aal1, body: await submitBody(B.vendor, a.challengeId, b.otp),
    });
    expect(ownCodeOnOtherChallenge.status).toBe(401);
    expect(await sellerOf(B.vendor.sellerId)).toMatchObject({ status: "DRAFT" });
    expect(await db().dispatchLocation.count({ where: { sellerId: B.vendor.sellerId } })).toBe(0);
    expect(await db().stepUpChallenge.findUniqueOrThrow({ where: { id: a.challengeId } })).toEqual(challengeBefore);
    expect((await db().stepUpChallenge.findUniqueOrThrow({ where: { id: b.challengeId } })).consumedAt).toBeNull();

    // Vendor A's code is untouched and still works for Vendor A; Vendor B's own code still works for B.
    const own = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", {
      vendor: A.vendor.aal1, body: await submitBody(A.vendor, a.challengeId, a.otp),
    });
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ status: "PENDING_APPROVAL" });
    expect(await sellerOf(B.vendor.sellerId)).toMatchObject({ status: "DRAFT" });
    const mine = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", {
      vendor: B.vendor.aal1, body: await submitBody(B.vendor, b.challengeId, b.otp),
    });
    expect(mine.status).toBe(200);
  });

  it("keeps the BeautyBOX first-party seller out of every staff vendor endpoint, treating it as a missing shop", async () => {
    const admin = await staff("ADMIN");
    const params = { sellerId: firstPartyId };
    const control = { sellerId: randomUUID() };
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions");
    const before = await sellerOf(firstPartyId);
    const auditBefore = await db().auditEvent.count();
    const attempts = (id: Record<string, string>) => ({
      detail: call(staffDetail.GET, "GET", `/staff/vendors/${id.sellerId}`, { staff: admin, params: id }),
      override: call(staffDetail.PATCH, "PATCH", `/staff/vendors/${id.sellerId}`, { staff: admin, params: id, body: { expectedVersion: before.version, reason: "x", commissionBpsOverride: 100, trustedAutoPublish: true } }),
      decision: call(staffDecision.POST, "POST", `/staff/vendors/${id.sellerId}/decision`, { staff: admin, params: id, body: { expectedVersion: before.version, decision: "SUSPEND", reason: "x" } }),
      reset: call(staffMfaReset.POST, "POST", `/staff/vendors/${id.sellerId}/mfa-reset`, { staff: admin, params: id, body: { reason: "x" } }),
      kyc: call(staffKyc.GET, "GET", `/staff/vendors/${id.sellerId}/kyc/${A.rdb}?meta=1`, { staff: admin, params: { ...id, docId: A.rdb } }),
    });
    const real = attempts(params);
    const missing = attempts(control);
    for (const name of Object.keys(real) as (keyof typeof real)[]) {
      const [target, absent] = [await real[name], await missing[name]];
      expect(target.status, name).toBe(404);
      expect(refusal(target), name).toEqual(refusal(absent));
    }
    const queue = await call(staffList.GET, "GET", "/staff/vendors", { staff: admin });
    expect((queue.body.items as { sellerId: string }[]).map((item) => item.sellerId)).not.toContain(firstPartyId);
    expect((queue.body.items as unknown[]).length).toBe(2);
    expect(revoke).not.toHaveBeenCalled();
    expect(await sellerOf(firstPartyId)).toEqual(before);
    expect(await db().auditEvent.count()).toBe(auditBefore);
  });
});
