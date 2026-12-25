import { randomUUID } from "node:crypto";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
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
import { PrismaClient, type OrderState, type Seller, type VendorOrderState } from "@/generated/prisma/client";
import { SYSTEM_ACTOR } from "@/modules/audit/audit";
import { applyLotDelta, reserveTakes } from "@/modules/inventory/stock";
import { postDeliveryEarnings } from "@/modules/ledger/earnings";
import { firstPartySliceState, vendorOrderReference } from "@/modules/orders/vendor-orders";
import { newOrderReference } from "@/modules/orders/reference";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { commissionFor, remainingDeliveryRwf, settingRwf } from "@/modules/shared/money-split";
import { maskPhone } from "@/modules/shared/phone";
import { db, setDbForTests, transaction } from "@/server/db";
import { decryptField, encryptField } from "@/server/crypto";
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

// ---- Synthetic third-party orders (M3a) ---------------------------------------------------------

export type ThirdPartySellerSeed = {
  /** Another order of a shop that an earlier call made. A new shop without it. */
  sellerId?: string;
  /** Must equal the sum of the line totals. */
  subtotalRwf: bigint;
  lines: { quantity: number; unitPriceRwf: bigint; bundleSavingRwf?: bigint }[];
  commissionBpsOverride?: number;
  fastPayoutEnabled?: boolean;
  /** The slice's own delivery leg (Task 7's cancel math). */
  legDeliveryRwf?: bigint;
  /**
   * Task 7: this entry is BeautyBOX's own slice (the active location's FIRST_PARTY seller, 0 bps,
   * stock at the active location), making a mixed order. At most one entry; it becomes slice 1.
   */
  firstParty?: boolean;
};

// Where a third-party slice stands for each order state. A DELIVERED order is written as
// dispatched and then confirmed through postDeliveryEarnings, so its earnings are real.
const SEEDED_SLICE_STATE: Record<OrderState, VendorOrderState> = {
  AWAITING_PAYMENT: "AWAITING_PAYMENT",
  PAID: "PAID_PENDING_ACCEPT",
  PREPARING: "ACCEPTED",
  ON_HOLD: "ON_HOLD",
  DISPATCHED: "IN_TRANSIT",
  DELIVERED: "IN_TRANSIT",
  CANCELLED: "CANCELLED_BEFORE_PICKUP",
};

/**
 * A synthetic order whose every line belongs to a new THIRD_PARTY shop (one shop per entry
 * of `sellers`), written straight to the database: checkout cannot sell third-party goods
 * while the marketplace is off (DR-156). Run `seedShop()` first (settings, tariff, origin,
 * the "makeup" category). Lines and slices are written in one transaction; each slice has an
 * explicit commission (the shop's override, else the settings default). With `paid` (the
 * default for every state but AWAITING_PAYMENT and CANCELLED) a SUCCEEDED attempt and a
 * verified APPLIED receipt for the whole total are written. Stock is vendor-managed: each
 * line gets its own lot with exactly its quantity, and no allocations.
 *
 * Returns ids in the order of `sellers`. Slice numbers follow ascending seller id, as planSlices does.
 *
 * `allocations` (Task 7) puts every line's units on its lot, through the real stock primitives:
 * - "COMMITTED": a COMMITTED allocation per line (committed stock, as after a verified payment).
 * - "RESERVED": an unpaid order whose PENDING payment attempt holds an ACTIVE reservation of
 *   every line (reserved stock, as while a payment is being checked). Needs `paid: false`.
 * Without it (the default) no stock is allocated, as before.
 */
