import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { cancelSuspendedSliceInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { cancelSuspendedSliceAndDispatch } from "@/modules/orders/slice-commands";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract cancelSuspendedOrderSlice (CC-54; ADMIN, OPERATIONS): cancels a suspended shop's part of
// an order so the rest can still be delivered.
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const staff = await staffFrom(request, "orders.cancel", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, cancelSuspendedSliceInput);
  return jsonResponse(await cancelSuspendedSliceAndDispatch(staff, { orderId, ...body }, key, ctx.requestId), { requestId: ctx.requestId });
});
