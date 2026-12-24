import type { NextRequest } from "next/server";
import { claimOrder } from "@/modules/customers/claims";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, withApi } from "@/server/http/api";
import { requireCustomer } from "@/server/http/customer";
import { rateLimit } from "@/server/http/rate-limit";
import { viewerFrom } from "@/server/http/session";

export const dynamic = "force-dynamic";

// Saves an order this browser can open to the signed-in account (DR-200). An order it cannot open is 404,
// like one that does not exist.
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  const customer = await requireCustomer(request);
  assertSameOrigin(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  await rateLimit("account", "customer:" + customer.customerId);
  return jsonResponse(await claimOrder(customer, orderId, await viewerFrom(request, customer), key, ctx.requestId), { requestId: ctx.requestId });
});
