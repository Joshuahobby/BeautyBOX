import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { connectGoogleWithCode, assertShopperGoogleOn, GOOGLE_CONNECT_COOKIE, googleConnectCookieOptions } from "@/modules/customers/google";
import { ACCOUNT_COOKIE, assertShopperAccountsOn, signInWithCode, signOut } from "@/modules/customers/identity";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertSameOrigin, clientAddress, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import {
  clearAccountCookie, clearCodeBrowserCookie, CODE_BROWSER_COOKIE, customerFrom, KNOWN_BROWSER_COOKIE, rememberBrowser, setAccountCookie,
} from "@/server/http/customer";
import { rateLimit } from "@/server/http/rate-limit";
import { viewerFrom } from "@/server/http/session";

export const dynamic = "force-dynamic";

const input = z.strictObject({
  codeId: z.uuid(), code: z.string().regex(/^[0-9]{6}$/), purpose: z.enum(["SIGN_IN", "CONNECT_GOOGLE"]).default("SIGN_IN"),
});

// Who is signed in as a shopper in this browser; `customer: null` for a guest.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  await assertShopperAccountsOn();
  const customer = await customerFrom(request);
  await rateLimit("account", customer ? "customer:" + customer.customerId : "ip:" + clientAddress(request));
  const response = jsonResponse(
    { customer: customer && { email: customer.email, displayName: customer.displayName } }, { requestId: ctx.requestId },
  );
  if (!customer && request.cookies.has(ACCOUNT_COOKIE)) clearAccountCookie(response);
  return response;
});

// Signs in with an e-mailed code (DR-199). The code works once, so a repeated request never opens a second
// session: the Idempotency-Key is required but a used code answers 401, not a replay with the token.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  await assertShopperAccountsOn();
  assertSameOrigin(request);
  validateIdempotencyKey(idempotencyKeyFrom(request));
  await rateLimit("account", "ip:" + clientAddress(request));
  const { purpose, ...code } = await readJson(request, input);
  // Without the cookie the empty token matches no code, and the answer is the same as for a wrong one.
  const proof = {
    ...code, browserToken: request.cookies.get(CODE_BROWSER_COOKIE)?.value ?? "", knownBrowser: request.cookies.get(KNOWN_BROWSER_COOKIE)?.value,
  };
  const meta = { previousToken: request.cookies.get(ACCOUNT_COOKIE)?.value, requestId: ctx.requestId };
  if (purpose === "CONNECT_GOOGLE") await assertShopperGoogleOn();
  const signedIn = purpose === "CONNECT_GOOGLE"
    ? await connectGoogleWithCode({ ...proof, sealedProof: request.cookies.get(GOOGLE_CONNECT_COOKIE)?.value }, meta)
    : await signInWithCode(proof, meta);
  const response = jsonResponse({ customer: signedIn.customer }, { requestId: ctx.requestId });
  setAccountCookie(response, signedIn.token, signedIn.expiresAt);
  rememberBrowser(request, response, signedIn.customer.email);
  clearCodeBrowserCookie(response);
  if (purpose === "CONNECT_GOOGLE") response.cookies.set(GOOGLE_CONNECT_COOKIE, "", { ...googleConnectCookieOptions(), maxAge: 0 });
  return response;
});

// Signs out of this browser, which then no longer opens the paid orders in the account either. The cart is a
// guest session of its own and stays, with an unpaid checkout. Repeating it changes nothing.
export const DELETE = withApi(async (request: NextRequest, _params, ctx) => {
  await assertShopperAccountsOn();
  assertSameOrigin(request);
  validateIdempotencyKey(idempotencyKeyFrom(request));
  // Counted per shopper, so a busy shared network cannot keep anybody signed in.
  const customer = await customerFrom(request);
  await rateLimit("account", customer ? "customer:" + customer.customerId : "ip:" + clientAddress(request));
  if (customer) await signOut(customer, await viewerFrom(request, customer), ctx.requestId);
  const response = new NextResponse(null, { status: 204, headers: { "Cache-Control": "private, no-store, max-age=0" } });
  clearAccountCookie(response);
  return response;
});
