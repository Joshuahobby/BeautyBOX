import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffVendorCommercialInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { getStaffVendorDetail, updateVendorCommercial } from "@/modules/staff/vendors";

export const dynamic = "force-dynamic";

// Contract getStaffVendor (CC-49; every staff role). Personal data is masked; identity-document
// metadata is included only for roles that may read documents (ADMIN, OPERATIONS).
export const GET = withApi<{ sellerId: string }>(async (request: NextRequest, { sellerId }, ctx) => {
  const staff = await staffFrom(request, "vendors.read", ctx.requestId);
  return jsonResponse(await getStaffVendorDetail(staff, sellerId), { requestId: ctx.requestId });
});

// Contract updateStaffVendorCommercial (CC-49; ADMIN): commission override and trusted publishing.
export const PATCH = withApi<{ sellerId: string }>(async (request: NextRequest, { sellerId }, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "vendors.configureCommercial", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, staffVendorCommercialInput);
  return jsonResponse(await updateVendorCommercial(staff, sellerId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