export async function seedThirdPartyOrder(opts: {
  sellers: ThirdPartySellerSeed[];
  state?: OrderState;
  paid?: boolean;
  allocations?: "COMMITTED" | "RESERVED";
}) {
  const state = opts.state ?? "PAID";
  const paid = opts.paid ?? (state !== "AWAITING_PAYMENT" && state !== "CANCELLED");
  if (opts.sellers.length === 0) throw new Error("seedThirdPartyOrder needs at least one seller");
  if (opts.allocations === "RESERVED" && paid) throw new Error("A reservation is held only while the payment is unresolved: pass paid: false");
  const settings = await currentSettings();
  const tariff = await db().tariff.findUniqueOrThrow({ where: { id: settings.activeTariffId } });
  const origin = await db().dispatchLocation.findUniqueOrThrow({ where: { id: settings.activeLocationId } });

  // Shops, products and lots first: they are ordinary catalogue rows.
  const shops: { seed: ThirdPartySellerSeed; seller: Seller; variants: { id: string; sku: string }[]; lineTotals: bigint[]; bps: number }[] = [];
  if (opts.sellers.filter((s) => s.firstParty).length > 1) throw new Error("A mixed order has at most one first-party slice");
  for (const seed of opts.sellers) {
    const lineTotals = seed.lines.map((l) => l.unitPriceRwf * BigInt(l.quantity) - (l.bundleSavingRwf ?? 0n));
    if (lineTotals.reduce((sum, total) => sum + total, 0n) !== seed.subtotalRwf) throw new Error("subtotalRwf must equal the sum of the line totals");
    if (seed.firstParty) {
      const seller = await db().seller.findUniqueOrThrow({ where: { id: origin.sellerId } });
      const { variants } = await createProduct({
        sellerId: seller.id, locationId: origin.id, categorySlug: "makeup", slug: `synthetic-own-${randomUUID()}`,
        title: "Synthetic own product", brand: "Synthetic", description: "Synthetic test product", dataOrigin: "SYNTHETIC_DEMO",
        variants: seed.lines.map((line) => ({ sku: `OWN-${randomUUID()}`, priceRwf: Number(line.unitPriceRwf), lots: [{ quantity: line.quantity }] })),
      });
      shops.push({ seed, seller, variants, lineTotals, bps: 0 });
      continue;
    }
    const vendor = seed.sellerId
      ? { sellerId: seed.sellerId, locationId: (await db().dispatchLocation.findFirstOrThrow({ where: { sellerId: seed.sellerId } })).id }
      : await approvedVendor();
    const seller = await db().seller.update({
      where: { id: vendor.sellerId },
      data: { commissionBpsOverride: seed.commissionBpsOverride ?? null, fastPayoutEnabled: seed.fastPayoutEnabled ?? false },
    });
    const { variants } = await createProduct({
      sellerId: seller.id, locationId: vendor.locationId, categorySlug: "makeup", slug: `synthetic-${randomUUID()}`,
      title: "Synthetic shop product", brand: "Synthetic", description: "Synthetic test product", dataOrigin: "SYNTHETIC_DEMO", moderationState: "APPROVED",
      variants: seed.lines.map((line) => ({ sku: `SYN-${randomUUID()}`, priceRwf: Number(line.unitPriceRwf), lots: [{ quantity: line.quantity, isVendorManaged: true }] })),
    });
    const bps = seller.commissionBpsOverride ?? settings.defaultCommissionBps;
    shops.push({ seed, seller, variants, lineTotals, bps });
  }
  // BeautyBOX's own slice first, then ascending seller id, as planSlices does.
  const bySellerId = [...shops].sort((a, b) =>
    a.seed.firstParty !== b.seed.firstParty ? (a.seed.firstParty ? -1 : 1) : a.seller.id < b.seller.id ? -1 : a.seller.id > b.seller.id ? 1 : 0);
  const productsRwf = shops.reduce((sum, s) => sum + s.seed.subtotalRwf, 0n);
  const legs = shops.map((s) => s.seed.legDeliveryRwf).filter((leg): leg is bigint => leg !== undefined);
  const deliveryRwf = legs.length === shops.length
    ? remainingDeliveryRwf({ activeLegs: legs, extraStopRateRwf: settingRwf(settings.extraStopDeliveryRwf), overridden: false, currentEffectiveRwf: 0n })
    : 2_000n;
  const totalRwf = productsRwf + deliveryRwf;
  const phone = "+250788555111";
  const destination = { lat: -1.95, lng: 30.09 };

  return transaction(async (tx) => {
    const at = now();
    const later = new Date(at.getTime() + 24 * 3_600_000);
    const guest = await tx.guestSession.create({ data: { tokenHash: randomUUID(), expiresAt: later } });
    const cart = await tx.cart.create({ data: { guestSessionId: guest.id, state: "CONVERTED", expiresAt: later } });
    const recipient = { recipientName: "Synthetic Recipient", recipientPhone: phone, recipientEmail: "buyer@example.com", landmark: "Blue gate" };
    const checkout = await tx.checkout.create({ data: {
      cartId: cart.id, guestSessionId: guest.id, state: "CONVERTED", ...recipient,
      destinationLat: destination.lat, destinationLng: destination.lng, destinationConfirmedAt: at, expiresAt: later,
    } });
    const quote = await tx.deliveryQuote.create({ data: {
      checkoutId: checkout.id, checkoutRevision: checkout.revision, basketFingerprint: "synthetic", originLocationId: origin.id, originVersion: origin.version,
      originLat: origin.lat, originLng: origin.lng, destinationLat: destination.lat, destinationLng: destination.lng, distanceMetres: 5_000,
      amountRwf: deliveryRwf, tariffId: tariff.id, tariffVersion: tariff.version, routeProvider: "SYNTHETIC", state: "USED", validUntil: later, usedAt: at,
    } });
    await tx.checkout.update({ where: { id: checkout.id }, data: { currentQuoteId: quote.id } });
    const order = await tx.order.create({ data: {
      reference: newOrderReference(), sellerId: origin.sellerId, checkoutId: checkout.id, guestSessionId: guest.id,
      state: state === "DELIVERED" ? "DISPATCHED" : state, paymentState: paid ? "PAID" : "PENDING", holdReason: state === "ON_HOLD" ? "MANUAL" : null,
      snapshotRevision: 1, ...recipient, destinationLat: destination.lat, destinationLng: destination.lng,
      originLocationId: origin.id, originVersion: origin.version, originLabel: origin.label, originLat: origin.lat, originLng: origin.lng,
      deliveryQuoteId: quote.id, tariffVersion: tariff.version, distanceMetres: 5_000, productsRwf, deliveryRwf, totalRwf,
      dataOrigin: "SYNTHETIC_DEMO", paidAt: paid ? at : null,
      ...(state === "CANCELLED" ? { cancelledAt: at, cancellationReason: "Synthetic cancellation" } : {}),
    } });

    const sliceIds = new Map<string, string>();
    for (const [index, shop] of bySellerId.entries()) {
      await tx.orderLine.createMany({ data: shop.seed.lines.map((line, i) => ({
        orderId: order.id, snapshotRevision: 1, variantId: shop.variants[i]!.id, sku: shop.variants[i]!.sku, title: "Synthetic shop product", attributes: {},
        unitPriceRwf: line.unitPriceRwf, quantity: line.quantity, bundleSavingRwf: line.bundleSavingRwf ?? 0n, lineTotalRwf: shop.lineTotals[i]!,
      })) });
      const commissionRwf = commissionFor(shop.seed.subtotalRwf, shop.bps);
      // A first-party slice mirrors its order (DR-156); a delivered order is written as dispatched first.
      const sliceState = shop.seller.type === "FIRST_PARTY" ? firstPartySliceState({ state: state === "DELIVERED" ? "DISPATCHED" : state }) : SEEDED_SLICE_STATE[state];
      const slice = await tx.vendorOrder.create({ data: {
        orderId: order.id, snapshotRevision: 1, sellerId: shop.seller.id, sellerType: shop.seller.type, sliceIndex: index + 1,
        reference: vendorOrderReference(order.reference, 1, index + 1), state: sliceState, subtotalRwf: shop.seed.subtotalRwf, lineCount: shop.seed.lines.length,
        acceptedAt: sliceState === "ACCEPTED" || sliceState === "IN_TRANSIT" ? at : null,
        commissionBps: shop.bps, commissionRwf, vendorNetRwf: shop.seed.subtotalRwf - commissionRwf, commissionRule: "LR1",
        legDeliveryRwf: shop.seed.legDeliveryRwf ?? null,
        ...(state === "CANCELLED" ? { cancelledAt: at, cancellationReason: "Synthetic cancellation" } : {}),
      } });
      sliceIds.set(shop.seller.id, slice.id);
    }

    let receiptId: string | null = null;
    if (paid) {
      const attempt = await tx.paymentAttempt.create({ data: {
        orderId: order.id, provider: "FAKE", providerDepositId: randomUUID(), orderSnapshotRevision: 1, amountRwf: totalRwf, method: "MTN_MOMO_RWA",
        payerPhoneEncrypted: encryptField(phone), payerPhoneMasked: maskPhone(phone), state: "SUCCEEDED", initiationAcceptedAt: at, resolvedAt: at,
      } });
      receiptId = (await tx.paymentReceipt.create({ data: {
        attemptId: attempt.id, orderId: order.id, providerTransactionId: `synthetic-${randomUUID()}`, verifiedAmountRwf: totalRwf, currency: "RWF",
        disposition: "APPLIED", evidenceRef: "synthetic", verifiedAt: at,
      } })).id;
    }

    if (opts.allocations) {
      const lines = await tx.orderLine.findMany({ where: { orderId: order.id }, orderBy: { id: "asc" } });
      const lots = await tx.inventoryLot.findMany({ where: { variantId: { in: lines.map((l) => l.variantId) } } });
      const lotFor = (variantId: string) => lots.find((l) => l.variantId === variantId)!;
      if (opts.allocations === "COMMITTED") {
        for (const line of lines) {
          const lot = lotFor(line.variantId);
          await applyLotDelta(tx, lot.id, { onHand: 0, reserved: 0, committed: line.quantity }, {
            type: "COMMIT", reason: "Synthetic committed stock", actor: SYSTEM_ACTOR, orderId: order.id,
          });
          await tx.allocation.create({ data: { orderLineId: line.id, lotId: lot.id, quantity: line.quantity, state: "COMMITTED" } });
        }
      } else {
        const attempt = await tx.paymentAttempt.create({ data: {
          orderId: order.id, provider: "FAKE", providerDepositId: randomUUID(), orderSnapshotRevision: 1, amountRwf: totalRwf, method: "MTN_MOMO_RWA",
          payerPhoneEncrypted: encryptField(phone), payerPhoneMasked: maskPhone(phone), state: "PENDING", initiationAcceptedAt: at,
        } });
        const reservation = await tx.reservation.create({ data: { checkoutId: checkout.id, orderId: order.id, paymentAttemptId: attempt.id, expiresAt: later } });
        await reserveTakes(tx, {
          takes: lines.map((line) => ({ orderLineId: line.id, variantId: line.variantId, lotId: lotFor(line.variantId).id, quantity: line.quantity })),
          reservationId: reservation.id, orderId: order.id, actor: SYSTEM_ACTOR,
        });
      }
    }

    if (state === "PREPARING") await tx.fulfillment.create({ data: { orderId: order.id } });
    if (state === "DISPATCHED" || state === "DELIVERED") {
      await tx.fulfillment.create({ data: { orderId: order.id, state: "COLLECTED", riderReference: "RIDER-SYN", assignedAt: at, collectedAt: at } });
    }
    if (state === "DELIVERED") {
      await tx.fulfillment.update({ where: { orderId_sequence: { orderId: order.id, sequence: 1 } }, data: { state: "DELIVERED", deliveredAt: at, deliveredConfirmedAt: at, version: { increment: 1 } } });
      await tx.order.update({ where: { id: order.id }, data: { state: "DELIVERED", version: { increment: 1 } } });
      await postDeliveryEarnings(tx, order.id, at);
    }
    return {
      orderId: order.id,
      receiptId,
      vendorOrderIds: shops.map((s) => sliceIds.get(s.seller.id)!),
      sellerIds: shops.map((s) => s.seller.id),
    };
  });
}

