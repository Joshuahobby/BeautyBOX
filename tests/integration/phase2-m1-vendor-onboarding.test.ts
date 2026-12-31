import { HOURS_PRESETS } from "@/lib/weekly-hours";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { DisabledEmailAdapter, FakeEmailAdapter } from "@/adapters/email/fake";
import { mediaStorage, setAdaptersForTests } from "@/adapters/registry";
import type { LocalMediaStorage } from "@/adapters/storage/local";
import { seedBaseConfiguration } from "@/modules/dev/fixtures";
import { runDueJobs } from "@/modules/jobs/worker";
import {
  createVendorBrandingIntent, finalizeVendorBranding, readProductMedia, receiveVendorBrandingContent,
} from "@/modules/media/uploads";
import { currentSettings } from "@/modules/settings/settings";
import { requireEligibleVendorContext, type VendorContext } from "@/modules/vendors/identity";
import {
  getVendorOnboarding, issueVendorOnboardingStepUp, registerVendorAccount, saveVendorOnboardingDraft, submitVendorOnboarding,
} from "@/modules/vendors/onboarding";
import { decryptField } from "@/server/crypto";
import { db } from "@/server/db";
import { resetServerEnvForTests } from "@/server/env";
import {
  AGREEMENT_VERSION, vendorOnboardingDraftInput, vendorSignupInput, vendorSubmitInput,
} from "@/server/http/vendor-schemas";
import * as signupRoute from "@/app/api/v1/vendor/signup/route";
import * as onboardingRoute from "@/app/api/v1/vendor/onboarding/route";
import * as submitRoute from "@/app/api/v1/vendor/onboarding/submit/route";
import * as stepUpRoute from "@/app/api/v1/vendor/step-up/route";
import * as activeStepUpRoute from "@/app/api/v1/vendor/step-up/active/route";
import * as mfaRoute from "@/app/api/v1/vendor/mfa/route";
import * as kycIntents from "@/app/api/v1/vendor/kyc/upload-intents/route";
import * as kycContent from "@/app/api/v1/vendor/kyc/[docId]/content/route";
import * as kycFinalize from "@/app/api/v1/vendor/kyc/[docId]/finalize/route";
import * as mediaIntents from "@/app/api/v1/vendor/media/upload-intents/route";
import * as mediaContent from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import * as mediaFinalize from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import { advanceSeconds, ownerQuery, resetDatabase, startFreshRateLimitWindow } from "./harness";

// Vendor onboarding domain and /api/v1/vendor routes (Phase 2 M1, Task 5). Everything runs against the
// real test database; only Turnstile, the auth admin and e-mail are the deterministic fakes.

// Work a route schedules for after its response. Held here so a test decides when, or whether, it runs.
const deferred = vi.hoisted(() => [] as (() => Promise<unknown>)[]);
vi.mock("@/server/http/after", () => ({ afterResponse: (task: () => Promise<unknown>) => void deferred.push(task) }));

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type CallOptions = {
  vendor?: string; staff?: string; body?: unknown; raw?: Buffer; contentType?: string; params?: Record<string, string>;
  origin?: boolean; key?: string | null; cookie?: string; headers?: Record<string, string>;
};

const origin = () => process.env.APP_ORIGIN!;
const tokenKey = () => `test-${randomUUID()}`;
const turnstile = { verify: vi.fn(async ({ token }: { token: string }) => token === "test-pass") };
let authAdmin: FakeAuthAdminAdapter;
let email: FakeEmailAdapter;

async function call(handler: unknown, method: string, path: string, opts: CallOptions = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.origin !== false) headers.origin = origin();
  if (opts.vendor) headers["x-test-vendor"] = opts.vendor;
  if (opts.staff) headers["x-test-staff"] = opts.staff;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (method !== "GET") {
    headers["content-type"] = opts.contentType ?? "application/json";
    if (opts.key !== null) headers["idempotency-key"] = opts.key ?? tokenKey();
  }
  const body = opts.raw ? new Uint8Array(opts.raw) : opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const response = await (handler as Handler)(
    new NextRequest(`${origin()}/api/v1${path}`, { method, headers, body }),
    { params: Promise.resolve(opts.params ?? {}) },
  );
  const text = await response.text();
  // The response shape differs per route; each test asserts the fields it needs.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any>, headers: response.headers };
}

const emailFor = () => `vendor-${randomUUID().slice(0, 8)}@example.test`;
const signupInput = (over: Record<string, unknown> = {}) =>
  vendorSignupInput.parse({
    email: emailFor(), password: "correct horse 9 staple", displayName: "Amina Beauty", turnstileToken: "test-pass", ...over,
  });
const meta = { remoteIp: "203.0.113.7", requestId: null };

async function enableSignup() {
  const settings = await currentSettings();
  await db().settingsVersion.create({
    data: {
      ...settings, id: randomUUID(), version: settings.version + 1, createdAt: new Date(),
      supportContact: settings.supportContact ?? undefined, vendorSignupEnabled: true, reason: "Test vendor sign-up",
    },
  });
}

const vendorAuth = (authUserId: string, aal = "aal1") => ({
  cookies: { getAll: () => [] as { name: string; value: string }[] },
  headers: new Headers({ "x-test-vendor": `${authUserId}:${aal}` }),
});
const contextFor = (authUserId: string, aal = "aal1") =>
  requireEligibleVendorContext(vendorAuth(authUserId, aal), { allowDraft: true, allowPending: true });

async function newVendor(over: Record<string, unknown> = {}) {
  const registered = await registerVendorAccount(signupInput(over), meta);
  return { ...registered, ctx: await contextFor(registered.authUserId) };
}

const draftPatch = {
  kycHolderName: "Amina Uwase", shopName: "Amina Beauty", bio: "Skincare made in Kigali.", neighborhood: "Remera",
  entityType: "REGISTERED_BUSINESS", contactPhone: "0788 123 456", businessTin: "123456789",
  dispatch: { label: "Amina studio", addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1, hours: HOURS_PRESETS.MON_SAT.hours },
  payout: { method: "MTN_MOMO_RWA", destination: "0788 123 457", accountHolderName: "Amina Uwase" },
};

async function save(ctx: VendorContext, patch: Record<string, unknown>, step = 1) {
  const state = await getVendorOnboarding(ctx);
  return saveVendorOnboardingDraft(
    ctx, vendorOnboardingDraftInput.parse({ expectedVersion: state.version, onboardingStep: step, ...patch }), tokenKey(), null,
  );
}

async function kycDoc(sellerId: string, authUserId: string, docType: string, status = "REVIEW_READY") {
  return db().sellerKycDocument.create({
    data: {
      sellerId, docType: docType as never, status: status as never, mimeType: "image/png", sizeBytes: 100,
      uploadedByAuthUserId: authUserId, reviewedStorageKey: `reviewed/${sellerId}/${randomUUID()}`,
      artifactDigestSha256: "a".repeat(64), artifactPages: 1,
    },
  });
}

async function readyVendor(over: { entity?: "REGISTERED_BUSINESS" | "INDIVIDUAL"; patch?: Record<string, unknown> } = {}) {
  const vendor = await newVendor();
  const entityType = over.entity ?? "REGISTERED_BUSINESS";
  await save(vendor.ctx, { ...draftPatch, entityType, ...over.patch }, 4);
  const docs = entityType === "REGISTERED_BUSINESS" ? ["RDB_CERTIFICATE", "TIN_CERTIFICATE"] : ["NATIONAL_ID"];
  for (const docType of docs) await kycDoc(vendor.sellerId, vendor.authUserId, docType);
  return vendor;
}

async function otpFor(ctx: VendorContext) {
  const { challengeId } = await issueVendorOnboardingStepUp(ctx, { action: "VENDOR_ONBOARDING_SUBMIT" });
  const message = await db().vendorNotification.findFirstOrThrow({
    where: { eventType: "VENDOR_STEP_UP_OTP", payload: { path: ["challengeId"], equals: challengeId } },
  });
  return { challengeId, otp: decryptField((message.payload as { encryptedOtp: string }).encryptedOtp) };
}

async function submitInput(ctx: VendorContext, over: Record<string, unknown> = {}) {
  const [{ challengeId, otp }, seller] = [await otpFor(ctx), await db().seller.findUniqueOrThrow({ where: { id: ctx.sellerId } })];
  return vendorSubmitInput.parse({
    expectedVersion: seller.version, challengeId, otp, turnstileToken: "test-pass",
    agreementVersion: AGREEMENT_VERSION, agreementAccepted: true, ...over,
  });
}

