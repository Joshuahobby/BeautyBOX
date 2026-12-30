import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { decidePickupAddressChange } from "@/modules/staff/pickup-address";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffPickupAddressDecisionInput } from "@/server/http/staff-schemas";

export const dynamic = "force-dynamic";

// Contract decideStaffVendorPickupAddress (CC-60; ADMIN, OPERATIONS): confirm a shop's request to move its pickup
// address, or send it back with a reason. Confirming updates the shop's pickup address and retires old delivery quotes.
export const POST = withApi<{ sellerId: string; changeId: string }>(async (request: NextRequest, { sellerId, changeId }, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "vendors.approve", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, staffPickupAddressDecisionInput);
  return jsonResponse(await decidePickupAddressChange(staff, sellerId, changeId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
