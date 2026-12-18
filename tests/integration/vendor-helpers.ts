import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { expect } from "vitest";
import { mediaStorage, setAdaptersForTests } from "@/adapters/registry";
import type { MediaStorage } from "@/adapters/storage/types";
import * as vendorProducts from "@/app/api/v1/vendor/products/route";
import * as signupRoute from "@/app/api/v1/vendor/signup/route";
import * as onboardingRoute from "@/app/api/v1/vendor/onboarding/route";
import * as stepUpRoute from "@/app/api/v1/vendor/step-up/route";
import * as kycIntents from "@/app/api/v1/vendor/kyc/upload-intents/route";
import * as kycContent from "@/app/api/v1/vendor/kyc/[docId]/content/route";
import * as kycFinalize from "@/app/api/v1/vendor/kyc/[docId]/finalize/route";
import { POST as uploadIntent } from "@/app/api/v1/vendor/media/upload-intents/route";
import { PUT as uploadContent } from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import { POST as uploadFinalize } from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import { HOURS_PRESETS } from "@/lib/weekly-hours";
import { MODERATION_CHECKS } from "@/modules/catalog/moderation-checks";
import { createProduct } from "@/modules/dev/fixtures";
import type { StaffIdentity } from "@/modules/staff/identity";
import { decideModeration } from "@/modules/staff/moderation";
import { db } from "@/server/db";
import { decryptField } from "@/server/crypto";
import { advanceSeconds, drainJobs, key, ownerQuery } from "./harness";

// ---- Route calls and signed-up shops (moved from the M1 IDOR suite, ruling R5) ------------------

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string | string[]>> }) => Promise<Response>;
export type CallOptions = {
  vendor?: string; staff?: string; body?: unknown; raw?: Buffer; contentType?: string; params?: Record<string, string | string[]>;
  origin?: boolean; key?: string | null; headers?: Record<string, string>;
};

export const tokenKey = () => `test-${randomUUID()}`;

/**
 * Calls a real Next route handler as a browser would: same origin, a vendor or staff identity in the
 * TEST-only header, JSON (or raw bytes) and a fresh idempotency key on every write unless `key` says otherwise.
 * The path is relative to /api/v1 unless it starts with "/media/".
 */
export async function call(handler: unknown, method: string, path: string, opts: CallOptions = {}) {
  const origin = process.env.APP_ORIGIN!;
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.origin !== false) headers.origin = origin;
  if (opts.vendor) headers["x-test-vendor"] = opts.vendor;
  if (opts.staff) headers["x-test-staff"] = opts.staff;
  if (method !== "GET") {
    headers["content-type"] = opts.contentType ?? "application/json";
    if (opts.key !== null) headers["idempotency-key"] = opts.key ?? tokenKey();
  }
  const body = opts.raw ? new Uint8Array(opts.raw) : opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const url = path.startsWith("/media/") ? `${origin}${path}` : `${origin}/api/v1${path}`;
  const response = await (handler as Handler)(
    new NextRequest(url, { method, headers, body }),
    { params: Promise.resolve(opts.params ?? {}) },
  );
  const bytes = Buffer.from(await response.arrayBuffer());
  const isJson = (response.headers.get("content-type") ?? "").includes("json");
  // The response shape differs per route; each test asserts the fields it needs.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, headers: response.headers, bytes, body: (isJson && bytes.length ? JSON.parse(bytes.toString("utf8")) : null) as Record<string, any> };
}

export const png = (background = "teal") => sharp({ create: { width: 400, height: 400, channels: 3, background } }).png().toBuffer();

/** A shop created through the real sign-up route (sign-up must be open and Turnstile faked). */
export type SignedUpVendor = { name: string; email: string; authUserId: string; sellerId: string; aal1: string; aal2: string };

