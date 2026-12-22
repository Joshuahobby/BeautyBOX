import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { stopOverrideInput } from "@/server/http/staff-schemas";
import { opsPickupOverride } from "@/modules/fulfillment/stops";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract overrideOrderStopPickup (CC-54; ADMIN, OPERATIONS): Operations confirms a shop's pickup
// without the shop's code, with a reason (for example after the code was locked).
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const staff = await staffFrom(request, "fulfillment.write", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, stopOverrideInput);
  return jsonResponse(await opsPickupOverride(staff, { orderId, ...body }, key, ctx.requestId), { requestId: ctx.requestId });
});