const png = (width = 400, height = 400) => sharp({ create: { width, height, channels: 3, background: "teal" } }).png().toBuffer();

beforeEach(async () => {
  await resetDatabase();
  await seedBaseConfiguration();
  await enableSignup();
  turnstile.verify.mockClear();
  authAdmin = new FakeAuthAdminAdapter();
  email = new FakeEmailAdapter({ persist: false });
  deferred.length = 0;
  setAdaptersForTests({ authAdmin, turnstile, email });
});
afterEach(() => {
  vi.restoreAllMocks();
  setAdaptersForTests({});
});

describe("signup gating", () => {
  it("is closed until staff switch vendor sign-up on, and does nothing before that", async () => {
    const settings = await currentSettings();
    await db().settingsVersion.create({
      data: {
        ...settings, id: randomUUID(), version: settings.version + 1, createdAt: new Date(),
        supportContact: settings.supportContact ?? undefined, vendorSignupEnabled: false, reason: "Close",
      },
    });
    const create = vi.spyOn(authAdmin, "createVendorUser");
    await expect(registerVendorAccount(signupInput(), meta)).rejects.toMatchObject({ code: "FORBIDDEN", httpStatus: 403 });
    expect(create).not.toHaveBeenCalled();
    expect(turnstile.verify).not.toHaveBeenCalled();
    expect(await db().sellerMembership.count()).toBe(0);
  });

  it("checks Turnstile for the vendor_signup action and the caller's address before any account exists", async () => {
    const create = vi.spyOn(authAdmin, "createVendorUser");
    await expect(registerVendorAccount(signupInput({ turnstileToken: "bad" }), meta)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(create).not.toHaveBeenCalled();
    expect(turnstile.verify).toHaveBeenCalledWith({ token: "bad", expectedAction: "vendor_signup", remoteIp: "203.0.113.7" });
    expect(await db().seller.count({ where: { type: "THIRD_PARTY" } })).toBe(0);
  });

  it("refuses an address a staff member already uses without creating a provider account", async () => {
    const staffEmail = "Staff.Person@Example.test";
    await db().staffMember.create({
      data: { authUserId: randomUUID(), email: staffEmail, displayName: "Staff", role: "SUPPORT" },
    });
    const create = vi.spyOn(authAdmin, "createVendorUser");
    await expect(registerVendorAccount(signupInput({ email: staffEmail.toLowerCase() }), meta))
      .rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(create).not.toHaveBeenCalled();
    expect(await db().sellerMembership.count()).toBe(0);
  });

  it("creates a draft third-party shop and an owner membership, and audits without personal details", async () => {
    const input = signupInput({ displayName: "Amina Beauty" });
    const result = await registerVendorAccount(input, meta);
    expect(result.emailConfirmationRequired).toBe(false);
    const seller = await db().seller.findUniqueOrThrow({ where: { id: result.sellerId }, include: { memberships: true } });
    expect(seller).toMatchObject({
      type: "THIRD_PARTY", status: "DRAFT", isActive: true, isPaused: false, trustedAutoPublish: false,
      commissionBpsOverride: null, onboardingStep: 1, resubmitCount: 0, version: 1, name: "Amina Beauty",
      contactEmail: input.email, slug: null,
    });
    expect(seller.memberships).toHaveLength(1);
    expect(seller.memberships[0]).toMatchObject({
      authUserId: result.authUserId, email: input.email, role: "OWNER", mfaState: "OPTIONAL", isActive: true,
      displayName: "Amina Beauty",
    });
    const events = await db().auditEvent.findMany({ where: { entityId: result.sellerId } });
    expect(events.map((event) => event.action)).toContain("VENDOR_SIGNUP");
    const everything = JSON.stringify(await db().auditEvent.findMany());
    expect(everything).not.toContain(input.email);
    expect(everything).not.toContain("correct horse");
    // The first-party seller is untouched.
    expect(await db().seller.count({ where: { type: "FIRST_PARTY", status: "APPROVED" } })).toBe(1);
  });

  it("answers an address already registered with the same generic refusal", async () => {
    const email = emailFor();
    await registerVendorAccount(signupInput({ email }), meta);
    await expect(registerVendorAccount(signupInput({ email }), meta)).rejects.toMatchObject({
      code: "ACTION_NOT_ALLOWED", message: "This account cannot be registered as a vendor.",
    });
    expect(await db().seller.count({ where: { type: "THIRD_PARTY" } })).toBe(1);
  });

  it("does not refuse an applicant whose address only looks like a staff member's or a seller's to ILIKE", async () => {
    const at = `x${randomUUID().slice(0, 8)}.example.test`;
    await db().staffMember.create({ data: { authUserId: randomUUID(), email: `acb@${at}`, displayName: "Staff", role: "SUPPORT" } });
    expect((await registerVendorAccount(signupInput({ email: `acd@${at}` }), meta)).sellerId).toBeTruthy();
    expect((await registerVendorAccount(signupInput({ email: `a_b@${at}` }), { ...meta, remoteIp: "198.51.100.77" })).sellerId).toBeTruthy();
    expect((await registerVendorAccount(signupInput({ email: `a_d@${at}` }), { ...meta, remoteIp: "198.51.100.78" })).sellerId).toBeTruthy();
    // The address itself, in any case, is still refused before a provider account is made.
    const create = vi.spyOn(authAdmin, "createVendorUser");
    await expect(registerVendorAccount(signupInput({ email: `ACB@${at}` }), { ...meta, remoteIp: "198.51.100.79" }))
      .rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(create).not.toHaveBeenCalled();
  });

  it("does not delete a staff member auth user when signup collides with staff on authUserId", async () => {
    const authUserId = randomUUID();
    await db().staffMember.create({ data: { authUserId, email: "other@example.test", displayName: "Staff", role: "SUPPORT" } });
    const remove = vi.fn(async () => undefined);
    setAdaptersForTests({
      turnstile,
      authAdmin: {
        createVendorUser: async () => ({ authUserId }), revokeUserMfaAndSessions: async () => undefined,
        sendSignupConfirmation: async () => undefined, deleteUnregisteredUser: remove, deleteShopperUser: async () => undefined,
      },
    });
    await expect(registerVendorAccount(signupInput(), meta)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(remove).not.toHaveBeenCalled();
    expect(await db().sellerMembership.count()).toBe(0);
    expect(await db().seller.count({ where: { type: "THIRD_PARTY" } })).toBe(0);
  });

  it("removes a fresh provider user when a concurrent email race rolls back the signup transaction, and fails closed on lookup error", async () => {
    const existingEmail = emailFor();
    await db().staffMember.create({ data: { authUserId: randomUUID(), email: existingEmail, displayName: "Staff", role: "SUPPORT" } });
    const freshAuthId = randomUUID();
    const remove = vi.fn(async () => undefined);
    setAdaptersForTests({
      turnstile,
      authAdmin: {
        createVendorUser: async () => ({ authUserId: freshAuthId }), revokeUserMfaAndSessions: async () => undefined,
        sendSignupConfirmation: async () => undefined, deleteUnregisteredUser: remove, deleteShopperUser: async () => undefined,
      },
    });
    // Bypass the pre-check via a race between check and transaction: mock the pre-check miss on first staffMember.findFirst.
    const spy = vi.spyOn(db().staffMember, "findFirst").mockResolvedValueOnce(null);
    try {
      await expect(registerVendorAccount(signupInput({ email: existingEmail }), meta)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
      expect(remove).toHaveBeenCalledWith(freshAuthId);
    } finally {
      spy.mockRestore();
    }

    // Transient DB error in compensation lookup fails closed: provider user is NOT deleted.
    remove.mockClear();
    const fresh2 = randomUUID();
    setAdaptersForTests({
      turnstile,
      authAdmin: {
        createVendorUser: async () => ({ authUserId: fresh2 }), revokeUserMfaAndSessions: async () => undefined,
        sendSignupConfirmation: async () => undefined, deleteUnregisteredUser: remove, deleteShopperUser: async () => undefined,
      },
    });
    const spy2 = vi.spyOn(db().staffMember, "findFirst").mockResolvedValueOnce(null);
    // The first look-up is the check before a provider user exists; the second is the one after the shop was not saved.
    const lookupSpy = vi.spyOn(db().sellerMembership, "findFirst").mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("connection lost"));
    try {
      await expect(registerVendorAccount(signupInput({ email: existingEmail }), meta)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
      expect(remove).not.toHaveBeenCalled();
    } finally {
      expect(lookupSpy).toHaveBeenCalledTimes(2);
      lookupSpy.mockRestore();
      spy2.mockRestore();
    }
  });

  it("limits attempts per address and per e-mail", async () => {
    startFreshRateLimitWindow(1800);
    for (let i = 0; i < 5; i++) await registerVendorAccount(signupInput(), meta);
    await expect(registerVendorAccount(signupInput(), meta)).rejects.toMatchObject({ httpStatus: 429 });
    const sameEmail = emailFor();
    for (let i = 0; i < 5; i++) {
      await registerVendorAccount(signupInput({ email: sameEmail }), { ...meta, remoteIp: `198.51.100.${i}` }).catch(() => undefined);
    }
    await expect(registerVendorAccount(signupInput({ email: sameEmail }), { ...meta, remoteIp: "198.51.100.99" }))
      .rejects.toMatchObject({ httpStatus: 429 });
  });
});

describe("onboarding draft", () => {
  it("starts empty and exposes no personal data", async () => {
    const { ctx } = await newVendor();
    const state = await getVendorOnboarding(ctx);
    expect(state).toMatchObject({
      status: "DRAFT", onboardingStep: 1, resubmitCount: 0, version: 1, shopName: "Amina Beauty", slug: null,
      entityType: null, contactPhoneMasked: null, businessTinMasked: null, payout: null, dispatch: null,
      logoUploadId: null, bannerUploadId: null, agreement: null, documents: [], reviewNote: null,
    });
    expect(state.readiness.complete).toBe(false);
    expect(state.readiness.missing).toEqual(expect.arrayContaining(["slug", "entityType", "contactPhone", "dispatch", "payout"]));
  });

  it("encrypts phone, TIN and payout number, returns only masked reads and keeps them out of audit", async () => {
    const { ctx, sellerId } = await newVendor();
    const state = await save(ctx, draftPatch, 3);
    const row = await db().seller.findUniqueOrThrow({ where: { id: sellerId } });
    for (const sealed of [row.contactPhoneEncrypted, row.businessTinEncrypted, row.payoutDestinationEncrypted]) {
      expect(sealed).toMatch(/^v1\./);
    }
    expect(decryptField(row.contactPhoneEncrypted!)).toBe("+250788123456");
    expect(decryptField(row.businessTinEncrypted!)).toBe("123456789");
    expect(decryptField(row.payoutDestinationEncrypted!)).toBe("+250788123457");
    expect(row).toMatchObject({
      contactPhoneMasked: "+250 7•• ••• 456", payoutDestinationMasked: "+250 7•• ••• 457", payoutMethod: "MTN_MOMO_RWA",
      payoutAccountHolderName: "Amina Uwase", slug: "amina-beauty", entityType: "REGISTERED_BUSINESS", onboardingStep: 3,
      payoutDestinationVerifiedAt: null,
    });
    expect(state).toMatchObject({
      contactPhoneMasked: "+250 7•• ••• 456", businessTinMasked: "•••••6789",
      payout: { method: "MTN_MOMO_RWA", destinationMasked: "+250 7•• ••• 457", accountHolderName: "Amina Uwase" },
      dispatch: { label: "Amina studio", lat: -1.95, lng: 30.1, hours: HOURS_PRESETS.MON_SAT.hours }, version: 2, onboardingStep: 3,
    });
    const serialized = JSON.stringify(state);
    for (const secret of ["0788", "788123456", "788123457", "123456789", "v1.", row.contactPhoneEncrypted!, row.businessTinEncrypted!]) {
      expect(serialized).not.toContain(secret);
    }
    const trail = JSON.stringify(await db().auditEvent.findMany()) + JSON.stringify(await db().idempotencyRecord.findMany());
    for (const secret of ["788123456", "788123457", "123456789", "Amina Uwase"]) expect(trail).not.toContain(secret);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_ONBOARDING_DRAFT_SAVED" } })).toBe(1);
  });

  it("bumps the payout version only when the payout changes, and clears optional fields", async () => {
    const { ctx, sellerId } = await newVendor();
    await save(ctx, draftPatch);
    await save(ctx, { shopName: "Amina Beauty Studio", bio: null, businessTin: null });
    let row = await db().seller.findUniqueOrThrow({ where: { id: sellerId } });
    expect(row).toMatchObject({ name: "Amina Beauty Studio", bio: null, businessTinEncrypted: null, payoutDestinationVersion: 2 });
    await save(ctx, { payout: { ...draftPatch.payout, destination: "0788 123 999" } });
    row = await db().seller.findUniqueOrThrow({ where: { id: sellerId } });
    expect(row.payoutDestinationVersion).toBe(3);
    expect(row.payoutAccountUpdatedAt).not.toBeNull();
  });

  it("guards writes with the version and replays an idempotent save", async () => {
    const { ctx } = await newVendor();
    const input = vendorOnboardingDraftInput.parse({ expectedVersion: 1, onboardingStep: 2, shopName: "Amina Two" });
    const key = tokenKey();
    const first = await saveVendorOnboardingDraft(ctx, input, key, null);
    const replay = await saveVendorOnboardingDraft(ctx, input, key, null);
    expect(replay.version).toBe(first.version);
    expect(first.version).toBe(2);
    await expect(saveVendorOnboardingDraft(ctx, { ...input, shopName: "Different" }, key, null))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(saveVendorOnboardingDraft(ctx, input, tokenKey(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect((await getVendorOnboarding(ctx)).version).toBe(2);
  });

  it("allocates distinct links concurrently and keeps the chosen suffix on repeat saves", async () => {
    const a = await newVendor();
    const b = await newVendor();
    const shopName = "Taken Name";
    const shops = await Promise.all([a, b].map(vendor => save(vendor.ctx, { shopName }, 3)));
    expect(shops.map(shop => shop.slug).sort()).toEqual(["taken-name", expect.stringMatching(/^taken-name-[0-9a-f]{8}$/)]);
    for (const [index, vendor] of [a, b].entries()) {
      expect(await save(vendor.ctx, { shopName }, 1)).toMatchObject({ onboardingStep: 3, slug: shops[index]!.slug });
    }
    expect(await save(a.ctx, { shopName: "New Name", autosave: true })).toMatchObject({ slug: "new-name" });
    expect(await save(a.ctx, { bio: "New bio" })).toMatchObject({ slug: "new-name" });
    expect(await save(b.ctx, { shopName: "Admin" })).toMatchObject({ slug: "admin-shop" });
  });

  it("refuses edits once the application is waiting for review", async () => {
    const { ctx, sellerId } = await newVendor();
    await db().seller.update({ where: { id: sellerId }, data: { status: "PENDING_APPROVAL" } });
    await expect(save(ctx, { shopName: "Sneaky" })).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });

  it("shows the review note only after a rejection", async () => {
    const { ctx, sellerId } = await newVendor();
    await db().seller.update({ where: { id: sellerId }, data: { reviewNote: "Add a clearer TIN certificate." } });
    expect((await getVendorOnboarding(ctx)).reviewNote).toBeNull();
    await db().seller.update({ where: { id: sellerId }, data: { status: "REJECTED" } });
    expect((await getVendorOnboarding(ctx)).reviewNote).toBe("Add a clearer TIN certificate.");
  });
});

describe("shop branding uploads", () => {
  const intent = (ctx: VendorContext, over: Record<string, unknown> = {}) =>
    createVendorBrandingIntent(ctx, { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: 500, ...over } as never, tokenKey(), null);

  it("takes an upload end to end into a private branding key and attaches it by id", async () => {
    const { ctx, sellerId, authUserId } = await newVendor();
    const bytes = await png();
    const created = await createVendorBrandingIntent(
      ctx, { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: bytes.length }, tokenKey(), null,
    );
    expect(created.uploadUrl).toContain(`/api/v1/vendor/media/${created.uploadId}/content`);
    expect(await db().mediaUpload.findUniqueOrThrow({ where: { id: created.uploadId } })).toMatchObject({
      purpose: "SHOP_BRANDING", sellerId, createdByAuthUserId: authUserId, createdByStaffId: null, state: "INTENT",
      stagingKey: `staging/${created.uploadId}`,
    });
    await receiveVendorBrandingContent(ctx, created.uploadId, "image/png", bytes);
    const done = await finalizeVendorBranding(ctx, created.uploadId, "Amina logo", null);
    expect(done).toMatchObject({ uploadId: created.uploadId, state: "FINALIZED", rejectReason: null });
    expect(done.width).toBeLessThanOrEqual(1600);
    const upload = await db().mediaUpload.findUniqueOrThrow({ where: { id: created.uploadId } });
    expect(upload).toMatchObject({ state: "FINALIZED", storageKey: `branding/${created.uploadId}.webp`, alt: "Amina logo" });
    const storage = mediaStorage();
    expect((await sharp((await storage.readPrivate(upload.storageKey!))!).metadata()).format).toBe("webp");
    expect(await (storage as LocalMediaStorage).isPublic(upload.storageKey!)).toBe(false);
    expect(await storage.readStaging(upload.stagingKey)).toBeNull();
    expect(await finalizeVendorBranding(ctx, created.uploadId, "Amina logo", null)).toEqual(done);
    // Branding never goes through the product photo route.
    expect(await readProductMedia(upload.storageKey!)).toBeNull();

    const state = await save(ctx, { logoUploadId: created.uploadId });
    expect(state.logoUploadId).toBe(created.uploadId);
    expect((await db().seller.findUniqueOrThrow({ where: { id: sellerId } })).logoStorageKey).toBe(upload.storageKey);
    expect((await save(ctx, { logoUploadId: null })).logoUploadId).toBeNull();
  });

  it("rejects non-images, SVG and tiny files without writing a private key", async () => {
    const { ctx } = await newVendor();
    for (const [mime, bytes] of [
      ["image/png", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")], ["image/png", await png(100, 100)],
      ["image/jpeg", await png()],
    ] as const) {
      const created = await createVendorBrandingIntent(ctx, { purpose: "SHOP_BRANDING", mimeType: mime, sizeBytes: bytes.length }, tokenKey(), null);
      await receiveVendorBrandingContent(ctx, created.uploadId, mime, bytes);
      expect(await finalizeVendorBranding(ctx, created.uploadId, "", null)).toMatchObject({ state: "REJECTED" });
      expect((await db().mediaUpload.findUniqueOrThrow({ where: { id: created.uploadId } })).storageKey).toBeNull();
    }
    await expect(intent(ctx, { sizeBytes: 10_000_001 })).rejects.toMatchObject({ httpStatus: 422 });
  });

  it("hides another vendor's upload and refuses to attach someone else's, an unfinished or a non-branding one", async () => {
    const a = await newVendor();
    const b = await newVendor();
    const bytes = await png();
    const mine = await createVendorBrandingIntent(a.ctx, { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: bytes.length }, tokenKey(), null);
    await expect(receiveVendorBrandingContent(b.ctx, mine.uploadId, "image/png", bytes)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(finalizeVendorBranding(b.ctx, mine.uploadId, "", null)).rejects.toMatchObject({ httpStatus: 404 });
    await receiveVendorBrandingContent(a.ctx, mine.uploadId, "image/png", bytes);
    await finalizeVendorBranding(a.ctx, mine.uploadId, "", null);
    await expect(save(b.ctx, { logoUploadId: mine.uploadId })).rejects.toMatchObject({ httpStatus: 422 });
    const pending = await createVendorBrandingIntent(a.ctx, { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: 10 }, tokenKey(), null);
    await expect(save(a.ctx, { logoUploadId: pending.uploadId })).rejects.toMatchObject({ httpStatus: 422 });
    const evidence = await db().mediaUpload.create({
      data: {
        purpose: "VENDOR_KYC", declaredMimeType: "image/png", declaredBytes: 10, stagingKey: `staging/${randomUUID()}`, state: "FINALIZED",
        storageKey: `evidence/${randomUUID()}.webp`, createdByAuthUserId: a.authUserId, sellerId: a.sellerId, expiresAt: new Date(Date.now() + 1000),
      },
    });
    await expect(save(a.ctx, { bannerUploadId: evidence.id })).rejects.toMatchObject({ httpStatus: 422 });
    await expect(save(a.ctx, { logoUploadId: randomUUID() })).rejects.toMatchObject({ httpStatus: 422 });
    expect((await db().seller.findUniqueOrThrow({ where: { id: a.sellerId } })).logoStorageKey).toBeNull();
  });
});

describe("step-up and submission", () => {
  it("binds the onboarding challenge to the shop and its current version and mails the code without returning it", async () => {
    const { ctx, sellerId } = await newVendor();
    const result = await issueVendorOnboardingStepUp(ctx, { action: "VENDOR_ONBOARDING_SUBMIT" });
    // sendJobId is for the server only; the route test below shows it never reaches a response.
    expect(Object.keys(result).sort()).toEqual(["challengeId", "expiresAt", "sendJobId"]);
    expect(await db().stepUpChallenge.findUniqueOrThrow({ where: { id: result.challengeId } })).toMatchObject({
      sellerId, actorAuthUserId: ctx.authUserId, action: "VENDOR_ONBOARDING_SUBMIT", resourceId: sellerId, expectedVersion: 1,
    });
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_STEP_UP_OTP", sellerId } })).toBe(1);
  });

  it("names every missing part and spends no code on an incomplete application", async () => {
    const { ctx } = await newVendor();
    const input = await submitInput(ctx);
    const error = await submitVendorOnboarding(ctx, input, randomUUID(), meta).catch((e) => e);
    expect(error).toMatchObject({ code: "VALIDATION_ERROR", httpStatus: 422 });
    expect(error.fieldErrors.map((f: { field: string }) => f.field)).toEqual(
      expect.arrayContaining(["slug", "entityType", "contactPhone", "dispatch", "payout"]),
    );
    expect((await db().stepUpChallenge.findFirstOrThrow()).attempts).toBe(0);
    expect((await db().seller.findUniqueOrThrow({ where: { id: ctx.sellerId } })).status).toBe("DRAFT");
    expect(turnstile.verify).not.toHaveBeenCalledWith(expect.objectContaining({ expectedAction: "vendor_onboarding" }));
  });

  it("requires the right documents for each kind of seller, counting only reviewed ones", async () => {
    const business = await readyVendor();
    // The runtime role cannot delete identity documents, so the fixture is trimmed as the table owner.
    await ownerQuery("DELETE FROM commerce.seller_kyc_documents WHERE seller_id = $1 AND doc_type = 'TIN_CERTIFICATE'", [business.sellerId]);
    await kycDoc(business.sellerId, business.authUserId, "TIN_CERTIFICATE", "REJECTED");
    await kycDoc(business.sellerId, business.authUserId, "TIN_CERTIFICATE", "QUARANTINED");
    await kycDoc(business.sellerId, business.authUserId, "TIN_CERTIFICATE", "SUPERSEDED");
    await kycDoc(business.sellerId, business.authUserId, "NATIONAL_ID");
    const error = await submitVendorOnboarding(business.ctx, await submitInput(business.ctx), randomUUID(), meta).catch((e) => e);
    expect(error.fieldErrors).toEqual([expect.objectContaining({ field: "documents.TIN_CERTIFICATE" })]);

    const person = await readyVendor({ entity: "INDIVIDUAL", patch: { shopName: "Solo Seller", businessTin: null } });
    await ownerQuery("DELETE FROM commerce.seller_kyc_documents WHERE seller_id = $1", [person.sellerId]);
    const missing = await submitVendorOnboarding(person.ctx, await submitInput(person.ctx), randomUUID(), meta).catch((e) => e);
    expect(missing.fieldErrors).toEqual([expect.objectContaining({ field: "documents.IDENTITY" })]);
    await kycDoc(person.sellerId, person.authUserId, "PASSPORT");
    advanceSeconds(61);
    expect((await submitVendorOnboarding(person.ctx, await submitInput(person.ctx), randomUUID(), meta)).status).toBe("PENDING_APPROVAL");
  });

  it("requires a TIN for a registered business", async () => {
    const vendor = await readyVendor({ patch: { businessTin: null } });
    const error = await submitVendorOnboarding(vendor.ctx, await submitInput(vendor.ctx), randomUUID(), meta).catch((e) => e);
    expect(error.fieldErrors).toEqual([expect.objectContaining({ field: "businessTin" })]);
  });

  it("refuses a dispatch pin outside the active coverage before spending a code", async () => {
    const vendor = await readyVendor({ patch: { dispatch: { label: "Far", addressText: "Huye town, Southern Province", lat: -2.6, lng: 29.74, hours: HOURS_PRESETS.MON_SAT.hours } } });
    const error = await submitVendorOnboarding(vendor.ctx, await submitInput(vendor.ctx), randomUUID(), meta).catch((e) => e);
    expect(error).toMatchObject({ code: "OUTSIDE_COVERAGE", httpStatus: 422 });
    expect((await db().stepUpChallenge.findFirstOrThrow()).attempts).toBe(0);
    expect(await db().dispatchLocation.count({ where: { sellerId: vendor.sellerId } })).toBe(0);
  });

  it("checks Turnstile for vendor_onboarding before the code is tried", async () => {
    const vendor = await readyVendor();
    const input = await submitInput(vendor.ctx, { turnstileToken: "bad" });
    await expect(submitVendorOnboarding(vendor.ctx, input, randomUUID(), meta)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(turnstile.verify).toHaveBeenCalledWith({ token: "bad", expectedAction: "vendor_onboarding", remoteIp: "203.0.113.7" });
    expect((await db().stepUpChallenge.findFirstOrThrow()).attempts).toBe(0);
  });

  it("submits for review: moves to pending, records the agreement, creates the one dispatch location and queues the e-mail", async () => {
    const vendor = await readyVendor();
    const input = await submitInput(vendor.ctx);
    const state = await submitVendorOnboarding(vendor.ctx, input, randomUUID(), meta);
    expect(state).toMatchObject({
      status: "PENDING_APPROVAL", resubmitCount: 0, onboardingStep: 4, agreement: { version: AGREEMENT_VERSION },
    });
    expect(state.lastSubmittedAt).not.toBeNull();
    const seller = await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
    expect(seller).toMatchObject({
      status: "PENDING_APPROVAL", agreementVersion: "2026-12-v1", agreementAcceptedByAuthUserId: vendor.authUserId,
      isPaused: false, trustedAutoPublish: false, commissionBpsOverride: null, reviewedByStaffId: null,
    });
    expect(seller.agreementAcceptedAt).not.toBeNull();
    expect(seller.lastSubmittedAt).not.toBeNull();
    const locations = await db().dispatchLocation.findMany({ where: { sellerId: vendor.sellerId } });
    expect(locations).toHaveLength(1);
    expect(locations[0]).toMatchObject({
      label: "Amina studio", approvalState: "PROPOSED", isActive: true, dataOrigin: "VERIFIED",
      addressText: "KG 11 Ave, Remera, Kigali",
    });
    expect(Number(locations[0]!.lat)).toBeCloseTo(-1.95, 5);
    expect(Number(locations[0]!.lng)).toBeCloseTo(30.1, 5);
    const note = await db().vendorNotification.findFirstOrThrow({ where: { eventType: "VENDOR_ONBOARDING_SUBMITTED" } });
    expect(note).toMatchObject({ sellerId: vendor.sellerId, recipientEmail: vendor.ctx.email, state: "QUEUED" });
    expect(await db().outboxJob.count({ where: { type: "VENDOR_NOTIFICATION_SEND", entityId: note.id } })).toBe(1);
    expect((await db().stepUpChallenge.findUniqueOrThrow({ where: { id: input.challengeId } })).consumedAt).not.toBeNull();
    expect(turnstile.verify).toHaveBeenCalledWith(expect.objectContaining({ expectedAction: "vendor_onboarding" }));
    const trail = JSON.stringify(await db().auditEvent.findMany());
    expect(trail).toContain("VENDOR_ONBOARDING_SUBMITTED");
    for (const secret of ["788123456", "788123457", "123456789", vendor.ctx.email]) expect(trail).not.toContain(secret);
    await expect(submitVendorOnboarding(vendor.ctx, input, randomUUID(), meta)).rejects.toMatchObject({ httpStatus: expect.any(Number) });
  });

  it("denies a wrong code, counts the attempt and leaves the application as a draft", async () => {
    const vendor = await readyVendor();
    const input = await submitInput(vendor.ctx);
    const wrong = input.otp === "000000" ? "111111" : "000000";
    await expect(submitVendorOnboarding(vendor.ctx, { ...input, otp: wrong }, randomUUID(), meta)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect((await db().stepUpChallenge.findUniqueOrThrow({ where: { id: input.challengeId } })).attempts).toBe(1);
    expect((await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } })).status).toBe("DRAFT");
    expect(await db().dispatchLocation.count({ where: { sellerId: vendor.sellerId } })).toBe(0);
  });

  it("rejects a code issued before the draft changed", async () => {
    const vendor = await readyVendor();
    const input = await submitInput(vendor.ctx);
    await save(vendor.ctx, { bio: "Changed after the code was sent." }, 4);
    const seller = await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
    await expect(submitVendorOnboarding(vendor.ctx, input, randomUUID(), meta)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(submitVendorOnboarding(vendor.ctx, { ...input, expectedVersion: seller.version }, randomUUID(), meta))
      .rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect((await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } })).status).toBe("DRAFT");
  });

  it("lets only one of two simultaneous submissions through", async () => {
    const vendor = await readyVendor();
    const input = await submitInput(vendor.ctx);
    const results = await Promise.allSettled([
      submitVendorOnboarding(vendor.ctx, input, randomUUID(), meta),
      submitVendorOnboarding(vendor.ctx, input, randomUUID(), meta),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_ONBOARDING_SUBMITTED" } })).toBe(1);
    expect(await db().dispatchLocation.count({ where: { sellerId: vendor.sellerId } })).toBe(1);
  });

  it("resubmits after a rejection, counting it and updating the same dispatch location", async () => {
    const vendor = await readyVendor();
    await submitVendorOnboarding(vendor.ctx, await submitInput(vendor.ctx), randomUUID(), meta);
    await db().seller.update({ where: { id: vendor.sellerId }, data: { status: "REJECTED", reviewNote: "Fix the pin." } });
    const ctx = await contextFor(vendor.authUserId);
    await save(ctx, { dispatch: { label: "Moved studio", addressText: "KN 5 Rd, Nyarugenge, Kigali", lat: -1.97, lng: 30.06, hours: HOURS_PRESETS.MON_SAT.hours } }, 4);
    advanceSeconds(61);
    const state = await submitVendorOnboarding(ctx, await submitInput(ctx), randomUUID(), meta);
    expect(state).toMatchObject({ status: "PENDING_APPROVAL", resubmitCount: 1 });
    const locations = await db().dispatchLocation.findMany({ where: { sellerId: vendor.sellerId } });
    expect(locations).toHaveLength(1);
    expect(locations[0]).toMatchObject({ label: "Moved studio", approvalState: "PROPOSED", isActive: true });
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_ONBOARDING_SUBMITTED" } })).toBe(2);
  });

  it("does not accept a second submission while waiting for review", async () => {
    const vendor = await readyVendor();
    await submitVendorOnboarding(vendor.ctx, await submitInput(vendor.ctx), randomUUID(), meta);
    const pending = await contextFor(vendor.authUserId);
    advanceSeconds(61);
    await expect(issueVendorOnboardingStepUp(pending, { action: "VENDOR_ONBOARDING_SUBMIT" })).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });
});

describe("HTTP routes", () => {
  it("signs a vendor up and, in test authentication only, starts the session cookie", async () => {
    const email = emailFor();
    const body = { email, password: "correct horse 9 staple", displayName: "Amina Beauty", turnstileToken: "test-pass" };
    const response = await call(signupRoute.POST, "POST", "/vendor/signup", { body, key: null });
    expect(response.status).toBe(201);
    expect(response.body).toEqual({ status: "DRAFT", emailConfirmationRequired: false });
    const membership = await db().sellerMembership.findFirstOrThrow({ where: { email } });
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(decodeURIComponent(cookie)).toContain(`bb_test_vendor=${membership.authUserId}:aal1`);
    expect(cookie.toLowerCase()).toContain("httponly");
    const state = await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { cookie: `bb_test_vendor=${membership.authUserId}:aal1` });
    expect(state.status).toBe(200);
    expect(state.body).toMatchObject({ status: "DRAFT", shopName: "Amina Beauty" });
    expect(state.headers.get("cache-control")).toContain("no-store");
  });

  it("rejects cross-site signups, unknown fields and a bad Turnstile token", async () => {
    const body = { email: emailFor(), password: "correct horse 9 staple", displayName: "Amina", turnstileToken: "test-pass" };
    expect((await call(signupRoute.POST, "POST", "/vendor/signup", { body, origin: false })).status).toBe(403);
    expect((await call(signupRoute.POST, "POST", "/vendor/signup", { body: { ...body, status: "APPROVED" } })).status).toBe(422);
    expect((await call(signupRoute.POST, "POST", "/vendor/signup", { body: { ...body, turnstileToken: "no" } })).status).toBe(403);
    expect(await db().sellerMembership.count()).toBe(0);
  });

  it("answers signed-out callers with 401 and staff identities with no vendor access", async () => {
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding")).status).toBe(401);
    const staff = await db().staffMember.create({ data: { authUserId: randomUUID(), email: "ops@example.test", displayName: "Ops", role: "ADMIN" } });
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { staff: `${staff.authUserId}:aal2` })).status).toBe(401);
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: `${staff.authUserId}:aal2` })).status).toBe(403);
  });

  it("refuses mass assignment and ignores any seller id in the URL, header or body", async () => {
    const a = await newVendor();
    const b = await newVendor();
    const before = await db().seller.findMany({ orderBy: { createdAt: "asc" } });
    const vendor = `${a.authUserId}:aal1`;
    for (const extra of [
      { status: "APPROVED" }, { commissionBpsOverride: 0 }, { trustedAutoPublish: true }, { isPaused: false }, { sellerId: b.sellerId },
      { type: "FIRST_PARTY" }, { reviewNote: "approved" },
    ]) {
      const response = await call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", {
        vendor, body: { expectedVersion: 1, onboardingStep: 1, shopName: "Hacked", ...extra },
      });
      expect(response.status, JSON.stringify(extra)).toBe(422);
    }
    expect(await db().seller.findMany({ orderBy: { createdAt: "asc" } })).toEqual(before);

    const ok = await call(onboardingRoute.PUT, "PUT", `/vendor/onboarding?sellerId=${b.sellerId}`, {
      vendor, headers: { "x-seller-id": b.sellerId }, body: { expectedVersion: 1, onboardingStep: 1, shopName: "Only Mine" },
    });
    expect(ok.status).toBe(200);
    expect((await db().seller.findUniqueOrThrow({ where: { id: a.sellerId } })).name).toBe("Only Mine");
    expect((await db().seller.findUniqueOrThrow({ where: { id: b.sellerId } })).name).toBe("Amina Beauty");
    const read = await call(onboardingRoute.GET, "GET", `/vendor/onboarding?sellerId=${b.sellerId}`, { vendor });
    expect(read.body.shopName).toBe("Only Mine");
  });

  it("requires the idempotency key and a same-origin request on every write", async () => {
    const { authUserId } = await newVendor();
    const vendor = `${authUserId}:aal1`;
    const body = { expectedVersion: 1, onboardingStep: 1, shopName: "Mine Two" };
    expect((await call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", { vendor, body, key: null })).status).toBe(400);
    expect((await call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", { vendor, body, origin: false })).status).toBe(403);
    expect((await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor, body: { action: "VENDOR_ONBOARDING_SUBMIT" }, origin: false })).status).toBe(403);
    expect((await call(mfaRoute.POST, "POST", "/vendor/mfa", { vendor, body: {}, origin: false })).status).toBe(403);
  });

  it("keeps KYC documents and branding uploads inside their own shop", async () => {
    const a = await newVendor();
    const b = await newVendor();
    const A = `${a.authUserId}:aal1`;
    const B = `${b.authUserId}:aal1`;
    const bytes = await png();
    const kyc = await call(kycIntents.POST, "POST", "/vendor/kyc/upload-intents", {
      vendor: A, body: { docType: "PASSPORT", mimeType: "image/png", sizeBytes: bytes.length },
    });
    expect(kyc.status).toBe(200);
    const docId = kyc.body.docId as string;
    expect(kyc.body.uploadUrl).toContain(`/api/v1/vendor/kyc/${docId}/content`);
    const params = { docId };
    const stolen = { vendor: B, params, raw: bytes, contentType: "image/png" };
    expect((await call(kycContent.PUT, "PUT", `/vendor/kyc/${docId}/content`, stolen)).status).toBe(404);
    expect((await call(kycFinalize.POST, "POST", `/vendor/kyc/${docId}/finalize`, { vendor: B, params, body: {} })).status).toBe(404);
    expect((await call(kycContent.PUT, "PUT", `/vendor/kyc/${docId}/content`, { ...stolen, vendor: A })).status).toBe(200);
    const finalized = await call(kycFinalize.POST, "POST", `/vendor/kyc/${docId}/finalize`, { vendor: A, params, body: {} });
    expect(finalized.status).toBe(200);
    expect(finalized.body).toEqual({ docId, docType: "PASSPORT", status: "REVIEW_READY", artifactPages: 1 });
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: A })).body.documents).toEqual([
      { docId, docType: "PASSPORT", status: "REVIEW_READY", artifactPages: 1, rejectionReason: null },
    ]);
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: B })).body.documents).toEqual([]);

    const media = await call(mediaIntents.POST, "POST", "/vendor/media/upload-intents", {
      vendor: A, body: { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: bytes.length },
    });
    expect(media.status).toBe(200);
    const uploadId = media.body.uploadId as string;
    expect(media.body.uploadUrl).toContain(`/api/v1/vendor/media/${uploadId}/content`);
    const mp = { uploadId };
    expect((await call(mediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, { vendor: B, params: mp, raw: bytes, contentType: "image/png" })).status).toBe(404);
    expect((await call(mediaFinalize.POST, "POST", `/vendor/media/${uploadId}/finalize`, { vendor: B, params: mp, body: { alt: "x" } })).status).toBe(404);
    expect((await call(mediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, { vendor: A, params: mp, raw: bytes, contentType: "image/png" })).status).toBe(200);
    const fin = await call(mediaFinalize.POST, "POST", `/vendor/media/${uploadId}/finalize`, { vendor: A, params: mp, body: { alt: "Logo" } });
    expect(fin.body).toMatchObject({ uploadId, state: "FINALIZED", rejectReason: null });
    expect(Object.keys(fin.body)).not.toContain("storageKey");
    // Not a uuid, or not theirs, looks the same as missing.
    expect((await call(mediaFinalize.POST, "POST", "/vendor/media/not-a-uuid/finalize", { vendor: A, params: { uploadId: "not-a-uuid" }, body: { alt: "" } })).status).toBe(404);
    // A staff-made upload is invisible to vendors.
    const staffUpload = await db().mediaUpload.create({
      data: {
        purpose: "PRODUCT_PHOTO", declaredMimeType: "image/png", declaredBytes: 10, stagingKey: `staging/${randomUUID()}`,
        createdByStaffId: (await db().staffMember.create({ data: { authUserId: randomUUID(), email: "ed@example.test", displayName: "Ed", role: "ADMIN" } })).id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    expect((await call(mediaFinalize.POST, "POST", `/vendor/media/${staffUpload.id}/finalize`, { vendor: A, params: { uploadId: staffUpload.id }, body: { alt: "" } })).status).toBe(404);
  });

  it("walks a vendor through step-up, MFA status and submission over HTTP", async () => {
    const vendor = await readyVendor();
    const aal1 = `${vendor.authUserId}:aal1`;
    const aal2 = `${vendor.authUserId}:aal2`;
    const mfa = await call(mfaRoute.GET, "GET", "/vendor/mfa", { vendor: aal1 });
    expect(mfa.body).toEqual({ mfaState: "OPTIONAL", sessionVerified: false });
    expect((await call(mfaRoute.POST, "POST", "/vendor/mfa", { vendor: aal1, body: {} })).status).toBe(403);
    expect((await call(mfaRoute.POST, "POST", "/vendor/mfa", { vendor: aal2, body: {} })).body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    expect((await call(mfaRoute.GET, "GET", "/vendor/mfa", { vendor: aal1 })).status).toBe(403);

    const issued = await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: aal2, body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
    expect(issued.status).toBe(200);
    expect(Object.keys(issued.body).sort()).toEqual(["challengeId", "expiresAt"]);
    expect((await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: aal2, body: { action: "PAYOUT_UPDATE" } })).status).toBe(422);
    const message = await db().vendorNotification.findFirstOrThrow({ where: { eventType: "VENDOR_STEP_UP_OTP" } });
    const otp = decryptField((message.payload as { encryptedOtp: string }).encryptedOtp);
    const seller = await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
    const body = {
      expectedVersion: seller.version, challengeId: issued.body.challengeId, otp, turnstileToken: "test-pass",
      agreementVersion: AGREEMENT_VERSION, agreementAccepted: true,
    };
    for (const extra of [{ proof: "x" }, { status: "APPROVED" }, { sellerId: randomUUID() }]) {
      expect((await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", { vendor: aal2, body: { ...body, ...extra } })).status).toBe(422);
    }
    expect((await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", { vendor: aal2, body, key: null })).status).toBe(400);
    const path = "/vendor/onboarding/submit";
    expect.soft(await call(submitRoute.POST, "POST", path, { body })).toMatchObject({ status: 401, body: { reason: "SESSION_ENDED" } });
    expect.soft(await call(submitRoute.POST, "POST", path, { vendor: aal2, body: { ...body, otp: otp === "123456" ? "654321" : "123456" } }))
      .toMatchObject({ status: 401, body: { reason: "PROOF_REJECTED" } });
    const submitKey = `submit-${randomUUID()}`;
    turnstile.verify.mockClear();
    const submitted = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", { vendor: aal2, body, key: submitKey });
    expect(submitted.status).toBe(200);
    expect(submitted.body).toMatchObject({ status: "PENDING_APPROVAL" });
    // Retry after dropped response with the same Idempotency-Key and a refreshed Turnstile token replays 200 without re-invoking Turnstile or burning OTP.
    const replayed = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", {
      vendor: aal2, body: { ...body, turnstileToken: "test-pass-refreshed" }, key: submitKey,
    });
    expect(replayed.status).toBe(200);
    expect(replayed.body).toEqual(submitted.body);
    expect(turnstile.verify).toHaveBeenCalledTimes(1);
    // Same Idempotency-Key with a different semantic payload conflicts (409), while a fresh key on an already pending seller returns 409 ACTION_NOT_ALLOWED.
    const conflict = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", {
      vendor: aal2, body: { ...body, expectedVersion: seller.version + 1 }, key: submitKey,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    const challengeConflict = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", {
      vendor: aal2, body: { ...body, challengeId: randomUUID() }, key: submitKey,
    });
    expect(challengeConflict.status).toBe(409);
    expect(challengeConflict.body).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    const freshAfterSubmit = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", { vendor: aal2, body });
    expect(freshAfterSubmit.status).toBe(409);
    expect(freshAfterSubmit.body).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    // Waiting for review: read-only.
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: aal2 })).body.status).toBe("PENDING_APPROVAL");
    expect((await call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", { vendor: aal2, body: { expectedVersion: 99, onboardingStep: 1, shopName: "Nope" } })).status).toBe(403);
    expect((await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: aal2, body: { action: "VENDOR_ONBOARDING_SUBMIT" } })).status).toBe(403);
  });

  it("locks the code after five wrong attempts and never reveals it", async () => {
    startFreshRateLimitWindow(3600);
    const vendor = await readyVendor();
    const aal1 = `${vendor.authUserId}:aal1`;
    const issued = await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: aal1, body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
    const seller = await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
    const base = {
      expectedVersion: seller.version, challengeId: issued.body.challengeId, turnstileToken: "test-pass",
      agreementVersion: AGREEMENT_VERSION, agreementAccepted: true,
    };
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const wrong = await call(submitRoute.POST, "POST", "/vendor/onboarding/submit", { vendor: aal1, body: { ...base, otp: "000000" } });
      statuses.push(wrong.status);
      expect(JSON.stringify(wrong.body)).not.toMatch(/\b\d{6}\b/);
    }
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401]);
    expect(statuses[5]).toBe(401);
    expect((await db().stepUpChallenge.findFirstOrThrow()).attempts).toBe(5);
  });
});

