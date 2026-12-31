import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffVendorNewShopConsentInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";
import { setStaffNewShopConsent } from "@/modules/staff/close-shop";

export const dynamic = "force-dynamic";

// Contract setStaffVendorNewShopConsent (CC-68; ADMIN only): agrees that the owner of a shop BeautyBOX closed may
// apply for a new shop, or takes that agreement back (Seller Agreement 11.4, DR-224).
export const POST = withApi<{ sellerId: string }>(async (request: NextRequest, { sellerId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(sellerId).success) throw notFound();
  const staff = await staffFrom(request, "vendors.close", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, staffVendorNewShopConsentInput);
  return jsonResponse(await setStaffNewShopConsent(staff, sellerId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