const ALL_CHECKS = Object.fromEntries(MODERATION_CHECKS.map((check) => [check.id, true]));

/** A staff approval with every moderation check ticked. */
export async function approveProduct(productId: string) {
  const { version } = await db().product.findUniqueOrThrow({ where: { id: productId } });
  return decideModeration(await staffIdentity("OPERATIONS"), productId, { expectedVersion: version, decision: "APPROVE", checks: ALL_CHECKS }, key(), null);
}

// ---- Query plans (Task 11) ----------------------------------------------------------------------

export type CapturedQuery = { query: string; params: unknown[] };
/** What captureSql saw: every statement sent, and what fn threw (undefined when it returned). */
export type CapturedRun = { queries: CapturedQuery[]; error: unknown };

/**
 * Runs fn with db() swapped for a one-connection client that records every SQL statement Prisma
 * sends (raw SQL included), then puts the usual client back. A refused command still records the
 * reads it made before it refused; its error is returned, so the caller asserts the one it expects.
 */
export async function captureSql(fn: () => Promise<unknown>): Promise<CapturedRun> {
  const original = db();
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL!, max: 1 }), log: [{ emit: "event", level: "query" }] });
  const seen: CapturedQuery[] = [];
  let error: unknown = undefined;
  client.$on("query", (event) => seen.push({ query: event.query, params: JSON.parse(event.params) as unknown[] }));
  setDbForTests(client);
  try {
    await fn().catch((e: unknown) => {
      error = e ?? new Error("captureSql: fn rejected without an error");
    });
  } finally {
    setDbForTests(original);
    await client.$disconnect();
  }
  return { queries: seen, error };
}

