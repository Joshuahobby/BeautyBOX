import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { complaintHoldInput } from "@/server/http/staff-schemas";
import { setOrderComplaintPayoutPause } from "@/modules/fulfillment/stops";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";
import { can } from "@/modules/staff/capabilities";

export const dynamic = "force-dynamic";

// Contract setOrderComplaintHold (CC-54; ADMIN, OPERATIONS, FINANCE): pauses the payouts of every
// shop on an order while a complaint is open, or releases the pause. The command accepts either of
// two capabilities (fulfillment.write for Operations, refunds.approve for Finance), so the session is
// checked against the one the caller's role holds; a role with neither is refused and audited.
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const signedIn = await staffFrom(request, undefined, ctx.requestId);
  const staff = await staffFrom(request, can(signedIn.role, "refunds.approve") ? "refunds.approve" : "fulfillment.write", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, complaintHoldInput);
  return jsonResponse(await setOrderComplaintPayoutPause(staff, { orderId, ...body }, key, ctx.requestId), { requestId: ctx.requestId });
});
