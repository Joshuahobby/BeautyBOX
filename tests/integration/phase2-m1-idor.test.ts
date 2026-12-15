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
  dispatch: { label: `${name} studio`, addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1 },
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
    const finalized = storageBefore.find((row) => row.id === A.logoUploadId)!;
    expect(finalized.state).toBe("FINALIZED");
    const privateBytes = await mediaStorage().readPrivate(finalized.storageKey!);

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

    // A submit that names Vendor A's shop is a schema error before any code is checked.
    const { challengeId, otp } = await issueStepUp(B.vendor);
    const attempts = (await db().stepUpChallenge.findUniqueOrThrow({ where: { id: challengeId } })).attempts;
    const submit = await call(submitRoute.POST, "POST", `/vendor/onboarding/submit?sellerId=${A.vendor.sellerId}`, {
      vendor: B.vendor.aal1, headers: spoof.headers, body: { ...(await submitBody(B.vendor, challengeId, otp)), sellerId: A.vendor.sellerId },
    });
    expect(submit.status).toBe(422);
    expect((await db().stepUpChallenge.findUniqueOrThrow({ where: { id: challengeId } })).attempts).toBe(attempts);
    expect((await sellerOf(B.vendor.sellerId)).status).toBe("DRAFT");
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
    expect(turnstile.verify).not.toHaveBeenCalledWith(expect.objectContaining({ token: "x" }));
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

    // An administrator who is also given a vendor cookie value still has no vendor access, even at aal2.
    expect((await readOnboarding(A.vendor, asStaff)).status).toBe(403);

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
      expect(signup.body.message).toBe("This account cannot be registered as a vendor.");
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

  it("requires strong sign-in for a vendor with authenticator enrolment, and fresh proof after an administrator's reset", async () => {
    const vendor = B.vendor;
    const sellerId = vendor.sellerId;
    const admin = await staff("ADMIN");
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal1, body: {} })).status).toBe(403);
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {} })).body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    // Enrolled: a password-only session can no longer read or change the application.
    expect((await readOnboarding(vendor, vendor.aal1)).status).toBe(403);
    expect((await putDraft(vendor, { shopName: "Changed" })).status).toBe(403);
    expect((await readOnboarding(vendor, vendor.aal2)).status).toBe(200);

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
    const fresh = await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {} });
    expect(fresh.status).toBe(200);
    expect(fresh.body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    expect((await sellerOf(sellerId)).payoutHoldActive).toBe(false);
    // Recovery of Vendor B never touched Vendor A.
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId: A.vendor.sellerId } })).toMatchObject({ mfaState: "OPTIONAL", credentialEpoch: 1 });
    expect((await readOnboarding(A.vendor)).status).toBe(200);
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