export async function signUp(name: string): Promise<SignedUpVendor> {
  const address = `${name.toLowerCase().replace(/\W+/g, "-")}-${randomUUID().slice(0, 6)}@example.test`;
  const response = await call(signupRoute.POST, "POST", "/vendor/signup", {
    body: { email: address, password: "correct horse 9 staple", displayName: name, turnstileToken: "test-pass" }, key: null,
  });
  expect(response.status).toBe(201);
  const membership = await db().sellerMembership.findFirstOrThrow({ where: { email: address } });
  return { name, email: address, authUserId: membership.authUserId, sellerId: membership.sellerId, aal1: `${membership.authUserId}:aal1`, aal2: `${membership.authUserId}:aal2` };
}

export const readOnboarding = (vendor: SignedUpVendor, as = vendor.aal1, extra: Pick<CallOptions, "headers"> & { query?: string } = {}) =>
  call(onboardingRoute.GET, "GET", `/vendor/onboarding${extra.query ?? ""}`, { vendor: as, headers: extra.headers });

export async function putDraft(vendor: SignedUpVendor, patch: Record<string, unknown>, step = 1) {
  const state = (await readOnboarding(vendor)).body;
  return call(onboardingRoute.PUT, "PUT", "/vendor/onboarding", {
    vendor: vendor.aal1, body: { expectedVersion: state.version, onboardingStep: step, ...patch },
  });
}

export async function branding(vendor: SignedUpVendor, bytes: Buffer, finalize: boolean) {
  const intent = await call(uploadIntent, "POST", "/vendor/media/upload-intents", {
    vendor: vendor.aal1, body: { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: bytes.length },
  });
  expect(intent.status).toBe(200);
  const uploadId = intent.body.uploadId as string;
  expect((await call(uploadContent, "PUT", `/vendor/media/${uploadId}/content`, { vendor: vendor.aal1, params: { uploadId }, raw: bytes, contentType: "image/png" })).status).toBe(200);
  if (finalize) {
    const done = await call(uploadFinalize, "POST", `/vendor/media/${uploadId}/finalize`, { vendor: vendor.aal1, params: { uploadId }, body: { alt: "Logo" } });
    expect(done.body).toMatchObject({ state: "FINALIZED" });
  }
  return uploadId;
}

