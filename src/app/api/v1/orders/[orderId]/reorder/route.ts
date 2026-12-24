import type { NextRequest } from "next/server";
import { reorder } from "@/modules/cart/reorder";
import { assertShopperAccountsOn } from "@/modules/customers/identity";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { rateLimit } from "@/server/http/rate-limit";
import { clearCartInput } from "@/server/http/schemas";
import { guestFrom, viewerFrom } from "@/server/http/session";

export const dynamic = "force-dynamic";

// Adds the items of an order the shopper may open to this browser's cart, at today's price (DR-201). It
// comes with shopper accounts, but an account is not needed: a private link is enough.
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  await assertShopperAccountsOn();
  assertSameOrigin(request);
  const session = await guestFrom(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, clearCartInput);
  await rateLimit("cart", session.id);
  return jsonResponse(await reorder(session, await viewerFrom(request), orderId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
