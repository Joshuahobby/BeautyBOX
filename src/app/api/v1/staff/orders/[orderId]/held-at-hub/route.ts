import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { heldAtHubInput } from "@/server/http/staff-schemas";
import { setFulfillmentHeldAtHub } from "@/modules/fulfillment/stops";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract setOrderTripHeldAtHub (CC-54; ADMIN, OPERATIONS): marks a rider trip as held at the hub, or releases it.
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const staff = await staffFrom(request, "fulfillment.write", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, heldAtHubInput);
  return jsonResponse(await setFulfillmentHeldAtHub(staff, { orderId, ...body }, key, ctx.requestId), { requestId: ctx.requestId });
});
