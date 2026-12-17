import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import type { CookieAccess } from "@/adapters/auth/types";
import { DomainError } from "@/modules/shared/errors";
import { vendorGoogleSignInEnabled } from "@/modules/vendors/identity";
import {
  completeVendorOAuth, OAUTH_INTENT_COOKIE, OAUTH_REDIRECTS, vendorOAuthIntentCookieOptions, type VendorOAuthRedirect,
} from "@/modules/vendors/oauth";
import { serverEnv } from "@/server/env";
import { clientAddress } from "@/server/http/api";
import { logEvent } from "@/server/log";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" };

type PendingCookie = { name: string; value: string; options?: Record<string, unknown> };

// Seller Google sign-in, step 2 (DR-162): Google returns here through Supabase with a one-use code. The
// server exchanges it (PKCE), decides in completeVendorOAuth and redirects to one of its fixed paths on
// APP_ORIGIN; nothing in the request (a next= parameter, the Host header) chooses the destination. A
// route, not a page: it renders no seller shell, and the seller app's worker never handles it.
export async function GET(request: NextRequest) {
  if (!vendorGoogleSignInEnabled()) return new NextResponse(null, { status: 404, headers: NO_STORE });
  const requestId = randomUUID();
  const written: PendingCookie[] = [];
  const cookies: CookieAccess = { getAll: () => request.cookies.getAll(), setAll: (list) => written.push(...list) };
  let redirectTo: VendorOAuthRedirect;
  let keepSession = false;
  try {
    ({ redirectTo, keepSession } = await completeVendorOAuth(
      {
        cookies, headers: request.headers,
        code: request.nextUrl.searchParams.get("code"),
        attempt: request.nextUrl.searchParams.get("attempt"),
        providerError: request.nextUrl.searchParams.get("error_code") ?? request.nextUrl.searchParams.get("error"),
      },
      request.cookies.get(OAUTH_INTENT_COOKIE)?.value,
      { remoteIp: clientAddress(request), requestId },
    ));
  } catch (error) {
    // The error code only (for example RATE_LIMITED or a database fault as UNEXPECTED): never a message or e-mail.
    logEvent("warn", "vendor_oauth_callback_failed", { requestId, code: error instanceof DomainError ? error.code : "UNEXPECTED" });
    redirectTo = OAUTH_REDIRECTS.unavailable;
  }
  const response = NextResponse.redirect(new URL(redirectTo, serverEnv().APP_ORIGIN), { status: 303, headers: NO_STORE });
  for (const cookie of written) {
    // A refused session leaves nothing behind, even if ending it at the provider failed.
    if (keepSession) response.cookies.set(cookie.name, cookie.value, cookie.options);
    else response.cookies.set(cookie.name, "", { ...cookie.options, maxAge: 0 });
  }
  if (redirectTo !== OAUTH_REDIRECTS.restart) response.cookies.set(OAUTH_INTENT_COOKIE, "", { ...vendorOAuthIntentCookieOptions(), maxAge: 0 });
  return response;
}
