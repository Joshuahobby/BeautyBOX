import type { NextRequest } from "next/server";
import { requestClaimCode } from "@/modules/customers/claims";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { codeBrowserToken, requireCustomer, setCodeBrowserCookie } from "@/server/http/customer";
import { rateLimit } from "@/server/http/rate-limit";
import { orderAccessLookupInput } from "@/server/http/schemas";

export const dynamic = "force-dynamic";
// The code is e-mailed after the response, which has to fit in here too.
export const maxDuration = 30;

// Sends a code to the address on an order, to save that order to this account (DR-200). The same 202 answer
// whether or not the number and phone belong to an order, and whether or not it has an address.
// A repeat is held back by the one-minute wait, so the Idempotency-Key is required but not replayed.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  const customer = await requireCustomer(request);
  assertSameOrigin(request);
  validateIdempotencyKey(idempotencyKeyFrom(request));
  await rateLimit("account", "customer:" + customer.customerId);
  const body = await readJson(request, orderAccessLookupInput);
  const browserToken = codeBrowserToken(request);
  const issued = await requestClaimCode(customer, body, browserToken);
  const response = jsonResponse(
    { ...issued, message: "If these details match an order with an e-mail address, we sent a 6-digit code to that address." },
    { status: 202, requestId: ctx.requestId },
  );
  setCodeBrowserCookie(response, browserToken);
  return response;
});
