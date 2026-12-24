import "server-only";
import { createHmac } from "node:crypto";
import { turnstileAdapter } from "@/adapters/registry";
import { SupabaseVendorOAuthExchanger } from "@/adapters/auth/supabase";
import { TestVendorOAuthExchanger } from "@/adapters/auth/test";
import type { AuthInput, VendorOAuthExchanger, VendorOAuthSession } from "@/adapters/auth/types";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { identityMatch } from "@/modules/shared/personas";
import { constantTimeEqual, newOpaqueToken } from "@/server/crypto";
import { db } from "@/server/db";
import { serverEnv } from "@/server/env";
import { rateLimit } from "@/server/http/rate-limit";
import { logEvent } from "@/server/log";
import { vendorFirstFactor, vendorGoogleSignInEnabled } from "./identity";
import { registerGoogleVendorAccount } from "./onboarding";

// Seller Google sign-in (Phase 2 M2b, DR-162), inert until the founder adds keys and turns on
// VENDOR_GOOGLE_SIGN_IN. The browser first passes the security check and asks for an intent, a signed
// HttpOnly cookie that says what the sign-in is for. It then goes to Google through Supabase (PKCE) and
// comes back to /vendor/auth/callback, where the server exchanges the code itself and decides here:
//   - Google is a seller's first factor only for a membership created through Google. No automatic
//     linking: a Google session on a password membership is refused and changes nothing.
//   - The e-mail must be verified on the Google identity the provider issued (never user_metadata).
//   - No staff member may sign in as a seller, and no membership is ever moved by name or e-mail.
// Every answer is one of the fixed paths below; nothing in the request chooses where it leads.

export const OAUTH_INTENT_COOKIE = "bb_vendor_oauth";
export const OAUTH_INTENT_SECONDS = 600;
export const OAUTH_CALLBACK_PATH = "/vendor/auth/callback";
/**
 * The security check's action (the widget sends the same name). On /sell the Google button uses the
 * sign-up form's own check, so one form has one check; the sign-in page has its own for Google.
 */
export const oauthTurnstileAction = (purpose: "signin" | "signup") => (purpose === "signup" ? "vendor_signup" : "vendor_google");

export const OAUTH_REDIRECTS = {
  workspace: "/vendor",
  apply: "/sell",
  noAccount: "/vendor/sign-in?error=no-account",
  notAllowed: "/vendor/sign-in?error=not-allowed",
  usePassword: "/vendor/sign-in?error=use-password",
  restart: "/vendor/sign-in?error=restart",
  cancelled: "/vendor/sign-in?error=cancelled",
  unavailable: "/vendor/sign-in?error=unavailable",
} as const;
export type VendorOAuthRedirect = (typeof OAUTH_REDIRECTS)[keyof typeof OAUTH_REDIRECTS];

export type VendorOAuthPurpose = "signin" | "signup";

/** HttpOnly, SameSite=Lax (sent on the top-level return from Google), only to /vendor/auth, ten minutes. */
export function vendorOAuthIntentCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: serverEnv().APP_ORIGIN.startsWith("https://"),
    path: "/vendor/auth",
    maxAge: OAUTH_INTENT_SECONDS,
  };
}

function intentMac(purpose: string, expires: string, nonce: string) {
  return createHmac("sha256", serverEnv().TOKEN_HASH_SECRET)
    .update(`bb-vendor-oauth-intent|v1|${purpose}|${expires}|${nonce}`, "utf8")
    .digest("base64url");
}

/** `v1.<purpose>.<expires, Unix seconds>.<nonce>.<HMAC>`, keyed with TOKEN_HASH_SECRET. */
export function issueVendorOAuthIntent(purpose: VendorOAuthPurpose): string {
  const expires = String(Math.floor(now().getTime() / 1000) + OAUTH_INTENT_SECONDS);
  const nonce = newOpaqueToken(16);
  return ["v1", purpose, expires, nonce, intentMac(purpose, expires, nonce)].join(".");
}

