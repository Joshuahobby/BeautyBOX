import { HOURS_PRESETS } from "@/lib/weekly-hours";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { kycStorage, mediaStorage, setAdaptersForTests } from "@/adapters/registry";
import type { LocalMediaStorage } from "@/adapters/storage/local";
import { createProduct } from "@/modules/dev/fixtures";
import { productPhotoAccess } from "@/modules/media/publication";
import { now } from "@/modules/shared/clock";
import { KYC_INTENT_REPLAY_SECONDS } from "@/modules/vendors/kyc";
import { ABANDONED_PURGE_DELAY_SECONDS, retireAbandonedKyc } from "@/modules/vendors/kyc-purge";
import { decryptField } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { AGREEMENT_VERSION } from "@/server/http/vendor-schemas";
import { updateSettings, type SettingsInput } from "@/modules/settings/admin";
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
import * as staffDetail from "@/app/api/v1/staff/vendors/[sellerId]/route";
import * as staffDecision from "@/app/api/v1/staff/vendors/[sellerId]/decision/route";
import * as staffKyc from "@/app/api/v1/staff/vendors/[sellerId]/kyc/[docId]/route";
import * as staffMfaReset from "@/app/api/v1/staff/vendors/[sellerId]/mfa-reset/route";
import * as staffSettings from "@/app/api/v1/staff/settings/route";
import * as catalogProducts from "@/app/api/v1/catalog/products/route";
import { GET as getMedia } from "@/app/media/[...key]/route";
import { advanceSeconds, drainJobs, ownerQuery, resetDatabase, seedShop } from "./harness";

// Phase 2 M1 end-to-end workflows (Task 7). Real Next route handlers, the real test database and the
// real durable worker (runDueJobs). Only the external providers are deterministic fakes: the auth
// admin, Turnstile ("test-pass"), the simulated mailbox (devsim.email_messages) and the PDF flattener.

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type CallOptions = {
  vendor?: string; staff?: string; body?: unknown; raw?: Buffer; contentType?: string; params?: Record<string, string>;
  origin?: boolean; key?: string | null; headers?: Record<string, string>;
};
type Role = "ADMIN" | "OPERATIONS" | "FINANCE" | "SUPPORT";

const day = 86_400;
const origin = () => process.env.APP_ORIGIN!;
const tokenKey = () => `test-${randomUUID()}`;
const turnstile = { verify: vi.fn(async ({ token }: { token: string }) => token === "test-pass") };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Every JSON response, with each owner's own upload target replaced so it cannot hide a leaked storage field. */
const transcript: string[] = [];
const uploadTargets: string[] = [];
let authAdmin: FakeAuthAdminAdapter;
let email: FakeEmailAdapter;
let pdfPages: Buffer[] = [];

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
  const parsed = isJson && bytes.length ? JSON.parse(bytes.toString("utf8")) : null;
  if (parsed) {
    if (typeof parsed.uploadUrl === "string") uploadTargets.push(parsed.uploadUrl);
    transcript.push(JSON.stringify(parsed, (name, value) => (name === "uploadUrl" ? "[owner upload target]" : value)));
  }
  // The response shape differs per route; each test asserts the fields it needs.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, headers: response.headers, bytes, body: parsed as Record<string, any> };
}

const raster = (width = 400, height = 400, background = "teal") =>
  sharp({ create: { width, height, channels: 3, background } });
const png = (background = "teal") => raster(400, 400, background).png().toBuffer();
const pdf = Buffer.from("%PDF-1.7\nsynthetic multi-page registration certificate");

