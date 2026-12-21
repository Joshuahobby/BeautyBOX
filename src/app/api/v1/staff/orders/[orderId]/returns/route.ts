import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { recordReturnInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { getOrderReturns } from "@/modules/returns/read";
import { acceptReturn } from "@/modules/returns/returns";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract listOrderReturns (CC-53): the units still returnable per line and the returns already
// recorded, for the "Record a return" dialog.
export const GET = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const staff = await staffFrom(request, "orders.read", ctx.requestId);
  return jsonResponse(await getOrderReturns(staff, orderId), { requestId: ctx.requestId });
});

// Contract recordOrderReturn (CC-53): one return, idempotent by key. With `dryRun: true` the same
// request computes the refund and writes nothing (answers 200 instead of 201). The capability is
// checked before the body is read; acceptReturn re-checks capabilities, the policy and the money.
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const staff = await staffFrom(request, "fulfillment.write", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, recordReturnInput);
  const view = await acceptReturn(staff, { orderId, ...body }, key, ctx.requestId);
  return jsonResponse(view, { status: body.dryRun ? 200 : 201, requestId: ctx.requestId });
});