export function readVendorOAuthIntent(value: string | undefined | null): { purpose: VendorOAuthPurpose; nonce: string } | null {
  const parts = value?.split(".") ?? [];
  if (parts.length !== 5) return null;
  const [version, purpose, expires, nonce, mac] = parts as [string, string, string, string, string];
  if (version !== "v1" || (purpose !== "signin" && purpose !== "signup") || !/^\d{1,12}$/.test(expires) || !nonce) return null;
  if (!constantTimeEqual(mac, intentMac(purpose, expires, nonce))) return null;
  if (Number(expires) * 1000 <= now().getTime()) return null;
  return { purpose, nonce };
}

/**
 * POST /vendor/oauth/intent. Refused (404) while the switch is off. Sign-up also needs seller
 * applications to be open. Every intent needs a passed security check.
 */
export async function startVendorOAuth(
  input: { purpose: VendorOAuthPurpose; turnstileToken: string },
  meta: { remoteIp: string; requestId: string | null },
): Promise<{ cookie: string }> {
  if (!vendorGoogleSignInEnabled()) throw notFound();
  await rateLimit("vendorOAuth", "ip:" + meta.remoteIp);
  if (input.purpose === "signup" && !(await currentSettings()).vendorSignupEnabled) {
    throw new DomainError("FORBIDDEN", "Vendor sign-up is not open yet.");
  }
  const human = await turnstileAdapter().verify({ token: input.turnstileToken, expectedAction: oauthTurnstileAction(input.purpose), remoteIp: meta.remoteIp });
  if (!human) throw new DomainError("FORBIDDEN", "We could not verify that you are not a robot. Please try again.");
  return { cookie: issueVendorOAuthIntent(input.purpose) };
}

/** The server-side Google exchange. Shoppers use it too (DR-199), only to read the Google identity. */
export function oauthExchanger(): VendorOAuthExchanger | null {
  const env = serverEnv();
  if (env.STAFF_AUTH_PROVIDER === "supabase") {
    return new SupabaseVendorOAuthExchanger(env.NEXT_PUBLIC_SUPABASE_URL!, env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!);
  }
  if (env.STAFF_AUTH_PROVIDER === "test" && env.APP_ENV === "test") return new TestVendorOAuthExchanger();
  return null;
}

/** A shop name from Google's name for the account, else the e-mail's local part (the seller edits it later). */
function shopName(name: string | null, email: string): string {
  const clean = (value: string) => value.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80).trim();
  const fromName = name ? clean(name) : "";
  if (fromName.length >= 2) return fromName;
  const local = clean(email.split("@")[0] ?? "");
  return local.length >= 2 ? local : "My shop";
}

type Decision = { redirectTo: VendorOAuthRedirect; keepSession: boolean };
const refuse = (redirectTo: VendorOAuthRedirect): Decision => ({ redirectTo, keepSession: false });