const staffCache = new Map<Role, string>();
async function staff(role: Role) {
  const cached = staffCache.get(role);
  if (cached) return cached;
  const authUserId = randomUUID();
  await db().staffMember.create({
    data: { authUserId, email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`, displayName: `Test ${role}`, role },
  });
  const header = `${authUserId}:aal2`;
  staffCache.set(role, header);
  return header;
}

const readSettings = async () => (await call(staffSettings.GET, "GET", "/staff/settings", { staff: await staff("ADMIN") })).body;

/**
 * Changes the vendor-related switches the way staff do: through the audited settings endpoint. The
 * endpoint refuses to show seller shops to shoppers until M3b, so that one change uses the settings
 * module behind it, which is audited the same way.
 */
async function setSwitches(patch: Record<string, unknown>) {
  const admin = await staff("ADMIN");
  const current = await readSettings();
  const { version, publicationBlocks: _blocks, ...editable } = current;
  if ({ ...editable, ...patch }.marketplaceEnabled) {
    const authUserId = admin.split(":")[0]!;
    const row = await db().staffMember.findFirstOrThrow({ where: { authUserId } });
    const identity = { staffId: row.id, authUserId, role: row.role, roleVersion: row.roleVersion, displayName: row.displayName, email: row.email };
    return updateSettings(identity, { expectedVersion: version, settings: { ...editable, ...patch } as unknown as SettingsInput, reason: "Test switches" }, `test-${randomUUID()}`, null);
  }
  const saved = await call(staffSettings.PUT, "PUT", "/staff/settings", {
    staff: admin, body: { expectedVersion: version, settings: { ...editable, ...patch }, reason: "Test switches" },
  });
  expect(saved.status).toBe(200);
  return saved.body;
}

type Vendor = { email: string; authUserId: string; sellerId: string; aal1: string; aal2: string };

async function signUp(over: Record<string, unknown> = {}): Promise<Vendor> {
  const address = `vendor-${randomUUID().slice(0, 8)}@example.test`;
  const response = await call(signupRoute.POST, "POST", "/vendor/signup", {
    body: { email: address, password: "correct horse 9 staple", displayName: "Amina Beauty", turnstileToken: "test-pass", ...over }, key: null,
  });
  expect(response.status).toBe(201);
  const membership = await db().sellerMembership.findFirstOrThrow({ where: { email: address } });
  return {
    email: address, authUserId: membership.authUserId, sellerId: membership.sellerId,
    aal1: `${membership.authUserId}:aal1`, aal2: `${membership.authUserId}:aal2`,
  };
}

const draftPatch = {
  shopName: "Amina Beauty", slug: "amina-beauty", bio: "Skincare made in Kigali.", neighborhood: "Remera",
  entityType: "REGISTERED_BUSINESS", contactPhone: "0788 123 456", businessTin: "123456789",
  dispatch: { label: "Amina studio", addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1, hours: HOURS_PRESETS.MON_SAT.hours },
  kycHolderName: "Amina Uwase",
  payout: { method: "MTN_MOMO_RWA", destination: "0788 123 457", accountHolderName: "Amina Uwase" },
};

const readOnboarding = (vendor: Vendor, as = vendor.aal1, headers?: Record<string, string>) =>
  call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: as, headers });

async function putDraft(vendor: Vendor, patch: Record<string, unknown>, step = 1) {
  const state = (await readOnboarding(vendor)).body;
  return call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", {
    vendor: vendor.aal1, body: { expectedVersion: state.version, onboardingStep: step, ...patch },
  });
}

async function uploadBranding(vendor: Vendor, bytes: Buffer, alt = "Amina logo") {
  const intent = await call(mediaIntents.POST, "POST", "/vendor/media/upload-intents", {
    vendor: vendor.aal1, body: { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: bytes.length },
  });
  expect(intent.status).toBe(200);
  const params = { uploadId: intent.body.uploadId as string };
  const sent = await call(mediaContent.PUT, "PUT", `/vendor/media/${params.uploadId}/content`, {
    vendor: vendor.aal1, params, raw: bytes, contentType: "image/png",
  });
  expect(sent.status).toBe(200);
  const done = await call(mediaFinalize.POST, "POST", `/vendor/media/${params.uploadId}/finalize`, { vendor: vendor.aal1, params, body: { alt } });
  expect(done.status).toBe(200);
  expect(done.body).toMatchObject({ uploadId: params.uploadId, state: "FINALIZED", rejectReason: null });
  return params.uploadId;
}

/** An upload the vendor started and sent but has not finished. */
async function startKycUpload(vendor: Vendor, docType: string, bytes: Buffer, mimeType = "image/png", key?: string) {
  const intent = await call(kycIntents.POST, "POST", "/vendor/kyc/upload-intents", {
    vendor: vendor.aal1, body: { docType, mimeType, sizeBytes: bytes.length }, key,
  });
  expect(intent.status).toBe(200);
  const params = { docId: intent.body.docId as string };
  const sent = await call(kycContent.PUT, "PUT", `/vendor/kyc/${params.docId}/content`, {
    vendor: vendor.aal1, params, raw: bytes, contentType: mimeType,
  });
  expect(sent.status).toBe(200);
  return params;
}

async function uploadKyc(vendor: Vendor, docType: string, bytes: Buffer, mimeType = "image/png") {
  const params = await startKycUpload(vendor, docType, bytes, mimeType);
  const start = now();
  const done = await call(kycFinalize.POST, "POST", `/vendor/kyc/${params.docId}/finalize`, { vendor: vendor.aal1, params, body: {} });
  const end = now();
  expect(done.status).toBe(200);
  return { ...(done.body as { docId: string; docType: string; status: string; artifactPages: number }), window: { start, end } };
}

/** The code the vendor actually receives: read from the simulated mailbox after the worker has sent it. */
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

/** The code is e-mailed by the worker; this returns the body of a submission that is ready to send. */
async function prepareSubmit(vendor: Vendor) {
  advanceSeconds(61);
  const issued = await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: vendor.aal1, body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
  expect(issued.status).toBe(200);
  expect(Object.keys(issued.body).sort()).toEqual(["challengeId", "expiresAt"]);
  await drainJobs();
  const otp = await mailboxCode(vendor.email);
  const state = (await readOnboarding(vendor)).body;
  return {
    expectedVersion: state.version, challengeId: issued.body.challengeId, otp, turnstileToken: "test-pass",
    agreementVersion: AGREEMENT_VERSION, agreementAccepted: true,
  };
}

async function submitApplication(vendor: Vendor) {
  return call(submitRoute.POST, "POST", "/vendor/onboarding/submit", { vendor: vendor.aal1, body: await prepareSubmit(vendor) });
}

/** Logo, business details and both business documents, ready to submit. */
async function completeDraft(vendor: Vendor, slug = `amina-${randomUUID().slice(0, 6)}`) {
  const logoUploadId = await uploadBranding(vendor, await png());
  expect((await putDraft(vendor, { ...draftPatch, slug, logoUploadId }, 4)).status).toBe(200);
  pdfPages = [await raster(300, 400, "teal").png().toBuffer(), await raster(320, 320, "navy").png().toBuffer()];
  const rdb = await uploadKyc(vendor, "RDB_CERTIFICATE", pdf, "application/pdf");
  const tin = await uploadKyc(vendor, "TIN_CERTIFICATE", await png("white"));
  return { rdb, tin };
}

/** Sign up, fill in the shop, upload the logo and both business documents, and submit over HTTP. */
async function onboardPending(over: { slug?: string; vendor?: Vendor } = {}) {
  const vendor = over.vendor ?? await signUp();
  const { rdb, tin } = await completeDraft(vendor, over.slug);
  const submitted = await submitApplication(vendor);
  expect(submitted.status).toBe(200);
  expect(submitted.body).toMatchObject({ status: "PENDING_APPROVAL" });
  return { vendor, rdb, tin };
}

/** An approval names the documents on the reviewer's screen with the digest of what was shown. */
async function decide(sellerId: string, body: Record<string, unknown>, as?: string) {
  const shown = body.decision !== "APPROVE" ? [] : await db().sellerKycDocument.findMany({
    where: { sellerId, status: { in: ["REVIEW_READY", "APPROVED"] }, artifactDigestSha256: { not: null } }, orderBy: { createdAt: "asc" },
  });
  const documents = body.decision === "APPROVE" ? { documents: shown.map((doc) => ({ docId: doc.id, sha256: doc.artifactDigestSha256! })) } : {};
  return call(staffDecision.POST, "POST", `/staff/vendors/${sellerId}/decision`, { staff: as, params: { sellerId }, body: { ...documents, ...body } });
}
const seller = (id: string) => db().seller.findUniqueOrThrow({ where: { id } });
const jobsOf = (type: string) => db().outboxJob.findMany({ where: { type: type as never } });
const mailbox = (address: string) =>
  ownerQuery("SELECT subject, outcome FROM devsim.email_messages WHERE recipient = $1 ORDER BY created_at", [address]).then((r) => r.rows as { subject: string; outcome: string }[]);

async function approve(sellerId: string) {
  const { version } = await seller(sellerId);
  const approved = await decide(sellerId, { expectedVersion: version, decision: "APPROVE", reason: "Documents match." }, await staff("OPERATIONS"));
  expect(approved.status).toBe(200);
  return approved;
}

beforeEach(async () => {
  await resetDatabase();
  staffCache.clear();
  await seedShop();
  turnstile.verify.mockClear();
  transcript.length = 0;
  uploadTargets.length = 0;
  authAdmin = new FakeAuthAdminAdapter();
  email = new FakeEmailAdapter();
  setAdaptersForTests({
    authAdmin, turnstile, email, pdfFlattener: { flattenPdf: async () => pdfPages },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  setAdaptersForTests({});
});

describe("signup gating and encrypted onboarding draft", () => {
  it("keeps vendor sign-up closed until staff open it, then rejects an invalid Turnstile token before any account exists", async () => {
    const create = vi.spyOn(authAdmin, "createVendorUser");
    const body = { email: "closed@example.test", password: "correct horse 9 staple", displayName: "Amina", turnstileToken: "test-pass" };
    expect(await readSettings()).toMatchObject({ vendorSignupEnabled: false, marketplaceEnabled: false });
    const closed = await call(signupRoute.POST, "POST", "/vendor/signup", { body, key: null });
    expect(closed.status).toBe(403);
    expect(closed.body.code).toBe("FORBIDDEN");
    expect(create).not.toHaveBeenCalled();
    expect(turnstile.verify).not.toHaveBeenCalled();
    expect(await db().sellerMembership.count()).toBe(0);

    expect(await setSwitches({ vendorSignupEnabled: true })).toMatchObject({ vendorSignupEnabled: true });
    expect(await db().auditEvent.count({ where: { action: "SETTINGS_UPDATED" } })).toBe(1);

    const bad = await call(signupRoute.POST, "POST", "/vendor/signup", { body: { ...body, turnstileToken: "invalid" }, key: null });
    expect(bad.status).toBe(403);
    expect(turnstile.verify).toHaveBeenCalledWith({ token: "invalid", expectedAction: "vendor_signup", remoteIp: expect.any(String) });
    expect(create).not.toHaveBeenCalled();
    expect(await db().sellerMembership.count()).toBe(0);
    expect(await db().seller.count({ where: { type: "THIRD_PARTY" } })).toBe(0);

    const created = await call(signupRoute.POST, "POST", "/vendor/signup", { body, key: null });
    expect(created.status).toBe(201);
    expect(created.body).toEqual({ status: "DRAFT", emailConfirmationRequired: false });
    expect(create).toHaveBeenCalledTimes(1);
    const membership = await db().sellerMembership.findFirstOrThrow({ where: { email: body.email }, include: { seller: true } });
    expect(membership.seller).toMatchObject({ type: "THIRD_PARTY", status: "DRAFT", isPaused: false, trustedAutoPublish: false, commissionBpsOverride: null });
    expect(membership).toMatchObject({ role: "OWNER", mfaState: "OPTIONAL" });
  });

  it("stores phone, TIN and payout number encrypted and returns only masked views", async () => {
    await setSwitches({ vendorSignupEnabled: true });
    const vendor = await signUp();
    const saved = await putDraft(vendor, draftPatch, 3);
    expect(saved.status).toBe(200);
    const row = await seller(vendor.sellerId);
    const raw = { contactPhoneEncrypted: "+250788123456", businessTinEncrypted: "123456789", payoutDestinationEncrypted: "+250788123457" } as const;
    for (const [column, plain] of Object.entries(raw)) {
      const sealed = row[column as keyof typeof raw]!;
      expect(sealed).not.toBe(plain);
      expect(sealed).toMatch(/^v1\./);
      expect(decryptField(sealed)).toBe(plain);
    }
    const masked = {
      contactPhoneMasked: "+250 7•• ••• 456", businessTinMasked: "•••••6789",
      payout: { method: "MTN_MOMO_RWA", destinationMasked: "+250 7•• ••• 457", accountHolderName: "Amina Uwase" },
    };
    expect(saved.body).toMatchObject(masked);
    const read = await readOnboarding(vendor);
    expect(read.body).toMatchObject({ ...masked, status: "DRAFT", onboardingStep: 3 });
    for (const text of [JSON.stringify(saved.body), JSON.stringify(read.body)]) {
      for (const secret of ["0788", "788123456", "788123457", "123456789", row.contactPhoneEncrypted!, row.businessTinEncrypted!, row.payoutDestinationEncrypted!]) {
        expect(text).not.toContain(secret);
      }
    }
    const trail = JSON.stringify(await db().auditEvent.findMany()) + JSON.stringify(await db().idempotencyRecord.findMany());
    for (const secret of ["788123456", "788123457", "123456789", "Amina Uwase"]) expect(trail).not.toContain(secret);
  });
});

describe("vendor lifecycle over HTTP", () => {
  it("runs DRAFT -> PENDING_APPROVAL -> REJECTED -> resubmit -> APPROVED with durable e-mail and document retention", async () => {
    await setSwitches({ vendorSignupEnabled: true });
    const vendor = await signUp();

    // Shop logo, then both business documents (one a multi-page PDF) and the draft itself.
    const bytes = await png();
    const logoUploadId = await uploadBranding(vendor, bytes);
    const upload = await db().mediaUpload.findUniqueOrThrow({ where: { id: logoUploadId } });
    expect(upload).toMatchObject({ purpose: "SHOP_BRANDING", state: "FINALIZED", sellerId: vendor.sellerId, createdByAuthUserId: vendor.authUserId });
    expect(upload.storageKey).toBe(`branding/${logoUploadId}.webp`);
    expect(await (mediaStorage() as LocalMediaStorage).isPublic(upload.storageKey!)).toBe(false);
    expect((await putDraft(vendor, { ...draftPatch, logoUploadId }, 4)).status).toBe(200);
    expect((await seller(vendor.sellerId)).logoStorageKey).toBe(upload.storageKey);

    pdfPages = [await raster(300, 400, "teal").png().toBuffer(), await raster(320, 320, "navy").png().toBuffer()];
    const rdb = await uploadKyc(vendor, "RDB_CERTIFICATE", pdf, "application/pdf");
    expect(rdb).toMatchObject({ docType: "RDB_CERTIFICATE", status: "REVIEW_READY", artifactPages: 2 });
    const tin = await uploadKyc(vendor, "TIN_CERTIFICATE", await png("white"));
    expect(tin).toMatchObject({ docType: "TIN_CERTIFICATE", status: "REVIEW_READY", artifactPages: 1 });
    expect((await readOnboarding(vendor)).body.documents).toEqual(expect.arrayContaining([
      { docId: rdb.docId, docType: "RDB_CERTIFICATE", status: "REVIEW_READY", artifactPages: 2, rejectionReason: null },
      { docId: tin.docId, docType: "TIN_CERTIFICATE", status: "REVIEW_READY", artifactPages: 1, rejectionReason: null },
    ]));

    // The step-up code arrives by e-mail only once the worker has sent it, and is never in an API response.
    advanceSeconds(61);
    const issued = await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: vendor.aal1, body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
    expect(Object.keys(issued.body).sort()).toEqual(["challengeId", "expiresAt"]);
    expect(issued.body.challengeId).toMatch(UUID_PATTERN);
    expect(new Date(issued.body.expiresAt).toISOString()).toBe(issued.body.expiresAt);
    const otpNote = await db().vendorNotification.findFirstOrThrow({ where: { eventType: "VENDOR_STEP_UP_OTP", sellerId: vendor.sellerId } });
    expect(otpNote.state).toBe("QUEUED");
    expect((await mailbox(vendor.email))).toHaveLength(0);
    await drainJobs();
    expect((await db().vendorNotification.findUniqueOrThrow({ where: { id: otpNote.id } })).state).toBe("SENT");
    const otp = await mailboxCode(vendor.email);
    const first = (await readOnboarding(vendor)).body;
    const submitted = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", {
      vendor: vendor.aal1,
      body: {
        expectedVersion: first.version, challengeId: issued.body.challengeId, otp, turnstileToken: "test-pass",
        agreementVersion: AGREEMENT_VERSION, agreementAccepted: true,
      },
    });
    expect(submitted.status).toBe(200);
    expect(submitted.body).toMatchObject({ status: "PENDING_APPROVAL", resubmitCount: 0 });
    expect(await seller(vendor.sellerId)).toMatchObject({ status: "PENDING_APPROVAL", isPaused: false, trustedAutoPublish: false, commissionBpsOverride: null });
    const received = await db().vendorNotification.findFirstOrThrow({ where: { eventType: "VENDOR_ONBOARDING_SUBMITTED", sellerId: vendor.sellerId } });
    expect(received).toMatchObject({ state: "QUEUED", recipientEmail: vendor.email });
    expect(await db().outboxJob.count({ where: { type: "VENDOR_NOTIFICATION_SEND", entityId: received.id } })).toBe(1);
    await drainJobs();
    expect((await db().vendorNotification.findUniqueOrThrow({ where: { id: received.id } })).state).toBe("SENT");
    expect(await mailbox(vendor.email)).toEqual([
      { subject: "BeautyBOX - Your verification code", outcome: "ACCEPTED" },
      { subject: "BeautyBOX - Application received", outcome: "ACCEPTED" },
    ]);

    // Operations rejects once: documents are marked, feedback is kept and the 30-day purge is scheduled.
    const ops = await staff("OPERATIONS");
    const beforeReject = now();
    const rejection = await decide(vendor.sellerId, { expectedVersion: (await seller(vendor.sellerId)).version, decision: "REJECT", reason: "The TIN certificate is unreadable." }, ops);
    const afterReject = now();
    expect(rejection.status).toBe(200);
    expect(rejection.body).toMatchObject({ status: "REJECTED", reviewNote: "The TIN certificate is unreadable." });
    const rejectedDocs = await db().sellerKycDocument.findMany({ where: { sellerId: vendor.sellerId } });
    expect(rejectedDocs.map((doc) => doc.status)).toEqual(["REJECTED", "REJECTED"]);
    // Every page the rejected evidence was stored as (the PDF has two), so deletion is proven object by object.
    const pageKeys = (docs: { reviewedStorageKey: string | null; artifactPages: number | null }[]) =>
      docs.flatMap((doc) => Array.from({ length: doc.artifactPages! }, (_, index) => `${doc.reviewedStorageKey}/p${index + 1}.png`));
    const rejectedPages = pageKeys(rejectedDocs);
    expect(rejectedPages.map((key) => key.split("/").pop()).sort()).toEqual(["p1.png", "p1.png", "p2.png"]);
    const dueWithin = (job: { dueAt: Date }, from: Date, to: Date) => {
      expect(job.dueAt.getTime()).toBeGreaterThanOrEqual(from.getTime() + 30 * day * 1000);
      expect(job.dueAt.getTime()).toBeLessThanOrEqual(to.getTime() + 30 * day * 1000);
    };
    const purgeJobs = await jobsOf("KYC_PURGE");
    expect(purgeJobs.map((job) => job.entityId).sort()).toEqual([rdb.docId, tin.docId].sort());
    for (const job of purgeJobs) {
      expect(job.state).toBe("READY");
      dueWithin(job, beforeReject, afterReject);
    }
    for (const key of rejectedPages) expect(await kycStorage().readReviewed(key), key).not.toBeNull();
    const afterRejectView = await readOnboarding(vendor);
    expect(afterRejectView.body).toMatchObject({ status: "REJECTED", reviewNote: "The TIN certificate is unreadable.", resubmitCount: 0 });
    await drainJobs();
    expect((await mailbox(vendor.email)).map((m) => m.subject)).toContain("BeautyBOX - Shop application update");

    // The vendor takes an hour to revise, replaces both documents (the first RDB re-upload is itself
    // replaced), then resubmits. The superseded file's own 30 days start when it was replaced, not when
    // the application was rejected.
    advanceSeconds(3600);
    pdfPages = [await raster(300, 400, "gray").png().toBuffer()];
    const staleRdb = await uploadKyc(vendor, "RDB_CERTIFICATE", pdf, "application/pdf");
    pdfPages = [await raster(300, 400, "teal").png().toBuffer(), await raster(320, 320, "navy").png().toBuffer()];
    const newRdb = await uploadKyc(vendor, "RDB_CERTIFICATE", pdf, "application/pdf");
    const newTin = await uploadKyc(vendor, "TIN_CERTIFICATE", await png("silver"));
    const supersededRow = await db().sellerKycDocument.findUniqueOrThrow({ where: { id: staleRdb.docId } });
    expect(supersededRow).toMatchObject({ status: "SUPERSEDED", artifactPages: 1 });
    const supersededPages = pageKeys([supersededRow]);
    expect(supersededPages).toHaveLength(1);
    const resubmitted = await submitApplication(vendor);
    expect(resubmitted.status).toBe(200);
    expect(resubmitted.body).toMatchObject({ status: "PENDING_APPROVAL", resubmitCount: 1 });
    expect((await seller(vendor.sellerId)).resubmitCount).toBe(1);
    expect(await db().dispatchLocation.count({ where: { sellerId: vendor.sellerId } })).toBe(1);
    expect(await db().vendorNotification.count({ where: { sellerId: vendor.sellerId, eventType: "VENDOR_ONBOARDING_SUBMITTED" } })).toBe(2);

    // Operations approves the resubmission.
    const approval = await decide(vendor.sellerId, { expectedVersion: (await seller(vendor.sellerId)).version, decision: "APPROVE", reason: "Replacement documents match." }, ops);
    expect(approval.status).toBe(200);
    expect(approval.body).toMatchObject({ status: "APPROVED", isPaused: false });
    expect((await db().sellerKycDocument.findMany({ where: { id: { in: [newRdb.docId, newTin.docId] } } })).map((doc) => doc.status)).toEqual(["APPROVED", "APPROVED"]);
    expect((await db().dispatchLocation.findFirstOrThrow({ where: { sellerId: vendor.sellerId } })).approvalState).toBe("APPROVED");
    await drainJobs();
    expect((await mailbox(vendor.email)).map((m) => m.subject)).toContain("BeautyBOX - Shop approved");
    expect(await db().vendorNotification.count({ where: { sellerId: vendor.sellerId, state: { not: "SENT" } } })).toBe(0);

    // Nothing private reached an audit row, an idempotency record, or any JSON the vendor or staff received.
    const everyDoc = await db().sellerKycDocument.findMany({ select: { id: true, sellerId: true } });
    const uploads = await db().mediaUpload.findMany({ select: { storageKey: true, stagingKey: true } });
    const privateKeys = [
      ...uploads.flatMap((row) => [row.storageKey, row.stagingKey]),
      ...everyDoc.flatMap((doc) => [`quarantine/${doc.sellerId}/${doc.id}`, `reviewed/${doc.sellerId}/${doc.id}`]),
      ...rejectedPages, ...supersededPages,
      (await seller(vendor.sellerId)).logoStorageKey,
    ].filter((key): key is string => Boolean(key));
    expect(privateKeys.length).toBeGreaterThan(8);
    const sealed = await seller(vendor.sellerId);
    const secrets = [
      "0788 123 456", "788123456", "788123457", "123456789",
      sealed.contactPhoneEncrypted!, sealed.businessTinEncrypted!, sealed.payoutDestinationEncrypted!,
    ];
    const areas = ["branding/", "quarantine/", "reviewed/", "staging/"];
    const sealedPattern = /\bv1\.[A-Za-z0-9_-]{16,}/;
    const stored = JSON.stringify(await db().auditEvent.findMany()) + "\n" + JSON.stringify(await db().idempotencyRecord.findMany());
    for (const secret of [...secrets, "Amina Uwase", ...privateKeys, ...areas]) expect(stored, "audit and idempotency rows").not.toContain(secret);
    expect(stored).not.toMatch(sealedPattern);
    const responses = transcript.join("\n");
    for (const secret of [...secrets, ...privateKeys, ...areas]) expect(responses, "JSON responses").not.toContain(secret);
    expect(responses).not.toMatch(sealedPattern);
    // The intended owner's upload targets are routes on this app, never storage paths.
    expect(uploadTargets.length).toBeGreaterThanOrEqual(6);
    for (const target of uploadTargets) expect(target, target).toMatch(new RegExp(`^${origin()}/api/v1/vendor/(media|kyc)/[0-9a-f-]{36}/content$`));
    // The logo's finalization is audited with its size only.
    const finalized = await db().auditEvent.findMany({ where: { action: "MEDIA_FINALIZED", entityId: logoUploadId } });
    expect(finalized).toHaveLength(1);
    expect(finalized[0]).toMatchObject({ actorType: "VENDOR", afterSummary: { width: upload.width, height: upload.height } });
    expect(Object.keys(finalized[0]!.afterSummary as object).sort()).toEqual(["height", "width"]);

    // Retention. Each deadline is its own event plus 30 days. Before it every page still exists; one
    // second after it every page of that document is gone from storage.
    const advanceTo = (at: Date) => {
      const seconds = Math.ceil((at.getTime() - now().getTime()) / 1000);
      expect(seconds).toBeGreaterThan(0);
      advanceSeconds(seconds);
    };
    const plus30 = (at: Date, offsetSeconds: number) => new Date(at.getTime() + 30 * day * 1000 + offsetSeconds * 1000);
    const supersedeStart = newRdb.window.start;
    const jobsByDoc = new Map((await jobsOf("KYC_PURGE")).map((job) => [job.entityId, job]));
    expect([...jobsByDoc.keys()].sort()).toEqual([...rejectedDocs.map((doc) => doc.id), staleRdb.docId].sort());
    dueWithin(jobsByDoc.get(staleRdb.docId)!, supersedeStart, newRdb.window.end);
    for (const doc of rejectedDocs) dueWithin(jobsByDoc.get(doc.id)!, beforeReject, afterReject);
    // The superseded document's clock started an hour after the rejected ones.
    expect(jobsByDoc.get(staleRdb.docId)!.dueAt.getTime()).toBeGreaterThan(jobsByDoc.get(rdb.docId)!.dueAt.getTime() + 3000 * 1000);
    const purged = () => db().sellerKycDocument.count({ where: { status: "PURGED" } });

    advanceTo(plus30(beforeReject, -1));
    await drainJobs();
    expect(await purged()).toBe(0);
    for (const key of [...rejectedPages, ...supersededPages]) expect(await kycStorage().readReviewed(key), `before: ${key}`).not.toBeNull();

    advanceTo(plus30(afterReject, 1));
    await drainJobs();
    expect(await purged()).toBe(2);
    for (const key of rejectedPages) expect(await kycStorage().readReviewed(key), `purged: ${key}`).toBeNull();
    for (const key of supersededPages) expect(await kycStorage().readReviewed(key), `not yet: ${key}`).not.toBeNull();
    expect((await db().sellerKycDocument.findUniqueOrThrow({ where: { id: staleRdb.docId } })).status).toBe("SUPERSEDED");

    advanceTo(plus30(supersedeStart, -1));
    await drainJobs();
    for (const key of supersededPages) expect(await kycStorage().readReviewed(key), `before: ${key}`).not.toBeNull();
    expect(await purged()).toBe(2);

    advanceTo(plus30(newRdb.window.end, 1));
    await drainJobs();
    expect(await purged()).toBe(3);
    for (const key of [...rejectedPages, ...supersededPages]) expect(await kycStorage().readReviewed(key), `gone: ${key}`).toBeNull();
    const finalDocs = new Map((await db().sellerKycDocument.findMany({ where: { sellerId: vendor.sellerId } })).map((doc) => [doc.id, doc]));
    for (const id of [...rejectedDocs.map((doc) => doc.id), staleRdb.docId]) {
      expect(finalDocs.get(id), id).toMatchObject({ status: "PURGED", reviewedStorageKey: null, quarantineStorageKey: null });
      expect(finalDocs.get(id)!.artifactDigestSha256).not.toBeNull();
    }
    expect(finalDocs.get(rdb.docId)!.status).toBe("PURGED");
    for (const approved of [newRdb, newTin]) {
      const doc = finalDocs.get(approved.docId)!;
      expect(doc.status).toBe("APPROVED");
      expect(await kycStorage().readReviewed(`${doc.reviewedStorageKey}/p1.png`)).not.toBeNull();
      const read = await call(staffKyc.GET, "GET", `/staff/vendors/${vendor.sellerId}/kyc/${doc.id}?page=1`, {
        staff: ops, params: { sellerId: vendor.sellerId, docId: doc.id },
      });
      expect(read.status).toBe(200);
      expect(read.headers.get("content-type")).toBe("image/png");
    }
    expect((await call(staffKyc.GET, "GET", `/staff/vendors/${vendor.sellerId}/kyc/${staleRdb.docId}?meta=1`, {
      staff: ops, params: { sellerId: vendor.sellerId, docId: staleRdb.docId },
    })).status).toBe(404);
  });
});

describe("staff roles over HTTP", () => {
  it("denies Finance, Support and Operations the actions reserved for administrators, and lets ADMIN recover a vendor's MFA", async () => {
    await setSwitches({ vendorSignupEnabled: true });
    const { vendor, rdb } = await onboardPending();
    const sellerId = vendor.sellerId;
    const params = { sellerId };
    const revoke = vi.spyOn(authAdmin, "revokeUserMfaAndSessions");
    const reason = "Checked the file.";
    const patch = (as: string, body: Record<string, unknown>) =>
      call(staffDetail.PATCH, "PATCH", `/staff/vendors/${sellerId}`, { staff: as, params, body });
    const reset = (as: string) =>
      call(staffMfaReset.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { staff: as, params, body: { reason: "Lost authenticator." } });
    const before = await seller(sellerId);
    const auditBefore = new Set((await db().auditEvent.findMany({ select: { id: true } })).map((event) => event.id));

    for (const role of ["FINANCE", "SUPPORT"] as const) {
      const as = await staff(role);
      const detail = await call(staffDetail.GET, "GET", `/staff/vendors/${sellerId}`, { staff: as, params });
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({ canViewKyc: false, kycDocuments: [], contactPhoneMasked: "+250 7•• ••• 456" });
      expect(JSON.stringify(detail.body)).not.toContain(rdb.docId);
      for (const query of ["?meta=1", "?page=1"]) {
        const read = await call(staffKyc.GET, "GET", `/staff/vendors/${sellerId}/kyc/${rdb.docId}${query}`, { staff: as, params: { sellerId, docId: rdb.docId } });
        expect(read.status, `${role} ${query}`).toBe(403);
        expect(read.bytes.length).toBeLessThan(2000);
      }
      expect((await decide(sellerId, { expectedVersion: before.version, decision: "APPROVE", reason }, as)).status, role).toBe(403);
    }
    for (const role of ["OPERATIONS", "FINANCE", "SUPPORT"] as const) {
      const as = await staff(role);
      expect((await patch(as, { expectedVersion: before.version, reason, commissionBpsOverride: 1200, trustedAutoPublish: true })).status, `${role} override`).toBe(403);
      expect((await reset(as)).status, `${role} mfa-reset`).toBe(403);
    }
    expect(revoke).not.toHaveBeenCalled();
    expect(await seller(sellerId)).toEqual(before);
    // Each of the 12 refused attempts (4 document reads, 2 decisions, 6 override/reset calls) is
    // audited as a denied capability, and nothing else was written.
    expect((await db().auditEvent.findMany()).filter((event) => !auditBefore.has(event.id)).map((event) => event.action))
      .toEqual(Array(12).fill("CAPABILITY_DENIED"));

    // Operations can read the documents and decide; administrators alone set commercial terms.
    const ops = await staff("OPERATIONS");
    const opsDetail = await call(staffDetail.GET, "GET", `/staff/vendors/${sellerId}`, { staff: ops, params });
    expect(opsDetail.body).toMatchObject({ canViewKyc: true });
    expect(opsDetail.body.kycDocuments).toHaveLength(2);
    await approve(sellerId);

    const admin = await staff("ADMIN");
    const approved = await seller(sellerId);
    const overridden = await patch(admin, { expectedVersion: approved.version, reason: "Founding partner terms.", commissionBpsOverride: 1200, trustedAutoPublish: true });
    expect(overridden.status).toBe(200);
    expect(overridden.body).toMatchObject({ commissionBpsOverride: 1200, trustedAutoPublish: true, status: "APPROVED" });
    expect(await seller(sellerId)).toMatchObject({ commissionBpsOverride: 1200, trustedAutoPublish: true });
    expect(await db().auditEvent.count({ where: { action: "VENDOR_COMMERCIAL_UPDATED", entityId: sellerId } })).toBe(1);

    // The vendor enrols an authenticator, an administrator resets it, and recovery needs fresh proof.
    // Two sessions with fixed sign-in times: one from before the reset and one from after it.
    const signedIn = (session: string, at: Date) => ({ "x-test-vendor-session": session, "x-test-vendor-auth-at": String(at.getTime()) });
    advanceSeconds(1);
    const oldSession = signedIn("old-sess", now());
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers: oldSession })).body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    expect((await readOnboarding(vendor, vendor.aal1)).status).toBe(403);
    expect((await readOnboarding(vendor, vendor.aal2, oldSession)).status).toBe(200);
    advanceSeconds(5);
    const beforeReset = now();
    advanceSeconds(5);
    const done = await reset(admin);
    expect(done.status).toBe(200);
    expect(done.body).toEqual({ sellerId, mfaState: "RECOVERY_PENDING" });
    expect(revoke).toHaveBeenCalledWith(vendor.authUserId);
    expect(await seller(sellerId)).toMatchObject({ payoutHoldActive: true });
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).toMatchObject({ mfaState: "RECOVERY_PENDING", credentialEpoch: 2 });

    const stale = { "x-test-vendor-auth-at": String(beforeReset.getTime()) };
    expect((await readOnboarding(vendor, vendor.aal1)).status).toBe(403);
    expect((await readOnboarding(vendor, vendor.aal2)).status).toBe(403);
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal1, body: {} })).status).toBe(403);
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers: stale })).status).toBe(403);
    expect((await call(vendorMfaRoute.GET, "GET", "/vendor/mfa", { vendor: vendor.aal2, headers: stale })).status).toBe(403);
    expect((await seller(sellerId)).payoutHoldActive).toBe(true);

    advanceSeconds(2);
    const newSession = signedIn("new-sess", now());
    const recovered = await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers: newSession });
    expect(recovered.status).toBe(200);
    expect(recovered.body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).toMatchObject({ mfaState: "VERIFIED_REQUIRED" });
    expect((await seller(sellerId)).payoutHoldActive).toBe(false);
    expect((await readOnboarding(vendor, vendor.aal1)).status).toBe(403);

    // Recovery finished: the session from before the reset must stay locked out, and the new one works.
    const version = (await seller(sellerId)).version;
    const write = (headers: Record<string, string>) =>
      call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", { vendor: vendor.aal2, headers, body: { expectedVersion: version, onboardingStep: 4, shopName: "Renamed" } });
    expect((await readOnboarding(vendor, vendor.aal2, oldSession)).status).toBe(403);
    expect((await write(oldSession)).status).toBe(403);
    expect((await call(vendorMfaRoute.GET, "GET", "/vendor/mfa", { vendor: vendor.aal2, headers: oldSession })).status).toBe(403);
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers: oldSession })).status).toBe(403);
    expect((await readOnboarding(vendor, vendor.aal2, newSession)).status).toBe(200);
    expect((await call(vendorMfaRoute.GET, "GET", "/vendor/mfa", { vendor: vendor.aal2, headers: newSession })).body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {}, headers: newSession })).status).toBe(200);
    // An approved shop's application is closed to edits, so the new session passes sign-in and stops at the shop's state.
    const refused = await write(newSession);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("ACTION_NOT_ALLOWED");
    await drainJobs();
    expect((await mailbox(vendor.email)).map((m) => m.subject)).toContain("BeautyBOX - Two-step verification reset");
  });
});

describe("marketplace visibility handoff to M0", () => {
  it("keeps a third-party product and its photo hidden until marketplace, approval and resume all hold, with durable public-copy syncs", async () => {
    await setSwitches({ vendorSignupEnabled: true });
    const { vendor } = await onboardPending();
    const sellerId = vendor.sellerId;
    await approve(sellerId);
    // Both shops are visible to shoppers (DR-183), so the marketplace switch, approval and pause decide below.
    await db().seller.update({ where: { id: sellerId }, data: { visibleToShoppers: true } });
    const ops = await staff("OPERATIONS");
    const admin = await staff("ADMIN");
    const storage = mediaStorage() as LocalMediaStorage;

    const photoFor = async (productId: string, state: "APPROVED" | "PENDING" = "APPROVED") => {
      const key = `products/${randomUUID()}.webp`;
      await storage.putPrivate(key, await raster(800, 800, "teal").webp().toBuffer());
      await db().productMedia.create({ data: { productId, storageKey: key, alt: "Photo", width: 800, height: 800, reviewState: state } });
      return key;
    };
    const publishedProduct = async (owner: string, locationId: string, slug: string, publishState: "PUBLISHED" | "ARCHIVED" = "PUBLISHED") => {
      const { product } = await createProduct({
        sellerId: owner, locationId, dataOrigin: "VERIFIED", brand: "Amina", description: "Reviewed cream", categorySlug: "skincare",
        slug, title: slug, moderationState: "APPROVED",
        variants: [{ sku: slug.toUpperCase(), priceRwf: 10_000, lots: [{ quantity: 5, isVendorManaged: true }] }],
      });
      if (publishState === "ARCHIVED") await db().product.update({ where: { id: product.id }, data: { publishState } });
      return product;
    };

    const location = await db().dispatchLocation.findFirstOrThrow({ where: { sellerId } });
    const storageKey = await photoFor((await publishedProduct(sellerId, location.id, "amina-cream")).id);
    // Controls the sync must leave alone: an archived third-party product, the BeautyBOX shelf, and a shop
    // that is still awaiting approval (its photo is re-checked by the marketplace switch but stays private).
    const archivedKey = await photoFor((await publishedProduct(sellerId, location.id, "amina-archived", "ARCHIVED")).id);
    const firstParty = await db().seller.findFirstOrThrow({ where: { type: "FIRST_PARTY" } });
    const firstPartyProduct = await db().product.findFirstOrThrow({ where: { slug: "test-cleanser" } });
    const shelfKey = await photoFor(firstPartyProduct.id);
    await storage.publish(shelfKey);
    expect(firstParty.id).toBe(firstPartyProduct.sellerId);
    const rival = (await onboardPending()).vendor;
    await db().seller.update({ where: { id: rival.sellerId }, data: { visibleToShoppers: true } });
    expect(await seller(rival.sellerId)).toMatchObject({ status: "PENDING_APPROVAL" });
    const rivalKey = await photoFor((await publishedProduct(rival.sellerId, (await db().dispatchLocation.findFirstOrThrow({ where: { sellerId: rival.sellerId } })).id, "rival-cream")).id);

    const seen = new Set((await jobsOf("MEDIA_PUBLIC_SYNC_BATCH")).map((job) => job.id));
    /** The batch syncs queued since the last call (one per change, M2c), with nothing hidden by a filter. */
    const newlyQueued = async () => {
      expect(await jobsOf("MEDIA_PUBLIC_SYNC"), "never one job per photo").toHaveLength(0);
      const jobs = (await jobsOf("MEDIA_PUBLIC_SYNC_BATCH")).filter((job) => !seen.has(job.id));
      for (const job of jobs) seen.add(job.id);
      return jobs.map((job) => (job.payload as { scope: unknown }).scope);
    };
    const slugs = async () => {
      const list = await call(catalogProducts.GET, "GET", "/catalog/products");
      expect(list.status).toBe(200);
      return (list.body.items as { slug: string }[]).map((item) => item.slug);
    };
    const photo = (key: string, as?: string) =>
      getMedia(new NextRequest(`${origin()}/media/${key}`, { headers: as ? { "x-test-staff": as } : {} }), { params: Promise.resolve({ key: key.split("/") }) });
    /** The live handlers, which decide from the database and never from the public copy. */
    const handlers = async (expected: boolean, label: string) => {
      expect((await slugs()).includes("amina-cream"), `${label}: catalog`).toBe(expected);
      expect((await photo(storageKey)).status, `${label}: photo`).toBe(expected ? 200 : 401);
      expect(await slugs(), `${label}: shelf`).toContain("test-cleanser");
      expect((await photo(shelfKey)).status, `${label}: shelf photo`).toBe(200);
      for (const hidden of [archivedKey, rivalKey]) expect((await photo(hidden)).status, `${label}: ${hidden}`).toBe(401);
      expect(await slugs(), `${label}: controls`).not.toEqual(expect.arrayContaining(["amina-archived"]));
    };
    const controlsStayPut = async (label: string) => {
      expect(await storage.isPublic(shelfKey), `${label}: shelf copy`).toBe(true);
      for (const key of [archivedKey, rivalKey]) expect(await storage.isPublic(key), `${label}: ${key}`).toBe(false);
    };

    // Approved and not paused, but the marketplace is switched off: never exposed.
    expect(await seller(sellerId)).toMatchObject({ status: "APPROVED", isPaused: false });
    await drainJobs();
    await handlers(false, "marketplace off");
    expect(await storage.isPublic(storageKey)).toBe(false);
    const preview = await photo(storageKey, ops);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("cache-control")).toBe("private, no-store");

    // Switching the marketplace on queues one batch over the third-party photos (first-party ones are never in it).
    await setSwitches({ marketplaceEnabled: true });
    expect(await newlyQueued()).toEqual([{ kind: "MARKETPLACE" }]);
    expect(await storage.isPublic(storageKey), "applied right after the commit").toBe(true);
    expect(await productPhotoAccess(storageKey)).toBe("PUBLIC");
    await handlers(true, "marketplace on");
    // Wrong public state after the handler returned: only the durable worker can notice and repair it.
    await storage.unpublish(storageKey);
    expect(await storage.isPublic(storageKey), "copy lost").toBe(false);
    expect(await productPhotoAccess(storageKey)).toBe("PUBLIC");
    expect((await jobsOf("MEDIA_PUBLIC_SYNC_BATCH")).filter((job) => job.state !== "SUCCEEDED")).toHaveLength(1);
    await drainJobs();
    expect(await storage.isPublic(storageKey), "repaired by the worker").toBe(true);
    expect((await jobsOf("MEDIA_PUBLIC_SYNC_BATCH")).every((job) => job.state === "SUCCEEDED")).toBe(true);
    expect((await photo(storageKey)).headers.get("cache-control")).toMatch(/^public, max-age=/);
    await handlers(true, "marketplace on, repaired");
    await controlsStayPut("marketplace on");

    // Suspending removes everything of this shop only; resuming restores it. Both go through the durable queue.
    const suspend = await decide(sellerId, { expectedVersion: (await seller(sellerId)).version, decision: "SUSPEND", reason: "Counterfeit complaint." }, admin);
    expect(suspend.body).toMatchObject({ status: "SUSPENDED", isPaused: true });
    expect(await newlyQueued()).toEqual([{ kind: "SELLER", sellerId }]);
    expect(await storage.isPublic(storageKey), "withdrawn right after the commit").toBe(false);
    await handlers(false, "suspended");
    expect((await photo(storageKey, ops)).status).toBe(200);
    // A stale public copy appearing after the handler returned is the worker's to remove.
    await storage.publish(storageKey);
    expect(await storage.isPublic(storageKey), "stale copy").toBe(true);
    expect(await productPhotoAccess(storageKey)).toBe("STAFF");
    await drainJobs();
    expect(await storage.isPublic(storageKey), "removed by the worker").toBe(false);
    await handlers(false, "suspended, repaired");
    await controlsStayPut("suspended");

    const resume = await decide(sellerId, { expectedVersion: (await seller(sellerId)).version, decision: "RESUME", reason: "Resolved." }, admin);
    expect(resume.body).toMatchObject({ status: "APPROVED", isPaused: false });
    expect(await newlyQueued()).toEqual([{ kind: "SELLER", sellerId }]);
    expect(await storage.isPublic(storageKey), "restored right after the commit").toBe(true);
    await storage.unpublish(storageKey);
    await drainJobs();
    expect(await storage.isPublic(storageKey), "restored by the worker").toBe(true);
    await handlers(true, "resumed");

    // Closing the marketplace hides an approved, active shop again.
    await setSwitches({ marketplaceEnabled: false });
    expect(await newlyQueued()).toEqual([{ kind: "MARKETPLACE" }]);
    expect(await storage.isPublic(storageKey), "closed right after the commit").toBe(false);
    await drainJobs();
    await handlers(false, "marketplace closed");
    await controlsStayPut("marketplace closed");
    expect((await jobsOf("MEDIA_PUBLIC_SYNC_BATCH")).every((job) => job.state === "SUCCEEDED")).toBe(true);
    expect(await seller(sellerId)).toMatchObject({ status: "APPROVED", isPaused: false });
  });
});

describe("KYC upload intents follow the application's state", () => {
  const intent = (vendor: Vendor, key?: string) =>
    call(kycIntents.POST, "POST", "/vendor/kyc/upload-intents", { vendor: vendor.aal1, key, body: { docType: "NATIONAL_ID", mimeType: "image/png", sizeBytes: 100 } });
  const documents = (sellerId: string) => db().sellerKycDocument.count({ where: { sellerId } });

  it("hands out no upload target once the application is submitted or approved, for a new key or a replayed one", async () => {
    await setSwitches({ vendorSignupEnabled: true });
    const vendor = await signUp();
    const earlyKey = tokenKey();
    const early = await intent(vendor, earlyKey);
    expect(early.status).toBe(200);
    expect(early.body.uploadUrl).toEqual(expect.any(String));
    // The same key while the application is still a draft is the same upload.
    expect((await intent(vendor, earlyKey)).body).toEqual(early.body);
    await onboardPending({ vendor });
    const total = await documents(vendor.sellerId);
    // The unfinished upload was retired by the submission.
    expect((await db().sellerKycDocument.findUniqueOrThrow({ where: { id: early.body.docId } })).status).toBe("SUPERSEDED");

    const refusals = async (label: string, status: number) => {
      for (const key of [tokenKey(), earlyKey]) {
        const refused = await intent(vendor, key);
        expect(refused.status, `${label} ${key}`).toBe(status);
        expect(JSON.stringify(refused.body), `${label} ${key}`).not.toMatch(/uploadUrl|\/content/);
      }
      expect(await documents(vendor.sellerId), label).toBe(total);
      expect(await db().sellerKycDocument.count({ where: { sellerId: vendor.sellerId, status: "QUARANTINED" } }), label).toBe(0);
    };
    await refusals("pending approval", 403);
    await approve(vendor.sellerId);
    await refusals("approved", 409);
    expect((await intent(vendor)).body.code).toBe("ACTION_NOT_ALLOWED");
  });

  it.each(["intent", "submit"] as const)("serialises an upload intent with the submission when the %s reaches the shop first", async (first) => {
    await setSwitches({ vendorSignupEnabled: true });
    const vendor = await signUp();
    await completeDraft(vendor);
    const body = await prepareSubmit(vendor);
    const before = await documents(vendor.sellerId);
    const waiting = async () => Number((await ownerQuery("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted")).rows[0].n);

    // Hold the shop's row so both requests queue on it, in the order chosen here.
    let held!: () => void;
    let releaseShop!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const gate = new Promise<void>((resolve) => { releaseShop = resolve; });
    const barrier = transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM commerce.sellers WHERE id = ${vendor.sellerId}::uuid FOR UPDATE`;
      held();
      await gate;
    });
    await holding;
    const startIntent = () => intent(vendor);
    const startSubmit = () => call(submitRoute.POST, "POST", "/vendor/onboarding/submit", { vendor: vendor.aal1, body });
    const order = first === "intent" ? [startIntent, startSubmit] : [startSubmit, startIntent];
    const pending: Promise<Awaited<ReturnType<typeof call>>>[] = [];
    for (const [index, start] of order.entries()) {
      pending.push(start());
      await vi.waitFor(async () => expect(await waiting()).toBeGreaterThanOrEqual(index + 1), { timeout: 5000 });
    }
    releaseShop();
    await barrier;
    const results = await Promise.all(pending);
    const [created, submitted] = first === "intent" ? [results[0]!, results[1]!] : [results[1]!, results[0]!];

    expect(submitted.status).toBe(200);
    expect(await seller(vendor.sellerId)).toMatchObject({ status: "PENDING_APPROVAL" });
    expect(await db().sellerKycDocument.count({ where: { sellerId: vendor.sellerId, status: "QUARANTINED" } })).toBe(0);
    if (first === "submit") {
      // The submission locked the shop first: the intent finds it frozen and hands out nothing.
      expect(created.status).toBe(409);
      expect(created.body.code).toBe("ACTION_NOT_ALLOWED");
      expect(JSON.stringify(created.body)).not.toMatch(/uploadUrl|\/content/);
      expect(await documents(vendor.sellerId)).toBe(before);
      return;
    }
    // The intent committed first: the submission retired it, and it can no longer receive bytes.
    expect(created.status).toBe(200);
    const stray = await db().sellerKycDocument.findUniqueOrThrow({ where: { id: created.body.docId } });
    expect(stray.status).toBe("SUPERSEDED");
    expect(await documents(vendor.sellerId)).toBe(before + 1);
    expect(await db().outboxJob.count({ where: { type: "KYC_PURGE", entityId: stray.id, state: "READY" } })).toBe(1);
    const late = await call(kycContent.PUT, "PUT", `/vendor/kyc/${stray.id}/content`, {
      vendor: vendor.aal1, params: { docId: stray.id }, raw: await png(), contentType: "image/png",
    });
    expect([403, 409]).toContain(late.status);
    expect(await kycStorage().readQuarantine(stray.quarantineStorageKey!)).toBeNull();
  });
});

