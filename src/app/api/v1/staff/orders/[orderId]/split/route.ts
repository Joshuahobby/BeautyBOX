import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { splitTripInput } from "@/server/http/staff-schemas";
import { splitOverrideFulfillment } from "@/modules/fulfillment/stops";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract splitOrderTrip (CC-54; ADMIN, OPERATIONS): moves the named shops' pickups to a new rider trip.
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const staff = await staffFrom(request, "fulfillment.write", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, splitTripInput);
  return jsonResponse(await splitOverrideFulfillment(staff, { orderId, ...body }, key, ctx.requestId), { status: 201, requestId: ctx.requestId });
});
