import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { kycStorage, mediaStorage, setAdaptersForTests } from "@/adapters/registry";
import type { LocalMediaStorage } from "@/adapters/storage/local";
import { createProduct } from "@/modules/dev/fixtures";
import { now } from "@/modules/shared/clock";
import { decryptField } from "@/server/crypto";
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
  // The response shape differs per route; each test asserts the fields it needs.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, headers: response.headers, bytes, body: (isJson && bytes.length ? JSON.parse(bytes.toString("utf8")) : null) as Record<string, any> };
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

/** Changes the vendor-related switches the way staff do: through the audited settings endpoint. */
async function setSwitches(patch: Record<string, unknown>) {
  const admin = await staff("ADMIN");
  const current = await readSettings();
  const { version, publicationBlocks: _blocks, ...editable } = current;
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
  dispatch: { label: "Amina studio", addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1 },
  payout: { method: "MTN_MOMO_RWA", destination: "0788 123 457", accountHolderName: "Amina Uwase" },
};

const readOnboarding = (vendor: Vendor, as = vendor.aal1) => call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: as });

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

async function uploadKyc(vendor: Vendor, docType: string, bytes: Buffer, mimeType = "image/png") {
  const intent = await call(kycIntents.POST, "POST", "/vendor/kyc/upload-intents", {
    vendor: vendor.aal1, body: { docType, mimeType, sizeBytes: bytes.length },
  });
  expect(intent.status).toBe(200);
  const params = { docId: intent.body.docId as string };
  const sent = await call(kycContent.PUT, "PUT", `/vendor/kyc/${params.docId}/content`, {
    vendor: vendor.aal1, params, raw: bytes, contentType: mimeType,
  });
  expect(sent.status).toBe(200);
  const done = await call(kycFinalize.POST, "POST", `/vendor/kyc/${params.docId}/finalize`, { vendor: vendor.aal1, params, body: {} });
  expect(done.status).toBe(200);
  return done.body as { docId: string; docType: string; status: string; artifactPages: number };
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

async function submitApplication(vendor: Vendor) {
  advanceSeconds(61);
  const issued = await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: vendor.aal1, body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
  expect(issued.status).toBe(200);
  expect(Object.keys(issued.body).sort()).toEqual(["challengeId", "expiresAt"]);
  await drainJobs();
  const otp = await mailboxCode(vendor.email);
  const state = (await readOnboarding(vendor)).body;
  return call(submitRoute.POST, "POST", "/vendor/onboarding/submit", {
    vendor: vendor.aal1,
    body: {
      expectedVersion: state.version, challengeId: issued.body.challengeId, otp, turnstileToken: "test-pass",
      agreementVersion: AGREEMENT_VERSION, agreementAccepted: true,
    },
  });
}

/** Sign up, fill in the shop, upload the logo and both business documents, and submit over HTTP. */
async function onboardPending(over: { slug?: string } = {}) {
  const vendor = await signUp();
  const logoUploadId = await uploadBranding(vendor, await png());
  expect((await putDraft(vendor, { ...draftPatch, slug: over.slug ?? `amina-${randomUUID().slice(0, 6)}`, logoUploadId }, 4)).status).toBe(200);
  pdfPages = [await raster(300, 400, "teal").png().toBuffer(), await raster(320, 320, "navy").png().toBuffer()];
  const rdb = await uploadKyc(vendor, "RDB_CERTIFICATE", pdf, "application/pdf");
  const tin = await uploadKyc(vendor, "TIN_CERTIFICATE", await png("white"));
  const submitted = await submitApplication(vendor);
  expect(submitted.status).toBe(200);
  expect(submitted.body).toMatchObject({ status: "PENDING_APPROVAL" });
  return { vendor, rdb, tin };
}

const decide = (sellerId: string, body: Record<string, unknown>, as?: string) =>
  call(staffDecision.POST, "POST", `/staff/vendors/${sellerId}/decision`, { staff: as, params: { sellerId }, body });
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
    expect(JSON.stringify(issued.body)).not.toMatch(/\b\d{6}\b/);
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
    const rejectedAt = now();
    const rejection = await decide(vendor.sellerId, { expectedVersion: (await seller(vendor.sellerId)).version, decision: "REJECT", reason: "The TIN certificate is unreadable." }, ops);
    expect(rejection.status).toBe(200);
    expect(rejection.body).toMatchObject({ status: "REJECTED", reviewNote: "The TIN certificate is unreadable." });
    const rejectedDocs = await db().sellerKycDocument.findMany({ where: { sellerId: vendor.sellerId } });
    expect(rejectedDocs.map((doc) => doc.status)).toEqual(["REJECTED", "REJECTED"]);
    const purgeJobs = await jobsOf("KYC_PURGE");
    expect(purgeJobs.map((job) => job.entityId).sort()).toEqual([rdb.docId, tin.docId].sort());
    for (const job of purgeJobs) {
      expect(job.state).toBe("READY");
      expect(Math.abs(job.dueAt.getTime() - (rejectedAt.getTime() + 30 * day * 1000))).toBeLessThan(5000);
    }
    const afterReject = await readOnboarding(vendor);
    expect(afterReject.body).toMatchObject({ status: "REJECTED", reviewNote: "The TIN certificate is unreadable.", resubmitCount: 0 });
    await drainJobs();
    expect((await mailbox(vendor.email)).map((m) => m.subject)).toContain("BeautyBOX - Shop application update");

    // The vendor replaces both documents (the first RDB re-upload is itself replaced), then resubmits.
    pdfPages = [await raster(300, 400, "gray").png().toBuffer()];
    const staleRdb = await uploadKyc(vendor, "RDB_CERTIFICATE", pdf, "application/pdf");
    pdfPages = [await raster(300, 400, "teal").png().toBuffer(), await raster(320, 320, "navy").png().toBuffer()];
    const newRdb = await uploadKyc(vendor, "RDB_CERTIFICATE", pdf, "application/pdf");
    const newTin = await uploadKyc(vendor, "TIN_CERTIFICATE", await png("silver"));
    expect(await db().sellerKycDocument.findUniqueOrThrow({ where: { id: staleRdb.docId } })).toMatchObject({ status: "SUPERSEDED" });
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

    // Retention: nothing is removed a second before the earliest due time; at +30 days the rejected and
    // superseded evidence goes while the approved documents stay readable by staff.
    const purgeDue = (await jobsOf("KYC_PURGE")).map((job) => job.dueAt.getTime());
    const stale = [...rejectedDocs.map((doc) => doc.id), staleRdb.docId];
    expect((await jobsOf("KYC_PURGE")).map((job) => job.entityId).sort()).toEqual([...stale].sort());
    advanceSeconds(Math.floor((Math.min(...purgeDue) - now().getTime()) / 1000) - 1);
    await drainJobs();
    expect(await db().sellerKycDocument.count({ where: { status: "PURGED" } })).toBe(0);
    advanceSeconds(Math.ceil((Math.max(...purgeDue) - now().getTime()) / 1000) + 1);
    await drainJobs();
    const finalDocs = new Map((await db().sellerKycDocument.findMany({ where: { sellerId: vendor.sellerId } })).map((doc) => [doc.id, doc]));
    for (const id of stale) {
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
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {} })).body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    expect((await readOnboarding(vendor, vendor.aal1)).status).toBe(403);
    expect((await readOnboarding(vendor, vendor.aal2)).status).toBe(200);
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
    const recovered = await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: vendor.aal2, body: {} });
    expect(recovered.status).toBe(200);
    expect(recovered.body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    expect(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).toMatchObject({ mfaState: "VERIFIED_REQUIRED" });
    expect((await seller(sellerId)).payoutHoldActive).toBe(false);
    expect((await readOnboarding(vendor, vendor.aal2)).status).toBe(200);
    expect((await readOnboarding(vendor, vendor.aal1)).status).toBe(403);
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
    const ops = await staff("OPERATIONS");
    const admin = await staff("ADMIN");

    const location = await db().dispatchLocation.findFirstOrThrow({ where: { sellerId } });
    const { product } = await createProduct({
      sellerId, locationId: location.id, dataOrigin: "VERIFIED", brand: "Amina", description: "Reviewed cream", categorySlug: "skincare",
      slug: "amina-cream", title: "Amina Cream", variants: [{ sku: "AMINA-CREAM", priceRwf: 10_000, lots: [{ quantity: 5 }] }],
    });
    await db().product.update({ where: { id: product.id }, data: { moderationState: "APPROVED", publishState: "PUBLISHED" } });
    const storageKey = `products/${randomUUID()}.webp`;
    await mediaStorage().putPrivate(storageKey, await raster(800, 800, "teal").webp().toBuffer(), "image/webp");
    await db().productMedia.create({ data: { productId: product.id, storageKey, alt: "Cream", width: 800, height: 800, reviewState: "APPROVED" } });
    const storage = mediaStorage() as LocalMediaStorage;

    const syncs = async () => (await jobsOf("MEDIA_PUBLIC_SYNC")).filter((job) => (job.payload as { storageKey: string }).storageKey === storageKey);
    const slugs = async () => {
      const list = await call(catalogProducts.GET, "GET", "/catalog/products");
      expect(list.status).toBe(200);
      return (list.body.items as { slug: string }[]).map((item) => item.slug);
    };
    const photo = (as?: string) =>
      getMedia(new NextRequest(`${origin()}/media/${storageKey}`, { headers: as ? { "x-test-staff": as } : {} }), { params: Promise.resolve({ key: storageKey.split("/") }) });
    const visible = async (expected: boolean, label: string) => {
      await drainJobs();
      expect((await slugs()).includes("amina-cream"), `${label}: catalog`).toBe(expected);
      expect((await photo()).status, `${label}: photo`).toBe(expected ? 200 : 401);
      expect(await storage.isPublic(storageKey), `${label}: public copy`).toBe(expected);
      // The BeautyBOX shelf is never affected.
      expect(await slugs()).toContain("test-cleanser");
    };

    // Approved and not paused, but the marketplace is switched off: never exposed.
    expect(await seller(sellerId)).toMatchObject({ status: "APPROVED", isPaused: false });
    await visible(false, "marketplace off");
    const preview = await photo(ops);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("cache-control")).toBe("private, no-store");

    // Switching the marketplace on queues the third-party photo (only) and then publishes it.
    await setSwitches({ marketplaceEnabled: true });
    expect(await syncs()).toHaveLength(1);
    await visible(true, "marketplace on");
    expect((await photo()).headers.get("cache-control")).toMatch(/^public, max-age=/);
    expect((await syncs()).every((job) => job.state === "SUCCEEDED")).toBe(true);

    // Suspending removes everything; resuming restores it. Both go through the durable queue.
    const suspend = await decide(sellerId, { expectedVersion: (await seller(sellerId)).version, decision: "SUSPEND", reason: "Counterfeit complaint." }, admin);
    expect(suspend.body).toMatchObject({ status: "SUSPENDED", isPaused: true });
    expect(await syncs()).toHaveLength(2);
    await visible(false, "suspended");
    expect((await photo(ops)).status).toBe(200);
    const resume = await decide(sellerId, { expectedVersion: (await seller(sellerId)).version, decision: "RESUME", reason: "Resolved." }, admin);
    expect(resume.body).toMatchObject({ status: "APPROVED", isPaused: false });
    expect(await syncs()).toHaveLength(3);
    await visible(true, "resumed");

    // Closing the marketplace hides an approved, active shop again.
    await setSwitches({ marketplaceEnabled: false });
    expect(await syncs()).toHaveLength(4);
    await visible(false, "marketplace closed");
    expect((await syncs()).every((job) => job.state === "SUCCEEDED")).toBe(true);
    expect(await seller(sellerId)).toMatchObject({ status: "APPROVED", isPaused: false });
  });
});