export async function kyc(vendor: SignedUpVendor, docType: string, bytes: Buffer, finalize: boolean) {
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

export const draftFor = (name: string, slug: string) => ({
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
export async function readyVendor(name: string, slug: string) {
  const vendor = await signUp(name);
  const logoUploadId = await branding(vendor, await png(), true);
  expect((await putDraft(vendor, { ...draftFor(name, slug), logoUploadId }, 4)).status).toBe(200);
  const rdb = await kyc(vendor, "RDB_CERTIFICATE", await png("white"), true);
  const tin = await kyc(vendor, "TIN_CERTIFICATE", await png("silver"), true);
  const pendingDoc = await kyc(vendor, "PASSPORT", await png("navy"), false);
  const pendingUpload = await branding(vendor, await png("gold"), false);
  return { vendor, logoUploadId, rdb, tin, pendingDoc, pendingUpload };
}

/** The latest code e-mailed to an address, read from the simulated mailbox. */
export async function mailboxCode(address: string) {
  const { rows } = await ownerQuery(
    `SELECT body FROM devsim.email_messages WHERE recipient = $1 AND subject = 'BeautyBOX - Your verification code'
       AND outcome = 'ACCEPTED' ORDER BY created_at DESC LIMIT 1`,
    [address],
  );
  const code = /verification code is (\d{6})\./.exec(rows[0]?.body ?? "")?.[1];
  if (!code) throw new Error("No verification code in the simulated mailbox");
  return code;
}

/** An application step-up code, past the one-minute wait between codes. */
export async function issueStepUp(vendor: SignedUpVendor, as = vendor.aal1) {
  advanceSeconds(61);
  const issued = await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: as, body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
  expect(issued.status).toBe(200);
  await drainJobs();
  return { challengeId: issued.body.challengeId as string, otp: await mailboxCode(vendor.email) };
}

// ---- Approved shops and their products (M2c) ----------------------------------------------------

export async function vendorCode(challengeId: string) {
  const message = await db().vendorNotification.findFirstOrThrow({
    where: { eventType: "VENDOR_STEP_UP_OTP", payload: { path: ["challengeId"], equals: challengeId } },
  });
  return { challengeId, code: decryptField((message.payload as { encryptedOtp: string }).encryptedOtp) };
}

export async function approvedVendor() {
  const authUserId = randomUUID();
  const seller = await db().seller.create({ data: {
    type: "THIRD_PARTY", status: "APPROVED", isActive: true, name: "Test shop", slug: "shop-" + authUserId.slice(0, 8),
  } });
  const member = await db().sellerMembership.create({ data: {
    authUserId, displayName: "Test owner", email: authUserId + "@example.test", sellerId: seller.id, mfaState: "VERIFIED_REQUIRED",
  } });
  const location = await db().dispatchLocation.create({ data: {
    sellerId: seller.id, label: "Test", addressText: "Test shop", lat: -1.94, lng: 30.06,
    isActive: true, approvalState: "APPROVED", dataOrigin: "SYNTHETIC_DEMO", parcelRules: {},
  } });
  return { sellerId: seller.id, membershipId: member.id, locationId: location.id, session: authUserId + ":aal2" };
}

export function vendorRequest(session: string | null, method: string, path: string, body?: unknown, key: string = randomUUID()) {
  const origin = process.env.APP_ORIGIN!;
  return new NextRequest(origin + path, {
    method, headers: { origin, ...(session && { "x-test-vendor": session }), "idempotency-key": key,
      "content-type": Buffer.isBuffer(body) ? "image/png" : "application/json" },
    body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
  });
}

export const params = <T extends Record<string, string | string[]>>(values: T) => ({ params: Promise.resolve(values) });

/**
 * Writes a new settings version straight into the test database as the owner role, the positive-control
 * way: updateSettings refuses to open the marketplace (CC-50). Every other setting is copied from the
 * latest version; `activeLocationId` also moves the shop whose stock is sellable (stock is read at the
 * active location only).
 */
export async function setMarketplaceForTests(marketplaceEnabled: boolean, opts: { activeLocationId?: string } = {}) {
  await ownerQuery(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'Test settings',
       'marketplace_enabled', $1::boolean, 'active_location_id', COALESCE($2::uuid, s.active_location_id)))).*
       FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
    [marketplaceEnabled, opts.activeLocationId ?? null],
  );
}

/** Photo rows written straight to the database, ordered by id like the batch sync pages them. No stored bytes. */
export async function addProductPhotos(productId: string, count: number, reviewState: "APPROVED" | "PENDING" | "REJECTED" = "APPROVED") {
  const rows = Array.from({ length: count }, (_, sortOrder) => ({
    id: randomUUID(), productId, storageKey: `products/${randomUUID()}.webp`, alt: "Synthetic photo", width: 800, height: 800, reviewState, sortOrder,
  }));
  await db().productMedia.createMany({ data: rows });
  return rows.map(({ id, storageKey }) => ({ id, storageKey })).sort((a, b) => (a.id < b.id ? -1 : 1));
}

export async function vendorStockProduct(shop: Awaited<ReturnType<typeof approvedVendor>>, quantity?: number) {
  const { product, variants } = await createProduct({
    sellerId: shop.sellerId, locationId: shop.locationId, categorySlug: "makeup", slug: "balm-" + randomUUID(),
    title: "Test balm", brand: "Synthetic", description: "Test", dataOrigin: "SYNTHETIC_DEMO", moderationState: "APPROVED",
    variants: [{ sku: randomUUID(), priceRwf: 1000, lots: quantity === undefined ? [] : [{ quantity, isVendorManaged: true }] }],
  });
  return { productId: product.id, variantId: variants[0]!.id };
}

/**
 * The public bucket in memory, installed as the media adapter (no real storage, no network): which keys
 * have a public copy, how often each key was acted on, and every publish and unpublish call in order.
 * Private reads go to the local adapter as usual.
 */
