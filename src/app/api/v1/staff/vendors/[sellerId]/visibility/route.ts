import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { sellerVisibilityInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";
import { setSellerVisibleToShoppers } from "@/modules/staff/vendors";

export const dynamic = "force-dynamic";

// Contract setStaffVendorVisibility (CC-54; ADMIN only): shows an approved shop to shoppers, or hides it.
export const POST = withApi<{ sellerId: string }>(async (request: NextRequest, { sellerId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(sellerId).success) throw notFound();
  const staff = await staffFrom(request, "vendors.configureCommercial", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, sellerVisibilityInput);
  return jsonResponse(await setSellerVisibleToShoppers(staff, sellerId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
