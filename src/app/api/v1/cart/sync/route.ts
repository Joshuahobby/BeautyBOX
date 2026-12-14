import { z } from "zod";
import {
  assertSameOrigin,
  idempotencyKeyFrom,
  jsonResponse,
  readJson,
  withApi,
} from "@/server/http/api";
import { guestFrom } from "@/server/http/session";
import { rateLimit } from "@/server/http/rate-limit";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { syncCartLine } from "@/modules/cart/cart";

const input = z.strictObject({
  cartId: z.uuid(),
  variantId: z.uuid(),
  expectedVersion: z.number().int().min(0),
  quantity: z.number().int().min(0).max(99),
  seenPrice: z.number().int().nonnegative(),
});

export const POST = withApi(async (request, _params, ctx) => {
  assertSameOrigin(request);
  const guest = await guestFrom(request);
  await rateLimit("cart", guest.id);
  const body = await readJson(request, input);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  return jsonResponse(await syncCartLine(guest, body, key), {
    requestId: ctx.requestId,
  });
});