describe("abandoned identity evidence", () => {
  const advanceTo = (at: Date) => {
    const seconds = Math.ceil((at.getTime() - now().getTime()) / 1000);
    expect(seconds).toBeGreaterThan(0);
    advanceSeconds(seconds);
  };
  const row = (id: string) => db().sellerKycDocument.findUniqueOrThrow({ where: { id } });
  /**
   * Retired evidence keeps its stored objects while a signed upload URL or an in-flight finalization may still
   * write to them: the purge job is armed for exactly the delay after retirement, and a worker run before then removes nothing.
   */
  async function expectRetiredAndWaiting(docId: string, quarantineKey: string | null, retiredAt: Date) {
    const doc = await row(docId);
    expect(doc.status).toBe("SUPERSEDED");
    const job = await db().outboxJob.findFirstOrThrow({ where: { type: "KYC_PURGE", entityId: docId } });
    expect(job.dueAt.getTime()).toBeGreaterThanOrEqual(retiredAt.getTime() + ABANDONED_PURGE_DELAY_SECONDS * 1000);
    expect(job.dueAt.getTime()).toBeLessThanOrEqual(now().getTime() + ABANDONED_PURGE_DELAY_SECONDS * 1000);
    await drainJobs();
    const after = await row(docId);
    expect(after.status, "not purged before the delay").toBe("SUPERSEDED");
    expect(after.quarantineStorageKey).toBe(doc.quarantineStorageKey);
    expect(after.reviewedStorageKey).toBe(doc.reviewedStorageKey);
    if (quarantineKey) expect(await kycStorage().readQuarantine(quarantineKey)).not.toBeNull();
  }

  it("removes an unfinished upload after 24 hours and an untouched draft's documents after 30 days, but never live work", async () => {
    await setSwitches({ vendorSignupEnabled: true });
    const control = await onboardPending();
    await approve(control.vendor.sellerId);
    const approvedDocs = await db().sellerKycDocument.findMany({ where: { sellerId: control.vendor.sellerId, status: "APPROVED" } });
    expect(approvedDocs).toHaveLength(2);

    const vendor = await signUp();
    expect((await putDraft(vendor, { ...draftPatch, slug: "abandoned-shop" }, 2)).status).toBe(200);
    const unfinished = await startKycUpload(vendor, "PASSPORT", await png("navy"));
    const finished = await uploadKyc(vendor, "TIN_CERTIFICATE", await png("silver"));
    const unfinishedRow = await row(unfinished.docId);
    const finishedRow = await row(finished.docId);
    expect(unfinishedRow).toMatchObject({ status: "QUARANTINED" });
    expect(await kycStorage().readQuarantine(unfinishedRow.quarantineStorageKey!)).not.toBeNull();
    const pageKey = `${finishedRow.reviewedStorageKey}/p1.png`;
    expect(await kycStorage().readReviewed(pageKey)).not.toBeNull();
    // A later upload is younger than a day when the first sweep that matters runs.
    advanceSeconds(23 * 3600);
    const young = await startKycUpload(vendor, "NATIONAL_ID", await png("gold"));
    const youngRow = await row(young.docId);

    advanceTo(new Date(unfinishedRow.createdAt.getTime() + 24 * 3600 * 1000 - 5000));
    expect(await retireAbandonedKyc()).toBe(0);
    await drainJobs();
    expect((await row(unfinished.docId)).status).toBe("QUARANTINED");
    expect(await kycStorage().readQuarantine(unfinishedRow.quarantineStorageKey!)).not.toBeNull();

    advanceTo(new Date(unfinishedRow.createdAt.getTime() + 24 * 3600 * 1000 + 1000));
    const retiredAt = now();
    expect(await retireAbandonedKyc()).toBe(1);
    expect(await retireAbandonedKyc(), "idempotent").toBe(0);
    // Retired, but the signed upload URL may still be live: nothing is deleted until it cannot be used.
    await expectRetiredAndWaiting(unfinished.docId, unfinishedRow.quarantineStorageKey!, retiredAt);
    advanceSeconds(ABANDONED_PURGE_DELAY_SECONDS - 5);
    await drainJobs();
    expect((await row(unfinished.docId)).status, "still waiting 5 s before the delay ends").toBe("SUPERSEDED");
    expect(await kycStorage().readQuarantine(unfinishedRow.quarantineStorageKey!)).not.toBeNull();
    advanceSeconds(6);
    await drainJobs();
    expect(await row(unfinished.docId)).toMatchObject({ status: "PURGED", quarantineStorageKey: null });
    expect(await kycStorage().readQuarantine(unfinishedRow.quarantineStorageKey!)).toBeNull();
    expect((await row(young.docId)).status).toBe("QUARANTINED");
    expect(await kycStorage().readQuarantine(youngRow.quarantineStorageKey!)).not.toBeNull();
    expect((await row(finished.docId)).status).toBe("REVIEW_READY");
    expect(await kycStorage().readReviewed(pageKey)).not.toBeNull();

    // The finished document of a draft nobody has touched for 30 days goes too (and the young upload, now old).
    const touched = new Date(Math.max((await seller(vendor.sellerId)).updatedAt.getTime(), finishedRow.createdAt.getTime()));
    advanceTo(new Date(touched.getTime() + 30 * day * 1000 - 5000));
    const youngRetiredAt = now();
    expect(await retireAbandonedKyc()).toBe(1);
    await expectRetiredAndWaiting(young.docId, youngRow.quarantineStorageKey!, youngRetiredAt);
    expect((await row(finished.docId)).status).toBe("REVIEW_READY");
    expect(await kycStorage().readReviewed(pageKey)).not.toBeNull();
    advanceSeconds(ABANDONED_PURGE_DELAY_SECONDS + 1);
    await drainJobs();
    expect((await row(young.docId)).status).toBe("PURGED");
    expect(await kycStorage().readQuarantine(youngRow.quarantineStorageKey!)).toBeNull();

    // The delay carried the clock past the 30 days: the draft's reviewable pages are retired now, and removed after their own delay.
    expect((await row(finished.docId)).status).toBe("REVIEW_READY");
    const finishedRetiredAt = now();
    expect(await retireAbandonedKyc()).toBe(1);
    await expectRetiredAndWaiting(finished.docId, null, finishedRetiredAt);
    expect(await kycStorage().readReviewed(pageKey)).not.toBeNull();
    advanceSeconds(ABANDONED_PURGE_DELAY_SECONDS + 1);
    await drainJobs();
    expect(await row(finished.docId)).toMatchObject({ status: "PURGED", reviewedStorageKey: null });
    expect(await kycStorage().readReviewed(pageKey)).toBeNull();
    expect(await db().outboxJob.count({ where: { type: "KYC_PURGE", state: "SUCCEEDED" } })).toBe(3);

    // The approved shop's evidence is untouched.
    for (const doc of approvedDocs) {
      expect(await row(doc.id)).toMatchObject({ status: "APPROVED" });
      expect(await kycStorage().readReviewed(`${doc.reviewedStorageKey}/p1.png`)).not.toBeNull();
    }
  });

  it("retires at once an upload stranded on a shop that can no longer finish it, refuses bytes for it and removes it after the signed-URL window", async () => {
    await setSwitches({ vendorSignupEnabled: true });
    const { vendor } = await onboardPending();
    await approve(vendor.sellerId);
    const bytes = await png("red");
    const id = randomUUID();
    const key = `quarantine/${vendor.sellerId}/${id}`;
    await db().sellerKycDocument.create({
      data: {
        id, sellerId: vendor.sellerId, docType: "PASSPORT", mimeType: "image/png", sizeBytes: bytes.length,
        uploadedByAuthUserId: vendor.authUserId, quarantineStorageKey: key, createdAt: now(), updatedAt: now(),
      },
    });
    const earlier = Buffer.from("earlier bytes");
    await kycStorage().putQuarantine(key, earlier, "image/png");

    const late = await call(kycContent.PUT, "PUT", `/vendor/kyc/${id}/content`, { vendor: vendor.aal1, params: { docId: id }, raw: bytes, contentType: "image/png" });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("ACTION_NOT_ALLOWED");
    expect(await kycStorage().readQuarantine(key)).toEqual(earlier);
    const finalize = await call(kycFinalize.POST, "POST", `/vendor/kyc/${id}/finalize`, { vendor: vendor.aal1, params: { docId: id }, body: {} });
    expect(finalize.status).toBe(409);

    const retiredAt = now();
    expect(await retireAbandonedKyc()).toBe(1);
    await expectRetiredAndWaiting(id, key, retiredAt);
    expect(await kycStorage().readQuarantine(key)).toEqual(earlier);

    // Calling finalize after retirement must fail closed (409) and keep quarantineStorageKey intact until delayed purge fires.
    const finalizeAfterRetire = await call(kycFinalize.POST, "POST", `/vendor/kyc/${id}/finalize`, { vendor: vendor.aal1, params: { docId: id }, body: {} });
    expect(finalizeAfterRetire.status).toBe(409);
    expect(finalizeAfterRetire.body.code).toBe("ACTION_NOT_ALLOWED");
    expect(JSON.stringify(finalizeAfterRetire.body)).not.toMatch(/"status":"(SUPERSEDED|PURGED)"|artifactPages/);
    expect((await row(id)).quarantineStorageKey).toBe(key);

    // Even if a late quarantine upload lands before the signed-URL delay elapses, handleKycPurge still owns and deletes it.
    const latePut = Buffer.from("late quarantine bytes");
    await kycStorage().putQuarantine(key, latePut, "image/png");
    advanceSeconds(ABANDONED_PURGE_DELAY_SECONDS + 1);
    await drainJobs();
    expect(await row(id)).toMatchObject({ status: "PURGED", quarantineStorageKey: null });
    expect(await kycStorage().readQuarantine(key)).toBeNull();
    expect(await db().sellerKycDocument.count({ where: { sellerId: vendor.sellerId, status: "APPROVED" } })).toBe(2);

    // Calling finalize after PURGED must fail closed (409) instead of returning contract-invalid { status: "PURGED" }.
    const finalizeAfterPurge = await call(kycFinalize.POST, "POST", `/vendor/kyc/${id}/finalize`, { vendor: vendor.aal1, params: { docId: id }, body: {} });
    expect(finalizeAfterPurge.status).toBe(409);
    expect(finalizeAfterPurge.body.code).toBe("ACTION_NOT_ALLOWED");
    expect(JSON.stringify(finalizeAfterPurge.body)).not.toMatch(/"status":"(SUPERSEDED|PURGED)"|artifactPages/);
  });

  it("refuses a replayed upload intent once it is too old to hand out a fresh signed URL", async () => {
    await setSwitches({ vendorSignupEnabled: true });
    const vendor = await signUp();
    const intentKey = tokenKey();
    const body = { docType: "NATIONAL_ID", mimeType: "image/png", sizeBytes: 100 };
    const send = () => call(kycIntents.POST, "POST", "/vendor/kyc/upload-intents", { vendor: vendor.aal1, key: intentKey, body });
    const first = await send();
    expect(first.status).toBe(200);
    expect(first.body.uploadUrl).toEqual(expect.any(String));
    const docId = first.body.docId as string;

    advanceSeconds(KYC_INTENT_REPLAY_SECONDS - 60);
    const replay = await send();
    expect(replay.status).toBe(200);
    expect(replay.body.docId).toBe(docId);
    expect(replay.body.uploadUrl).toEqual(expect.any(String));

    advanceSeconds(61);
    const expired = await send();
    expect(expired.status).toBe(409);
    expect(expired.body.code).toBe("ACTION_NOT_ALLOWED");
    expect(JSON.stringify(expired.body)).not.toMatch(/uploadUrl|\/content|quarantine/);
    expect(await db().sellerKycDocument.count({ where: { sellerId: vendor.sellerId } })).toBe(1);
    // Starting over with a new key still works.
    expect((await call(kycIntents.POST, "POST", "/vendor/kyc/upload-intents", { vendor: vendor.aal1, body })).status).toBe(200);
    expect(await db().sellerKycDocument.count({ where: { sellerId: vendor.sellerId } })).toBe(2);
  });

  it("fails an in-flight finalization closed when the abandoned-upload sweep retires it, and leaves no object behind after the delay", async () => {
    await setSwitches({ vendorSignupEnabled: true });
    const vendor = await signUp();
    expect((await putDraft(vendor, { ...draftPatch, slug: "racing-shop" }, 2)).status).toBe(200);
    const bytes = await png("maroon");
    const params = await startKycUpload(vendor, "NATIONAL_ID", bytes);
    const started = await row(params.docId);
    const storage = kycStorage();
    const put = storage.putReviewedImmutable.bind(storage);
    let reached!: () => void;
    let release!: () => void;
    const hasReached = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(storage, "putReviewedImmutable").mockImplementation(async (...args) => { reached(); await gate; return put(...args); });
    const finalize = call(kycFinalize.POST, "POST", `/vendor/kyc/${params.docId}/finalize`, { vendor: vendor.aal1, params, body: {} });
    await hasReached;
    const reserved = await row(params.docId);
    expect(reserved).toMatchObject({ status: "QUARANTINED", reviewedStorageKey: `reviewed/${vendor.sellerId}/${params.docId}`, artifactPages: null });

    // The sweep runs while the pages are being written, and the worker runs right behind it.
    advanceTo(new Date(started.createdAt.getTime() + 24 * 3600 * 1000 + 1000));
    expect(await retireAbandonedKyc()).toBe(1);
    await drainJobs();
    const retired = await row(params.docId);
    expect(retired, "the purge must not run while the finalization can still write").toMatchObject({
      status: "SUPERSEDED", reviewedStorageKey: reserved.reviewedStorageKey, quarantineStorageKey: started.quarantineStorageKey,
    });

    release();
    const late = await finalize;
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("ACTION_NOT_ALLOWED");
    expect(JSON.stringify(late.body)).not.toMatch(/"status":"(SUPERSEDED|PURGED)"|artifactPages/);
    const pageKey = `${reserved.reviewedStorageKey}/p1.png`;
    expect(await storage.readReviewed(pageKey), "the late write landed, and the purge still owns it").not.toBeNull();
    expect(await db().auditEvent.count({ where: { action: "VENDOR_KYC_PROMOTED", entityId: params.docId } })).toBe(0);

    advanceSeconds(ABANDONED_PURGE_DELAY_SECONDS + 1);
    await drainJobs();
    expect(await row(params.docId)).toMatchObject({ status: "PURGED", reviewedStorageKey: null, quarantineStorageKey: null });
    expect(await storage.readReviewed(pageKey)).toBeNull();
    expect(await storage.readQuarantine(started.quarantineStorageKey!)).toBeNull();
  });

  it("retires and removes a replacement left on a rejected shop for 30 days, but not a day sooner", async () => {
    await setSwitches({ vendorSignupEnabled: true });
    const { vendor } = await onboardPending();
    const rejection = await decide(vendor.sellerId, { expectedVersion: (await seller(vendor.sellerId)).version, decision: "REJECT", reason: "Photos unreadable." }, await staff("OPERATIONS"));
    expect(rejection.status).toBe(200);
    const rejected = await seller(vendor.sellerId);
    expect(rejected.status).toBe("REJECTED");
    // Staff decisions use the application clock like every other write that the 30-day rule reads.
    expect(rejected.updatedAt.getTime()).toBe(rejected.reviewedAt!.getTime());

    const replacement = await uploadKyc(vendor, "TIN_CERTIFICATE", await png("silver"));
    const replacementRow = await row(replacement.docId);
    expect(replacementRow.status).toBe("REVIEW_READY");
    const pageKey = `${replacementRow.reviewedStorageKey}/p1.png`;
    expect(await kycStorage().readReviewed(pageKey)).not.toBeNull();
    const touched = new Date(Math.max((await seller(vendor.sellerId)).updatedAt.getTime(), replacementRow.createdAt.getTime()));

    advanceTo(new Date(touched.getTime() + 29 * day * 1000));
    expect(await retireAbandonedKyc()).toBe(0);
    advanceTo(new Date(touched.getTime() + 30 * day * 1000 - 5000));
    expect(await retireAbandonedKyc()).toBe(0);
    expect((await row(replacement.docId)).status).toBe("REVIEW_READY");
    expect(await kycStorage().readReviewed(pageKey)).not.toBeNull();

    advanceTo(new Date(touched.getTime() + 30 * day * 1000 + 1000));
    const retiredAt = now();
    expect(await retireAbandonedKyc()).toBe(1);
    await expectRetiredAndWaiting(replacement.docId, null, retiredAt);
    expect(await kycStorage().readReviewed(pageKey)).not.toBeNull();
    advanceSeconds(ABANDONED_PURGE_DELAY_SECONDS + 1);
    await drainJobs();
    expect(await row(replacement.docId)).toMatchObject({ status: "PURGED", reviewedStorageKey: null });
    expect(await kycStorage().readReviewed(pageKey)).toBeNull();
  });

  it("rechecks readiness under the seller lock so abandoned-doc cleanup mid-submission cannot leave a shop stuck in PENDING_APPROVAL", async () => {
    await setSwitches({ vendorSignupEnabled: true });

    // Case A: 30-day draft passes pre-Turnstile readiness, then abandoned-doc sweep retires docs while Turnstile runs.
    const vendorA = await signUp();
    const docsA = await completeDraft(vendorA);
    const rdbRowA = await row(docsA.rdb.docId);
    const tinRowA = await row(docsA.tin.docId);
    const touchedA = new Date(
      Math.max((await seller(vendorA.sellerId)).updatedAt.getTime(), rdbRowA.createdAt.getTime(), tinRowA.createdAt.getTime()),
    );
    advanceTo(new Date(touchedA.getTime() + 30 * day * 1000 + 1000));
    const bodyA = await prepareSubmit(vendorA);
    const beforeVersionA = (await seller(vendorA.sellerId)).version;

    let reached!: () => void;
    let releaseTurnstile!: () => void;
    const hasReached = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { releaseTurnstile = resolve; });
    turnstile.verify.mockImplementationOnce(async ({ token }: { token: string }) => {
      reached();
      await gate;
      return token === "test-pass";
    });

    const submittingA = call(submitRoute.POST, "POST", "/vendor/onboarding/submit", { vendor: vendorA.aal1, body: bodyA });
    try {
      await hasReached;
      expect(await retireAbandonedKyc()).toBe(2);
    } finally {
      releaseTurnstile();
    }
    const resA = await submittingA;
    expect(resA.status).toBe(422);
    expect(resA.body.code).toBe("VALIDATION_ERROR");
    expect((resA.body.fieldErrors as { field: string }[]).map((e) => e.field)).toEqual(
      expect.arrayContaining(["documents.RDB_CERTIFICATE", "documents.TIN_CERTIFICATE"]),
    );
    expect(await seller(vendorA.sellerId)).toMatchObject({ status: "DRAFT", version: beforeVersionA });
    expect((await db().stepUpChallenge.findUniqueOrThrow({ where: { id: bodyA.challengeId } })).consumedAt).toBeNull();
    expect(await db().dispatchLocation.count({ where: { sellerId: vendorA.sellerId } })).toBe(0);
    expect(await db().vendorNotification.count({ where: { sellerId: vendorA.sellerId, eventType: "VENDOR_ONBOARDING_SUBMITTED" } })).toBe(0);
    expect(await db().auditEvent.count({ where: { entityId: vendorA.sellerId, action: "VENDOR_ONBOARDING_SUBMITTED" } })).toBe(0);

    // Case B: reverse order — submission locks and transitions first, then sweep leaves submitted evidence untouched.
    const vendorB = await signUp();
    const docsB = await completeDraft(vendorB);
    const rdbRowB = await row(docsB.rdb.docId);
    const tinRowB = await row(docsB.tin.docId);
    const touchedB = new Date(
      Math.max((await seller(vendorB.sellerId)).updatedAt.getTime(), rdbRowB.createdAt.getTime(), tinRowB.createdAt.getTime()),
    );
    advanceTo(new Date(touchedB.getTime() + 30 * day * 1000 + 1000));
    const resB = await submitApplication(vendorB);
    expect(resB.status).toBe(200);
    expect(resB.body).toMatchObject({ status: "PENDING_APPROVAL" });
    expect(await retireAbandonedKyc()).toBe(0);
    expect(await seller(vendorB.sellerId)).toMatchObject({ status: "PENDING_APPROVAL" });
    expect(await row(docsB.rdb.docId)).toMatchObject({ status: "REVIEW_READY" });
    expect(await row(docsB.tin.docId)).toMatchObject({ status: "REVIEW_READY" });
  });
});
