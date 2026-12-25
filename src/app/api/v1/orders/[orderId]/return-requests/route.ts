import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, clientAddress, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { rateLimit } from "@/server/http/rate-limit";
import { returnRequestInput } from "@/server/http/schemas";
import { viewerFrom } from "@/server/http/session";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertReturnRequestsOn, createReturnRequest, getReturnOptions } from "@/modules/returns/requests";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// What can still be sent back, until when, and the requests so far (Phase 2 M4b, DR-203).
// Goes on while the switch is off if somebody has asked on this order.
export const GET = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  await assertReturnRequestsOn({ orderId, viewer: () => viewerFrom(request) });
  await rateLimit("statusRead", clientAddress(request));
  return jsonResponse(await getReturnOptions(await viewerFrom(request), orderId), { requestId: ctx.requestId });
});

// Asks for a return. Nothing is refunded by it: Operations decides, and records what comes back.
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  await assertReturnRequestsOn();
  assertSameOrigin(request);
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  await rateLimit("orderAction", clientAddress(request));
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, returnRequestInput);
  return jsonResponse(await createReturnRequest(await viewerFrom(request), orderId, body, key, ctx.requestId), { status: 201, requestId: ctx.requestId });
});
