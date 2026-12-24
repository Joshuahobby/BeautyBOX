import type { NextRequest } from "next/server";
import { z } from "zod";
import { requestShopperCode } from "@/modules/customers/codes";
import { assertShopperGoogleOn, GOOGLE_CONNECT_COOKIE, googleConnectCookieOptions, openGoogleProof, renewGoogleProof } from "@/modules/customers/google";
import { assertShopperAccountsOn } from "@/modules/customers/identity";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertSameOrigin, clientAddress, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { codeBrowserToken, KNOWN_BROWSER_COOKIE, setCodeBrowserCookie } from "@/server/http/customer";

export const dynamic = "force-dynamic";

const turnstileToken = z.string().min(1).max(2048);
const input = z.union([
  z.strictObject({ purpose: z.literal("SIGN_IN").optional(), email: z.string().trim().toLowerCase().pipe(z.email().max(254)), turnstileToken }),
  z.strictObject({ purpose: z.literal("CONNECT_GOOGLE"), turnstileToken }),
]);

// E-mails a 6-digit code (DR-199). The same 202 answer for every address: new, known, staff or seller.
// CONNECT_GOOGLE takes the address from the Google return in this browser, never from the request.
// A repeat is held back by the one-minute wait, so the Idempotency-Key is required but not replayed.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  await assertShopperAccountsOn();
  assertSameOrigin(request);
  validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, input);
  const sealed = request.cookies.get(GOOGLE_CONNECT_COOKIE)?.value;
  if (body.purpose === "CONNECT_GOOGLE") await assertShopperGoogleOn();
  const email = body.purpose === "CONNECT_GOOGLE" ? openGoogleProof(sealed).email : body.email;
  const browserToken = codeBrowserToken(request);
  const issued = await requestShopperCode(
    { purpose: body.purpose ?? "SIGN_IN", email, turnstileToken: body.turnstileToken, browserToken, knownBrowser: request.cookies.get(KNOWN_BROWSER_COOKIE)?.value },
    { remoteIp: clientAddress(request) },
  );
  const response = jsonResponse(
    {
      codeId: issued.codeId, expiresAt: issued.expiresAt.toISOString(), resendAfterSeconds: issued.resendAfterSeconds,
      message: "Check your inbox for a 6-digit code. If it is not there, look in Spam or Promotions.",
    },
    { status: 202, requestId: ctx.requestId },
  );
  setCodeBrowserCookie(response, browserToken);
  if (body.purpose === "CONNECT_GOOGLE") response.cookies.set(GOOGLE_CONNECT_COOKIE, renewGoogleProof(sealed), googleConnectCookieOptions());
  return response;
});
