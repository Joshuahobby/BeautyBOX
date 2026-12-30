import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffVendorCloseInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";
import { closeShopByStaff } from "@/modules/staff/close-shop";

export const dynamic = "force-dynamic";

// Contract closeStaffVendor (CC-63; ADMIN only): BeautyBOX closes a shop for good (Seller Agreement 11.4).
export const POST = withApi<{ sellerId: string }>(async (request: NextRequest, { sellerId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(sellerId).success) throw notFound();
  const staff = await staffFrom(request, "vendors.close", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, staffVendorCloseInput);
  return jsonResponse(await closeShopByStaff(staff, sellerId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