async function decide(session: VendorOAuthSession, purpose: VendorOAuthPurpose, meta: { requestId: string | null }): Promise<Decision> {
  const { claims, google } = session;
  // Only an oauth session from a Google-only account (at most an e-mail identity besides) gets this far.
  if (vendorFirstFactor(claims, true) !== "google" || !claims.sessionId) return refuse(OAUTH_REDIRECTS.notAllowed);
  if (!google?.emailVerified) return refuse(OAUTH_REDIRECTS.notAllowed);
  const identity = { authUserId: claims.authUserId, email: google.email };
  // Cross-role: a staff account (or a staff e-mail) never signs in as a seller.
  if (await db().staffMember.findFirst({ where: identityMatch(identity), select: { id: true } })) {
    return refuse(OAUTH_REDIRECTS.notAllowed);
  }
  const member = await db().sellerMembership.findUnique({ where: { authUserId: claims.authUserId }, select: { signupMethod: true } });
  if (member) {
    // No automatic linking: a password shop (NULL counts as PASSWORD) keeps its password sign-in.
    if (member.signupMethod !== "GOOGLE") return refuse(OAUTH_REDIRECTS.usePassword);
    return { redirectTo: purpose === "signup" ? OAUTH_REDIRECTS.apply : OAUTH_REDIRECTS.workspace, keepSession: true };
  }
  // Another seller's e-mail on a different account: never reassigned, never shared.
  if (await db().sellerMembership.findFirst({ where: identityMatch(identity), select: { id: true } })) {
    return refuse(OAUTH_REDIRECTS.notAllowed);
  }
  if (purpose === "signin") return refuse(OAUTH_REDIRECTS.noAccount);
  if (!claims.oauthVerifiedAt) {
    // Without it nobody can tell whether this sign-in is older than the deletion of its identity.
    logEvent("warn", "vendor_oauth_time_missing", {});
    return refuse(OAUTH_REDIRECTS.restart);
  }
  try {
    const created = await registerGoogleVendorAccount(
      { authUserId: claims.authUserId, email: google.email, displayName: shopName(google.name, google.email), provenAt: claims.oauthVerifiedAt }, meta,
    );
    // Applications closed since the intent: /sell says so.
    return created ? { redirectTo: OAUTH_REDIRECTS.apply, keepSession: true } : refuse(OAUTH_REDIRECTS.apply);
  } catch (error) {
    // The transaction's overlap check (a staff member or seller took the account or e-mail meanwhile).
    if (error instanceof DomainError && error.code === "ACTION_NOT_ALLOWED") return refuse(OAUTH_REDIRECTS.notAllowed);
    throw error;
  }
}

/**
 * GET /vendor/auth/callback. A replaced attempt must leave the new cookie and verifier alone.
 * Never log a provider description or arbitrary query text.
 */
const providerErrors = new Set(["signup_disabled", "unexpected_failure", "server_error", "temporarily_unavailable",
  "provider_disabled", "bad_oauth_state", "bad_oauth_callback", "oauth_provider_not_supported", "invalid_request", "unauthorized_client"]);

/** Null when the person cancelled at Google; otherwise a known code that is safe to log. */
export function oauthProviderErrorCode(error: string): string | null {
  if (["access_denied", "user_cancelled", "user_canceled"].includes(error)) return null;
  return providerErrors.has(error) ? error : "OTHER_PROVIDER_ERROR";
}

export async function completeVendorOAuth(
  auth: AuthInput & { code: string | null; attempt: string | null; providerError: string | null },
  intentCookie: string | undefined,
  meta: { remoteIp: string; requestId: string | null },
): Promise<Decision> {
  if (!vendorGoogleSignInEnabled()) throw notFound();
  const intent = readVendorOAuthIntent(intentCookie);
  if (!intent || !auth.attempt || auth.attempt !== intent.nonce) return refuse(OAUTH_REDIRECTS.restart);
  if (!auth.code && auth.providerError !== null) {
    const code = oauthProviderErrorCode(auth.providerError);
    if (code === null) return refuse(OAUTH_REDIRECTS.cancelled);
    logEvent("warn", "vendor_oauth_provider_failed", { code, requestId: meta.requestId });
    return refuse(OAUTH_REDIRECTS.unavailable);
  }
  if (!auth.code || auth.code.length > 2048) return refuse(OAUTH_REDIRECTS.notAllowed);
  const exchanger = oauthExchanger();
  if (!exchanger) return refuse(OAUTH_REDIRECTS.unavailable);
  const session = await exchanger.exchange(auth.code, auth);
  if (!session) return refuse(OAUTH_REDIRECTS.notAllowed);
  try {
    const decision = await decide(session, intent.purpose, meta);
    if (!decision.keepSession) await session.discard();
    if (!decision.keepSession) logEvent("info", "vendor_oauth_refused", { redirectTo: decision.redirectTo, requestId: meta.requestId });
    return decision;
  } catch (error) {
    await session.discard();
    throw error;
  }
}