export type PlanSummary = { nodes: { type: string; index?: string; relation?: string }[]; executionMs: number; sharedHit: number; sharedRead: number; text: string };
type PlanNode = { "Node Type": string; "Index Name"?: string; "Relation Name"?: string; Plans?: PlanNode[] };

/**
 * EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) of a captured query, as the owner, with its own
 * parameters. `settings` are SET LOCAL first (inside a transaction that is rolled back).
 */
export async function explainPlan({ query, params }: CapturedQuery, settings: string[] = []): Promise<PlanSummary> {
  const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    for (const setting of settings) await client.query(`SET LOCAL ${setting}`);
    const result = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, params);
    await client.query("ROLLBACK");
    const [top] = result.rows[0]!["QUERY PLAN"] as [{ Plan: PlanNode & { "Shared Hit Blocks": number; "Shared Read Blocks": number }; "Execution Time": number }];
    const nodes: PlanSummary["nodes"] = [];
    const walk = (node: PlanNode) => {
      nodes.push({ type: node["Node Type"], index: node["Index Name"], relation: node["Relation Name"] });
      node.Plans?.forEach(walk);
    };
    walk(top.Plan);
    const text = nodes.map((n) => `${n.type}${n.index ? ` on ${n.index}` : n.relation ? ` on ${n.relation}` : ""}`).join(" > ");
    return { nodes, executionMs: top["Execution Time"], sharedHit: top.Plan["Shared Hit Blocks"], sharedRead: top.Plan["Shared Read Blocks"], text };
  } finally {
    await client.end();
  }
}

/** True when the plan reads `indexName` with an index, index-only or bitmap index scan. */
export const planReadsIndex = (plan: PlanSummary, indexName: string) =>
  plan.nodes.some((n) => ["Index Scan", "Index Only Scan", "Bitmap Index Scan"].includes(n.type) && n.index === indexName);
