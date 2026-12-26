import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, clientAddress, idempotencyKeyFrom, jsonResponse, withApi } from "@/server/http/api";
import { rateLimit } from "@/server/http/rate-limit";
import { viewerFrom } from "@/server/http/session";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertReturnRequestsOn, cancelReturnRequest } from "@/modules/returns/requests";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// The shopper takes the request back, until a part of it has been recorded (Phase 2 M4b, DR-203). Also while the switch is
// off, if somebody has asked on this order.
export const POST = withApi<{ orderId: string; requestId: string }>(async (request: NextRequest, { orderId, requestId }, ctx) => {
  if (!z.uuid().safeParse(orderId).success || !z.uuid().safeParse(requestId).success) throw notFound();
  await assertReturnRequestsOn({ orderId, viewer: () => viewerFrom(request) });
  assertSameOrigin(request);
  await rateLimit("orderAction", clientAddress(request));
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  return jsonResponse(await cancelReturnRequest(await viewerFrom(request), orderId, requestId, key, ctx.requestId), { requestId: ctx.requestId });
});