describe("raw SQL guard", () => {
  it("leaves staff and vendor identity tables disjoint after signups", async () => {
    await newVendor();
    const { rows } = await ownerQuery(
      `SELECT count(*)::int AS n FROM commerce.seller_memberships m JOIN commerce.staff_members s
         ON s.auth_user_id = m.auth_user_id OR lower(s.email) = lower(m.email)`,
    );
    expect(rows[0].n).toBe(0);
  });
});

describe("step-up code delivery", () => {
  const request = (authUserId: string) =>
    call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: `${authUserId}:aal1`, body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
  const codeJob = () => db().outboxJob.findFirstOrThrow({ where: { type: "VENDOR_NOTIFICATION_SEND" } });
  const codeMessage = () => db().vendorNotification.findFirstOrThrow({ where: { eventType: "VENDOR_STEP_UP_OTP" } });

  async function customerMessages(notificationsEnabled: boolean) {
    const settings = await currentSettings();
    await db().settingsVersion.create({
      data: {
        ...settings, id: randomUUID(), version: settings.version + 1, createdAt: new Date(),
        supportContact: settings.supportContact ?? undefined, notificationsEnabled, reason: "Test customer messages",
      },
    });
  }

  it("sends the code straight after the response, without waiting for the scheduler", async () => {
    const vendor = await readyVendor();
    const issued = await request(vendor.authUserId);
    expect(issued.status).toBe(200);
    expect(Object.keys(issued.body).sort()).toEqual(["challengeId", "expiresAt"]);
    // Nothing is sent inside the request itself, and the job is already queued as the retry path.
    expect(email.sent).toHaveLength(0);
    expect((await codeJob()).state).toBe("READY");
    expect(deferred).toHaveLength(1);

    await deferred[0]!();
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]!.text).toMatch(/code is \d{6}/);
    expect(await codeMessage()).toMatchObject({ state: "SENT" });
    expect(await codeJob()).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
    // The scheduler finds nothing left to send.
    await runDueJobs({ batchSize: 10, maxRuntimeMs: 5000 });
    expect(email.sent).toHaveLength(1);
  });

  it("leaves the queued job for the scheduler when the immediate send never runs", async () => {
    const vendor = await readyVendor();
    expect((await request(vendor.authUserId)).status).toBe(200);
    await runDueJobs({ batchSize: 10, maxRuntimeMs: 5000 });
    expect(email.sent).toHaveLength(1);
    // A late nudge for an already sent code sends nothing more.
    await deferred[0]!();
    expect(email.sent).toHaveLength(1);
  });

  it("runs only its own job, not whatever else is waiting", async () => {
    const vendor = await readyVendor();
    await db().outboxJob.create({
      data: { uniqueIntentKey: "other-work", type: "VENDOR_NOTIFICATION_SEND", entityId: randomUUID(), payload: {}, dueAt: new Date(0) },
    });
    expect((await request(vendor.authUserId)).status).toBe(200);
    await deferred[0]!();
    expect(email.sent).toHaveLength(1);
    expect(await db().outboxJob.findUniqueOrThrow({ where: { uniqueIntentKey: "other-work" } })).toMatchObject({ state: "READY", attempts: 0 });
  });

  it.each(["the Customer messages switch is off", "no e-mail provider is set"])(
    "refuses a code, and claims nothing was sent, when %s",
    async (cause) => {
      const vendor = await readyVendor();
      if (cause.startsWith("no")) setAdaptersForTests({ authAdmin, turnstile, email: new DisabledEmailAdapter() });
      else await customerMessages(false);
      const refused = await request(vendor.authUserId);
      expect(refused.status).toBe(503);
      expect(refused.body).toMatchObject({
        code: "PROVIDER_UNAVAILABLE",
        message: "We cannot email you a code at the moment. Nothing was sent. Please try again later or contact BeautyBOX support.",
      });
      expect(await db().stepUpChallenge.count()).toBe(0);
      expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_STEP_UP_OTP" } })).toBe(0);
      expect(await db().outboxJob.count({ where: { type: "VENDOR_NOTIFICATION_SEND" } })).toBe(0);
      expect(deferred).toHaveLength(0);
    },
  );

  it("issues codes again, with no cooldown left over, once messages are back on", async () => {
    const vendor = await readyVendor();
    await customerMessages(false);
    expect((await request(vendor.authUserId)).status).toBe(503);
    await customerMessages(true);
    expect((await request(vendor.authUserId)).status).toBe(200);
  });
});

