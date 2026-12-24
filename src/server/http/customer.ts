import "server-only";
import type { NextRequest, NextResponse } from "next/server";
import { CODE_SECONDS } from "@/modules/customers/codes";
import { ACCOUNT_COOKIE, assertShopperAccountsOn, resolveCustomer, type CustomerContext } from "@/modules/customers/identity";
import { knownBrowserNonce, newKnownBrowser } from "@/modules/customers/limit-keys";
import { DomainError } from "@/modules/shared/errors";
import { newOpaqueToken } from "@/server/crypto";
import { serverEnv } from "@/server/env";

/** Ties an e-mailed code to the browser that asked for it. Only the account API ever receives it. */
export const CODE_BROWSER_COOKIE = "bb_code";
/** Limits of its own for a browser that signed in to an address before; never proof of identity (limit-keys.ts). */
export const KNOWN_BROWSER_COOKIE = "bb_known";
/** Readable by the page and proves nothing: it only says that asking for the session is worth a request. */
export const ACCOUNT_HINT_COOKIE = "bb_account_hint";

const secure = () => serverEnv().APP_ORIGIN.startsWith("https://");

/** The signed-in shopper, or null (also while shopper accounts are off). */
export function customerFrom(request: NextRequest): Promise<CustomerContext | null> {
  return resolveCustomer(request.cookies.get(ACCOUNT_COOKIE)?.value);
}

/** The signed-in shopper. 404 while shopper accounts are off, 401 SESSION_ENDED when nobody is signed in. */
export async function requireCustomer(request: NextRequest): Promise<CustomerContext> {
  await assertShopperAccountsOn();
  const customer = await customerFrom(request);
  if (!customer) throw new DomainError("UNAUTHORIZED", "Sign in to continue.", { reason: "SESSION_ENDED" });
  return customer;
}

export function setAccountCookie(response: NextResponse, token: string, expiresAt: Date) {
  const options = { secure: secure(), sameSite: "lax" as const, path: "/", expires: expiresAt };
  response.cookies.set(ACCOUNT_COOKIE, token, { ...options, httpOnly: true });
  response.cookies.set(ACCOUNT_HINT_COOKIE, "1", options);
}

export function clearAccountCookie(response: NextResponse) {
  const options = { secure: secure(), sameSite: "lax" as const, path: "/", maxAge: 0 };
  response.cookies.set(ACCOUNT_COOKIE, "", { ...options, httpOnly: true });
  response.cookies.set(ACCOUNT_HINT_COOKIE, "", options);
}

/** This browser's code token, or a new one. A kept token lets the one-minute wait and "resend" work. */
export function codeBrowserToken(request: NextRequest): string {
  const current = request.cookies.get(CODE_BROWSER_COOKIE)?.value;
  return current && /^[\w-]{43}$/.test(current) ? current : newOpaqueToken();
}

export function setCodeBrowserCookie(response: NextResponse, token: string) {
  response.cookies.set(CODE_BROWSER_COOKIE, token, {
    httpOnly: true, secure: secure(), sameSite: "lax", path: "/api/v1/account", maxAge: CODE_SECONDS,
  });
}

export function clearCodeBrowserCookie(response: NextResponse) {
  response.cookies.set(CODE_BROWSER_COOKIE, "", { httpOnly: true, secure: secure(), sameSite: "lax", path: "/api/v1/account", maxAge: 0 });
}

/** After a sign-in: keeps this browser's cookie when it is for this address, else makes a new one (180 days). */
export function rememberBrowser(request: NextRequest, response: NextResponse, email: string) {
  if (knownBrowserNonce(request.cookies.get(KNOWN_BROWSER_COOKIE)?.value, email)) return;
  response.cookies.set(KNOWN_BROWSER_COOKIE, newKnownBrowser(email), {
    httpOnly: true, secure: secure(), sameSite: "lax", path: "/api/v1/account", maxAge: 180 * 86_400,
  });
}