export function installFakeStorage() {
  const real = mediaStorage();
  const state = {
    publicKeys: new Set<string>(),
    calls: new Map<string, number>(),
    /** Every publish and unpublish call, in order. */
    log: [] as { op: "publish" | "unpublish"; storageKey: string }[],
    down: false,
    /** Storage starts failing after this many more calls. */
    failAfter: Number.POSITIVE_INFINITY,
    onPublish: null as null | ((storageKey: string) => Promise<void>),
    /** Photos whose private source is missing: publishing them always fails, as in SupabaseMediaStorage. */
    missingSource: new Set<string>(),
    /** A slow bucket: each call waits this long. */
    delayMs: 0,
  };
  const touch = async (op: "publish" | "unpublish", storageKey: string) => {
    if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (state.down || state.failAfter <= 0) throw new Error("storage unavailable");
    state.failAfter--;
    state.calls.set(storageKey, (state.calls.get(storageKey) ?? 0) + 1);
    state.log.push({ op, storageKey });
  };
  const fake: MediaStorage = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
    publish: async (storageKey: string) => {
      await touch("publish", storageKey);
      if (state.missingSource.has(storageKey)) throw new Error("storage_publish_failed: Object not found");
      await state.onPublish?.(storageKey);
      state.publicKeys.add(storageKey);
    },
    unpublish: async (storageKey: string) => {
      await touch("unpublish", storageKey);
      state.publicKeys.delete(storageKey);
    },
  });
  setAdaptersForTests({ media: fake });
  return state;
}

export async function staffIdentity(role: "ADMIN" | "OPERATIONS" | "FINANCE" | "SUPPORT"): Promise<StaffIdentity> {
  const authUserId = randomUUID();
  const m = await db().staffMember.create({
    data: { authUserId, email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`, displayName: `Test ${role}`, role },
  });
  return { staffId: m.id, authUserId, role: m.role, displayName: m.displayName, email: m.email, roleVersion: m.roleVersion };
}

type Vendor = Awaited<ReturnType<typeof approvedVendor>>;

/** A product photo uploaded by the shop through the vendor routes. Returns the upload id. */
export async function uploadVendorPhoto(vendor: Vendor) {
  const png = await sharp({ create: { width: 900, height: 900, channels: 3, background: "pink" } }).png().toBuffer();
  const req = (method: string, body?: unknown) => vendorRequest(vendor.session, method, "/api/v1/vendor/media", body);
  const started = await uploadIntent(req("POST", { purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: png.length }), params({}));
  const { uploadId } = (await started.json()) as { uploadId: string };
  expect((await uploadContent(req("PUT", png), params({ uploadId }))).status).toBe(200);
  expect((await uploadFinalize(req("POST", { alt: "Cream" }), params({ uploadId }))).status).toBe(200);
  return uploadId;
}

/** Submits a product through the vendor route (3 in stock at the shop's location). Returns its id. */
export async function submitVendorProduct(
  vendor: Vendor, photoUploadIds: string[], fields: { title?: string; categorySlug?: string } = {},
) {
  const categoryId = (await db().category.findUniqueOrThrow({ where: { slug: fields.categorySlug ?? "makeup" } })).id;
  const body = {
    title: fields.title ?? "Crème Éclat", brand: "Test", categoryId, description: "A gentle test cream.", photoUploadIds, priceRwf: 15000, stock: 3,
  };
  const response = await vendorProducts.POST(vendorRequest(vendor.session, "POST", "/api/v1/vendor/products", body), params({}));
  expect(response.status).toBe(201);
  return ((await response.json()) as { productId: string }).productId;
}

const ALL_CHECKS = Object.fromEntries(MODERATION_CHECKS.map((check) => [check.id, true]));

/** A staff approval with every moderation check ticked. */
export async function approveProduct(productId: string) {
  const { version } = await db().product.findUniqueOrThrow({ where: { id: productId } });
  return decideModeration(await staffIdentity("OPERATIONS"), productId, { expectedVersion: version, decision: "APPROVE", checks: ALL_CHECKS }, key(), null);
}