describe("Seller Agreement publication", () => {
  const published = process.env.SELLER_AGREEMENT_TEST_FILE!;
  afterEach(() => {
    process.env.SELLER_AGREEMENT_TEST_FILE = published;
    resetServerEnvForTests();
  });

  it("refuses to send an application until the agreement text is published, and spends nothing", async () => {
    const vendor = await readyVendor();
    const input = await submitInput(vendor.ctx);
    // A text that exists only for another version: nothing is published for the version applications use.
    process.env.SELLER_AGREEMENT_TEST_FILE = "tests/fixtures/seller-agreement.other-version.json";
    resetServerEnvForTests();
    turnstile.verify.mockClear();

    await expect(submitVendorOnboarding(vendor.ctx, input, tokenKey(), meta)).rejects.toMatchObject({
      code: "PUBLICATION_BLOCKED",
      httpStatus: 409,
      message: "The Seller Agreement is being finalised. Applications open once it is published.",
    });
    expect(turnstile.verify).not.toHaveBeenCalled();
    expect(await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } })).toMatchObject({ status: "DRAFT", agreementVersion: null });
    expect(await db().stepUpChallenge.count({ where: { sellerId: vendor.sellerId, consumedAt: null, attempts: 0 } })).toBe(1);

    // Publishing the text opens the same application, with the same unspent code.
    process.env.SELLER_AGREEMENT_TEST_FILE = published;
    resetServerEnvForTests();
    await expect(submitVendorOnboarding(vendor.ctx, input, tokenKey(), meta)).resolves.toMatchObject({ status: "PENDING_APPROVAL" });
  });
});

