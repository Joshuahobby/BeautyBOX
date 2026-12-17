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

export async function vendorStockProduct(shop: Awaited<ReturnType<typeof approvedVendor>>, quantity?: number) {
  const { product, variants } = await createProduct({
    sellerId: shop.sellerId, locationId: shop.locationId, categorySlug: "makeup", slug: "balm-" + randomUUID(),
    title: "Test balm", brand: "Synthetic", description: "Test", dataOrigin: "SYNTHETIC_DEMO", moderationState: "APPROVED",
    variants: [{ sku: randomUUID(), priceRwf: 1000, lots: quantity === undefined ? [] : [{ quantity, isVendorManaged: true }] }],
  });
  return { productId: product.id, variantId: variants[0]!.id };
}
