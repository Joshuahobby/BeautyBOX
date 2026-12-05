import type { NextRequest } from "next/server";
import { jsonResponse, withApi, assertSameOrigin } from "@/server/http/api";
import { guestFrom } from "@/server/http/session";
import { getCartView, clearCart } from "@/modules/cart/cart";
import { clearCartInput } from "@/server/http/schemas";
import { rateLimit } from "@/server/http/rate-limit";
import { idempotencyKeyFrom, readJson } from "@/server/http/api";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";

export const dynamic = "force-dynamic";

export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const session = await guestFrom(request);
  return jsonResponse(await getCartView(session), { requestId: ctx.requestId });
});

export const DELETE = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const session = await guestFrom(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, clearCartInput);
  await rateLimit("cart", session.id);
  return jsonResponse(await clearCart(session, body, key), {
    requestId: ctx.requestId,
  });
});
