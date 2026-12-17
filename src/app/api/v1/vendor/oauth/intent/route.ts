import type { NextRequest } from "next/server";
import { notFound } from "@/modules/shared/errors";
import { vendorGoogleSignInEnabled } from "@/modules/vendors/identity";
import { OAUTH_INTENT_COOKIE, startVendorOAuth, vendorOAuthIntentCookieOptions } from "@/modules/vendors/oauth";
import { assertSameOrigin, clientAddress, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorOAuthIntentInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Seller Google sign-in, step 1 (DR-162): after the security check, a signed ten-minute intent cookie
// for /vendor/auth/callback. 404 while VENDOR_GOOGLE_SIGN_IN is off, before anything else is read.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  if (!vendorGoogleSignInEnabled()) throw notFound();
  assertSameOrigin(request);
  const body = await readJson(request, vendorOAuthIntentInput);
  const { cookie } = await startVendorOAuth(body, { remoteIp: clientAddress(request), requestId: ctx.requestId });
  const response = jsonResponse({ status: "READY", attempt: cookie.split(".")[3] }, { requestId: ctx.requestId });
  response.cookies.set(OAUTH_INTENT_COOKIE, cookie, vendorOAuthIntentCookieOptions());
  return response;
});
