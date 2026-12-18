import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { expect } from "vitest";
import { mediaStorage, setAdaptersForTests } from "@/adapters/registry";
import type { MediaStorage } from "@/adapters/storage/types";
import * as vendorProducts from "@/app/api/v1/vendor/products/route";
import { POST as uploadIntent } from "@/app/api/v1/vendor/media/upload-intents/route";
import { PUT as uploadContent } from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import { POST as uploadFinalize } from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import { MODERATION_CHECKS } from "@/modules/catalog/moderation-checks";
import { createProduct } from "@/modules/dev/fixtures";
import type { StaffIdentity } from "@/modules/staff/identity";
import { decideModeration } from "@/modules/staff/moderation";
import { db } from "@/server/db";
import { decryptField } from "@/server/crypto";
import { key, ownerQuery } from "./harness";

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

export async function staffIdentity(role: "ADMIN" | "OPERATIONS"): Promise<StaffIdentity> {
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
