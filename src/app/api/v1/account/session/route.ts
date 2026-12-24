import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { connectGoogleWithCode, assertShopperGoogleOn, GOOGLE_CONNECT_COOKIE, googleConnectCookieOptions } from "@/modules/customers/google";
import {
  ACCOUNT_COOKIE, assertShopperAccountsOn, closeEndedSession, closeReplacedAccount, sessionEnded, signInWithCode, signOut, signOutEverywhere,
} from "@/modules/customers/identity";
import { sessionSubject } from "@/modules/customers/limit-keys";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { DomainError } from "@/modules/shared/errors";
import { assertSameOrigin, clientAddress, errorResponse, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import {
  clearAccountCookie, clearCodeBrowserCookie, CODE_BROWSER_COOKIE, KNOWN_BROWSER_COOKIE, rememberBrowser, sessionFrom, setAccountCookie,
} from "@/server/http/customer";
import { rateLimit } from "@/server/http/rate-limit";
import { viewerFrom } from "@/server/http/session";

export const dynamic = "force-dynamic";

const input = z.strictObject({
  codeId: z.uuid(), code: z.string().regex(/^[0-9]{6}$/), purpose: z.enum(["SIGN_IN", "CONNECT_GOOGLE"]).default("SIGN_IN"),
});

// Who is signed in as a shopper in this browser; `customer: null` for a guest. When the session ended elsewhere,
// this browser leaves the account now, as by signing out here. If a row is busy the answer still comes, but the
// cookies stay, so that the next request tries again.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  await assertShopperAccountsOn();
  const { customer, ended } = await sessionFrom(request);
  await rateLimit("account", customer ? sessionSubject(customer) : "ip:" + clientAddress(request));
  const closed = !ended || (await closeEndedSession(ended, () => viewerFrom(request, null), ctx.requestId));
  const response = jsonResponse(
    { customer: customer && { email: customer.email, displayName: customer.displayName } }, { requestId: ctx.requestId },
  );
  if (!customer && closed && request.cookies.has(ACCOUNT_COOKIE)) clearAccountCookie(response);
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
  await closeReplacedAccount(signedIn, () => viewerFrom(request, null), ctx.requestId);
  const response = jsonResponse({ customer: signedIn.customer }, { requestId: ctx.requestId });
  setAccountCookie(response, signedIn.token, signedIn.expiresAt);
  rememberBrowser(request, response, signedIn.customer.email);
  clearCodeBrowserCookie(response);
  if (purpose === "CONNECT_GOOGLE") response.cookies.set(GOOGLE_CONNECT_COOKIE, "", { ...googleConnectCookieOptions(), maxAge: 0 });
  return response;
});

/** Nothing, or exactly `everywhere=true`. A mistyped one must not end only this session without a word. */
function wantsEverywhere(request: NextRequest): boolean {
  const query = [...request.nextUrl.searchParams];
  if (query.length === 0) return false;
  if (query.length === 1 && query[0]![0] === "everywhere" && query[0]![1] === "true") return true;
  throw new DomainError("VALIDATION_ERROR", "Check the highlighted details.", {
    fieldErrors: [{ field: "everywhere", message: "Use everywhere=true, or leave it out." }],
  });
}

// Signs out of this browser, or with ?everywhere=true of every browser. This browser then no longer opens
// the orders in the account either, and its checkout loses the personal details. The cart is a guest session
// of its own and stays. Repeating it changes nothing, but ?everywhere=true needs a live session: without one
// it could end nothing, so it answers 401 (and still clears the cookies) instead of claiming that it did.
// With the cookie of a session that ended elsewhere, this browser leaves the account as in GET.
export const DELETE = withApi(async (request: NextRequest, _params, ctx) => {
  await assertShopperAccountsOn();
  assertSameOrigin(request);
  validateIdempotencyKey(idempotencyKeyFrom(request));
  const everywhere = wantsEverywhere(request);
  // Counted per session, so neither a busy shared network nor another session can keep anybody signed in.
  const { customer, ended } = await sessionFrom(request);
  await rateLimit("account", customer ? sessionSubject(customer) : "ip:" + clientAddress(request));
  const closed = !ended || (await closeEndedSession(ended, () => viewerFrom(request, null), ctx.requestId));
  if (customer) await (everywhere ? signOutEverywhere : signOut)(customer, await viewerFrom(request, customer), ctx.requestId);
  const response = everywhere && !customer
    ? errorResponse(sessionEnded(), ctx.requestId)
    : new NextResponse(null, { status: 204, headers: { "Cache-Control": "private, no-store, max-age=0" } });
  if (closed) clearAccountCookie(response);
  return response;
});