describe("finding the code that is already on its way (GET /vendor/step-up/active)", () => {
  const path = "/vendor/step-up/active?action=VENDOR_ONBOARDING_SUBMIT";
  const ask = (vendor: string | undefined, url = path) => call(activeStepUpRoute.GET, "GET", url, { vendor });
  const as = (authUserId: string) => `${authUserId}:aal1`;

  it("rejects both step-up calls for a different seller before creating or sending a code", async () => {
    const vendor = as((await readyVendor()).authUserId);
    const expectedSellerId = randomUUID();
    const before = await db().stepUpChallenge.count();
    const issue = await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor, body: { action: "VENDOR_ONBOARDING_SUBMIT", expectedSellerId } });
    expect.soft(issue).toMatchObject({ status: 409, body: { code: "ACCOUNT_CHANGED" } });
    expect.soft(await ask(vendor, path + "&expectedSellerId=" + expectedSellerId)).toMatchObject({ status: 409, body: { code: "ACCOUNT_CHANGED" } });
    expect(await db().stepUpChallenge.count()).toBe(before);
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_STEP_UP_OTP" } })).toBe(0);
  });

  it("names the open challenge of this application and never the code", async () => {
    const vendor = await readyVendor();
    const none = await ask(as(vendor.authUserId));
    expect(none.status).toBe(200);
    expect(none.body).toEqual({ challenge: null });

    const issued = await issueVendorOnboardingStepUp(vendor.ctx, { action: "VENDOR_ONBOARDING_SUBMIT" });
    const state = await getVendorOnboarding(vendor.ctx);
    const found = await ask(as(vendor.authUserId));
    expect(found.body).toEqual({
      challenge: { challengeId: issued.challengeId, expiresAt: issued.expiresAt, version: state.version },
    });
    expect(found.headers.get("cache-control")).toContain("no-store");
  });

  it("gives another vendor nothing, and nobody without a session", async () => {
    const vendor = await readyVendor();
    await issueVendorOnboardingStepUp(vendor.ctx, { action: "VENDOR_ONBOARDING_SUBMIT" });
    const other = await newVendor();
    expect((await ask(as(other.authUserId))).body).toEqual({ challenge: null });
    expect((await ask(undefined)).status).toBe(401);
    expect((await ask(as(vendor.authUserId), "/vendor/step-up/active")).status).toBe(422);
    expect((await ask(as(vendor.authUserId), `${path}&sellerId=${vendor.sellerId}`)).status).toBe(422);
  });

  it("forgets a code that expired, was used up, or belongs to an older version of the application", async () => {
    const vendor = await readyVendor();
    await issueVendorOnboardingStepUp(vendor.ctx, { action: "VENDOR_ONBOARDING_SUBMIT" });
    await save(vendor.ctx, { bio: "A new description." }, 4);
    expect((await ask(as(vendor.authUserId))).body).toEqual({ challenge: null });

    advanceSeconds(61);
    const second = await issueVendorOnboardingStepUp(vendor.ctx, { action: "VENDOR_ONBOARDING_SUBMIT" });
    await db().stepUpChallenge.update({ where: { id: second.challengeId }, data: { attempts: 5 } });
    expect((await ask(as(vendor.authUserId))).body).toEqual({ challenge: null });

    advanceSeconds(61);
    await issueVendorOnboardingStepUp(vendor.ctx, { action: "VENDOR_ONBOARDING_SUBMIT" });
    expect((await ask(as(vendor.authUserId))).body.challenge).not.toBeNull();
    advanceSeconds(601);
    expect((await ask(as(vendor.authUserId))).body).toEqual({ challenge: null });
  });

  it("limits how often it can be asked", async () => {
    startFreshRateLimitWindow();
    const vendor = await newVendor();
    for (let i = 0; i < 60; i++) expect((await ask(as(vendor.authUserId))).status).toBe(200);
    expect((await ask(as(vendor.authUserId))).status).toBe(429);
  });
});

