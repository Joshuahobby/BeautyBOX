import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { createProduct } from "@/modules/dev/fixtures";
import { db } from "@/server/db";
import { decryptField } from "@/server/crypto";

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

/** Writes a new settings version directly, the positive-control way: updateSettings refuses to open the marketplace (CC-50). */
export async function setMarketplaceForTests(marketplaceEnabled: boolean) {
  const settings = await db().settingsVersion.findFirstOrThrow({ orderBy: { version: "desc" } });
  await db().settingsVersion.create({ data: {
    ...settings, id: randomUUID(), version: settings.version + 1, createdAt: new Date(),
    supportContact: settings.supportContact ?? undefined, reason: "Test settings", marketplaceEnabled,
  } });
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
