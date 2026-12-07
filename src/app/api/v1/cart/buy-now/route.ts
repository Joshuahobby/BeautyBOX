import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { buyNowCartInput } from "@/server/http/schemas";
import { guestFrom } from "@/server/http/session";
import { rateLimit } from "@/server/http/rate-limit";
import { buyNowCart } from "@/modules/cart/cart";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";

export const dynamic = "force-dynamic";

// CC-34 (DR-099): Buy Now checks out only this option; the cart's other lines are set aside.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const session = await guestFrom(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, buyNowCartInput);
  await rateLimit("cart", session.id);
  return jsonResponse(await buyNowCart(session, body, key), { requestId: ctx.requestId });
});
