import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import type { CookieAccess } from "@/adapters/auth/types";
import {
  assertShopperGoogleOn, completeShopperGoogle, GOOGLE_CONNECT_COOKIE, googleConnectCookieOptions, SHOPPER_OAUTH_INTENT_COOKIE,
  SHOPPER_OAUTH_REDIRECTS, shopperOAuthIntentCookieOptions, type GoogleReturn,
} from "@/modules/customers/google";
import { ACCOUNT_COOKIE, closeReplacedAccount } from "@/modules/customers/identity";
import { isDomainError } from "@/modules/shared/errors";
import { serverEnv } from "@/server/env";
import { clientAddress } from "@/server/http/api";
import { rememberBrowser, setAccountCookie } from "@/server/http/customer";
import { rateLimit } from "@/server/http/rate-limit";
import { viewerFrom } from "@/server/http/session";
import { logEvent } from "@/server/log";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" };

/** The PKCE verifier @supabase/ssr stored when this sign-in began, possibly split into numbered parts. */
const VERIFIER = /-code-verifier(?:\.\d+)?$/;

// Shopper Google sign-in, step 2 (DR-199). The exchange sees only the PKCE verifier among the cookies, and
// of what it writes only the removal of that verifier is passed on. So the Supabase session it opens never
// reaches the browser, and a seller or staff session in the same browser is neither read, replaced nor ended.
// The answer is one of the fixed paths on APP_ORIGIN; nothing in the request chooses it.
export async function GET(request: NextRequest) {
  try {
    await assertShopperGoogleOn();
  } catch (error) {
    if (isDomainError(error) && error.httpStatus === 404) return new NextResponse(null, { status: 404, headers: NO_STORE });
    throw error;
  }
  const requestId = randomUUID();
  const verifiers = request.cookies.getAll().filter((cookie) => VERIFIER.test(cookie.name));
  const written: Parameters<NonNullable<CookieAccess["setAll"]>>[0] = [];
  const query = request.nextUrl.searchParams;
  let result: GoogleReturn;
  try {
    await rateLimit("account", "ip:" + clientAddress(request));
    result = await completeShopperGoogle(
      {
        cookies: { getAll: () => verifiers, setAll: (list) => { written.push(...list); } }, headers: request.headers,
        code: query.get("code"), attempt: query.get("attempt"), providerError: query.get("error_code") ?? query.get("error"),
      },
      request.cookies.get(SHOPPER_OAUTH_INTENT_COOKIE)?.value,
      { previousToken: request.cookies.get(ACCOUNT_COOKIE)?.value, requestId },
    );
    // Coming from Google the browser sends bb_guest but not the bb_order_ cookies, which are SameSite=Strict.
    if (result.signedIn) await closeReplacedAccount(result.signedIn, () => viewerFrom(request, null), requestId);
  } catch (error) {
    // The error code only: never a message or an e-mail address.
    logEvent("warn", "shopper_oauth_callback_failed", { requestId, code: isDomainError(error) ? error.code : "UNEXPECTED" });
    result = { redirectTo: SHOPPER_OAUTH_REDIRECTS.unavailable };
  }
  const response = NextResponse.redirect(new URL(result.redirectTo, serverEnv().APP_ORIGIN), { status: 303, headers: NO_STORE });
  for (const cookie of written) {
    if (VERIFIER.test(cookie.name) && !cookie.value) response.cookies.set(cookie.name, "", { ...cookie.options, maxAge: 0 });
  }
  if (result.signedIn) {
    setAccountCookie(response, result.signedIn.token, result.signedIn.expiresAt);
    rememberBrowser(request, response, result.signedIn.customer.email);
  }
  if (result.connect) response.cookies.set(GOOGLE_CONNECT_COOKIE, result.connect, googleConnectCookieOptions());
  // A stale return leaves a newer attempt's cookie alone.
  if (result.redirectTo !== SHOPPER_OAUTH_REDIRECTS.restart) {
    response.cookies.set(SHOPPER_OAUTH_INTENT_COOKIE, "", { ...shopperOAuthIntentCookieOptions(), maxAge: 0 });
  }
  return response;
}