describe("opening hours at the dispatch point", () => {
  const place = { label: "Amina studio", addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1 };
  const parse = (dispatch: Record<string, unknown>) =>
    vendorOnboardingDraftInput.safeParse({ expectedVersion: 1, onboardingStep: 4, dispatch }).success;

  it("requires a valid Kigali week with every dispatch point", () => {
    const week = HOURS_PRESETS.MON_SAT.hours;
    expect(parse({ ...place, hours: week })).toBe(true);
    expect(parse(place)).toBe(false);
    expect(parse({ ...place, hours: { ...week, timezone: "UTC" } })).toBe(false);
    expect(parse({ ...place, hours: { ...week, mon: { opens: "19:00", closes: "08:00" } } })).toBe(false);
    expect(parse({ ...place, hours: { ...week, mon: { opens: "8am", closes: "19:00" } } })).toBe(false);
    expect(parse({ ...place, hours: { ...week, mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null } })).toBe(false);
  });

  it("reads the hours back and records them on the shop's dispatch location", async () => {
    const vendor = await readyVendor({ patch: { dispatch: { ...place, hours: HOURS_PRESETS.EVERY_DAY.hours } } });
    expect((await getVendorOnboarding(vendor.ctx)).dispatch?.hours).toEqual(HOURS_PRESETS.EVERY_DAY.hours);
    await submitVendorOnboarding(vendor.ctx, await submitInput(vendor.ctx), tokenKey(), meta);
    const location = await db().dispatchLocation.findFirstOrThrow({ where: { sellerId: vendor.sellerId } });
    expect(location.hours).toEqual(HOURS_PRESETS.EVERY_DAY.hours);
  });

  it("asks for the hours of a place saved without them, and does not send it", async () => {
    const vendor = await readyVendor();
    const input = await submitInput(vendor.ctx);
    await db().seller.update({ where: { id: vendor.sellerId }, data: { draftDispatch: place } });
    const state = await getVendorOnboarding(vendor.ctx);
    expect(state.dispatch).toEqual({ ...place, hours: null });
    expect(state.readiness.missing).toEqual(["dispatchHours"]);
    await expect(submitVendorOnboarding(vendor.ctx, input, tokenKey(), meta)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("the name on the seller's ID or certificate", () => {
  it("is asked for, read back and required before sending", async () => {
    const vendor = await readyVendor({ patch: { kycHolderName: "Amina Mukamana" } });
    expect((await getVendorOnboarding(vendor.ctx)).kycHolderName).toBe("Amina Mukamana");

    await db().seller.update({ where: { id: vendor.sellerId }, data: { kycHolderName: null } });
    const state = await getVendorOnboarding(vendor.ctx);
    expect(state.readiness.missing).toEqual(["kycHolderName"]);
    await expect(submitVendorOnboarding(vendor.ctx, await submitInput(vendor.ctx), tokenKey(), meta)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });

  it("must be a real name", () => {
    const parse = (kycHolderName: unknown) => vendorOnboardingDraftInput.safeParse({ expectedVersion: 1, onboardingStep: 3, kycHolderName }).success;
    expect(parse("Amina Uwase")).toBe(true);
    expect(parse(" A ")).toBe(false);
    expect(parse("x".repeat(101))).toBe(false);
  });
});

describe("sign-up while applications are closed", () => {
  it("is limited per address before anything is read", async () => {
    startFreshRateLimitWindow(1800);
    const settings = await currentSettings();
    await db().settingsVersion.create({
      data: {
        ...settings, id: randomUUID(), version: settings.version + 1, createdAt: new Date(),
        supportContact: settings.supportContact ?? undefined, vendorSignupEnabled: false, reason: "Close",
      },
    });
    for (let i = 0; i < 5; i++) await expect(registerVendorAccount(signupInput(), meta)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(registerVendorAccount(signupInput(), meta)).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
});
