import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { saveShopInput } from "@/server/http/schemas";
import { guestFrom } from "@/server/http/session";
import { rateLimit } from "@/server/http/rate-limit";
import { saveShopForLater } from "@/modules/cart/cart";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";

export const dynamic = "force-dynamic";

// CC-55: set one shop's lines aside in this session's saved cart.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const session = await guestFrom(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, saveShopInput);
  await rateLimit("cart", session.id);
  return jsonResponse(await saveShopForLater(session, body, key), { requestId: ctx.requestId });
});
