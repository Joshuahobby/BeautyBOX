import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertShopperGoogleOn, SHOPPER_OAUTH_INTENT_COOKIE, shopperOAuthIntentCookieOptions, startShopperGoogle } from "@/modules/customers/google";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertSameOrigin, clientAddress, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";

export const dynamic = "force-dynamic";

const input = z.strictObject({ turnstileToken: z.string().min(1).max(2048) });

// Shopper Google sign-in, step 1 (DR-199): after the security check, a signed ten-minute intent cookie for
// /login/google/callback. 404 while accounts or SHOPPER_GOOGLE_SIGN_IN are off, before anything else is read.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  await assertShopperGoogleOn();
  assertSameOrigin(request);
  validateIdempotencyKey(idempotencyKeyFrom(request));
  const { cookie, attempt } = await startShopperGoogle(await readJson(request, input), { remoteIp: clientAddress(request) });
  const response = jsonResponse({ status: "READY", attempt }, { requestId: ctx.requestId });
  response.cookies.set(SHOPPER_OAUTH_INTENT_COOKIE, cookie, shopperOAuthIntentCookieOptions());
  return response;
});
