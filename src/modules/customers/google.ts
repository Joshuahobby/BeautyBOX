import "server-only";
import { createHmac } from "node:crypto";
import { z } from "zod";
import type { AuthInput, VendorOAuthSession } from "@/adapters/auth/types";
import { audit } from "@/modules/audit/audit";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { hasPendingIdentityDeletion, lockPersonaGrants } from "@/modules/shared/personas";
import { vendorFirstFactor } from "@/modules/vendors/identity";
import { oauthExchanger, oauthProviderErrorCode } from "@/modules/vendors/oauth";
import { constantTimeEqual, decryptField, encryptField, newOpaqueToken } from "@/server/crypto";
import { transaction } from "@/server/db";
import { serverEnv } from "@/server/env";
import { rateLimit } from "@/server/http/rate-limit";
import { logEvent } from "@/server/log";
import { assertHuman, consumeCode, proofRejected, verifyCode } from "./codes";
import { assertShopperAccountsOn, auditAccountCreated, isStaffIdentity, lockCustomer, startSignedInSession, type SignedIn } from "./identity";

// Shopper Google sign-in (Phase 2 M4a, DR-199), inert until the founder turns on SHOPPER_GOOGLE_SIGN_IN.
// It uses the seller flow's exchange (DR-162) only to learn who Google says this is. The Supabase session
// the exchange opens is always ended here and its cookies never reach the browser: what signs the shopper
// in is bb_account. If the address already has an account, Google is connected only after an e-mailed code.
// Every answer is one of the fixed paths below; nothing in the request chooses where it leads.

export const SHOPPER_OAUTH_INTENT_COOKIE = "bb_shopper_oauth";
export const GOOGLE_CONNECT_COOKIE = "bb_google_connect";
const TEN_MINUTES = 600;

export const SHOPPER_OAUTH_REDIRECTS = {
  account: "/account",
  connect: "/login?connect=google",
  staffAddress: "/login?error=staff-address",
  notAllowed: "/login?error=not-allowed",
  restart: "/login?error=restart",
  cancelled: "/login?error=cancelled",
  unavailable: "/login?error=unavailable",
} as const;
type Redirect = (typeof SHOPPER_OAUTH_REDIRECTS)[keyof typeof SHOPPER_OAUTH_REDIRECTS];

export const shopperGoogleSignInEnabled = () => serverEnv().SHOPPER_GOOGLE_SIGN_IN === "on";

export async function assertShopperGoogleOn(): Promise<void> {
  if (!shopperGoogleSignInEnabled()) throw notFound();
  await assertShopperAccountsOn();
}

const cookieOptions = (path: string) => ({
  httpOnly: true, sameSite: "lax" as const, secure: serverEnv().APP_ORIGIN.startsWith("https://"), path, maxAge: TEN_MINUTES,
});
/** Lax: sent on the top-level return from Google, and only to /login/google. */
export const shopperOAuthIntentCookieOptions = () => cookieOptions("/login/google");
export const googleConnectCookieOptions = () => cookieOptions("/api/v1/account");

function intentMac(expires: string, nonce: string) {
  // Its own context, so a seller's intent never opens a shopper account or the other way round.
  return createHmac("sha256", serverEnv().TOKEN_HASH_SECRET).update(`bb-shopper-oauth-intent|v1|${expires}|${nonce}`, "utf8").digest("base64url");
}

function readIntent(value: string | undefined): { nonce: string } | null {
  const [version, expires, nonce, mac, ...rest] = value?.split(".") ?? [];
  if (version !== "v1" || !expires || !/^\d{1,12}$/.test(expires) || !nonce || !mac || rest.length > 0) return null;
  if (!constantTimeEqual(mac, intentMac(expires, nonce)) || Number(expires) * 1000 <= now().getTime()) return null;
  return { nonce };
}

/** POST /account/google/intent, after the security check. `attempt` goes into the callback address. */
export async function startShopperGoogle(input: { turnstileToken: string }, meta: { remoteIp: string }): Promise<{ cookie: string; attempt: string }> {
  await rateLimit("account", "ip:" + meta.remoteIp);
  await assertHuman(input.turnstileToken, meta.remoteIp);
  const expires = String(Math.floor(now().getTime() / 1000) + TEN_MINUTES);
  const attempt = newOpaqueToken(16);
  return { cookie: ["v1", expires, attempt, intentMac(expires, attempt)].join("."), attempt };
}

// ---- The Google identity waiting for its code --------------------------------------------------

type GoogleProof = { email: string; subject: string; supabaseUserId: string; name: string | null };
const waiting = z.strictObject({
  kind: z.literal("bb-google-connect-v1"), expires: z.number(), email: z.string(), subject: z.string().min(1), supabaseUserId: z.uuid(),
});

/** Sealed (AES-256-GCM), so the browser can neither read nor change it. */
function sealGoogleProof(proof: GoogleProof): string {
  const { email, subject, supabaseUserId } = proof;
  return encryptField(JSON.stringify({ kind: "bb-google-connect-v1", expires: now().getTime() + TEN_MINUTES * 1000, email, subject, supabaseUserId }));
}

export function openGoogleProof(sealed: string | undefined): Omit<GoogleProof, "name"> {
  try {
    const value = waiting.parse(JSON.parse(decryptField(sealed ?? "")));
    if (value.expires > now().getTime()) return value;
  } catch {
    // Missing, changed or not ours: the same answer as an expired one.
  }
  throw proofRejected();
}

/** Restarts the ten minutes when the code is sent, so the proof lasts as long as the code. */
export const renewGoogleProof = (sealed: string | undefined) => sealGoogleProof({ ...openGoogleProof(sealed), name: null });

// ---- The return from Google ----------------------------------------------------------------------

export type GoogleReturn = { redirectTo: Redirect; signedIn?: SignedIn; connect?: string };

function googleProof({ claims, google }: VendorOAuthSession): GoogleProof | null {
  // The same rule as for sellers: a fresh oauth session of an account linked to Google and at most an e-mail
  // identity, so the oauth proof can only be Google's.
  if (vendorFirstFactor(claims, true) !== "google" || !google?.emailVerified || !google.subject) return null;
  const name = (google.name ?? "").replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80).trim();
  return { email: google.email.trim().toLowerCase(), subject: google.subject, supabaseUserId: claims.authUserId, name: name || null };
}

async function decide(proof: GoogleProof, meta: { previousToken?: string | null; requestId: string | null }): Promise<GoogleReturn> {
  return transaction(async (tx): Promise<GoogleReturn> => {
    await lockPersonaGrants(tx);
    if (await isStaffIdentity(tx, { email: proof.email, authUserId: proof.supabaseUserId })) return { redirectTo: SHOPPER_OAUTH_REDIRECTS.staffAddress };
    // This Supabase user is about to be deleted with an earlier account: do not tie a new one to it.
    if (await hasPendingIdentityDeletion(tx, { authUserId: proof.supabaseUserId, email: proof.email })) return { redirectTo: SHOPPER_OAUTH_REDIRECTS.unavailable };
    const select = { id: true } as const;
    let id = (await tx.customerProfile.findFirst({ where: { googleSubject: proof.subject, deletedAt: null }, select }))?.id;
    if (!id) {
      // No silent linking: an account that already has this address needs one e-mailed code first.
      if (await tx.customerProfile.findFirst({ where: { email: proof.email, deletedAt: null }, select })) {
        return { redirectTo: SHOPPER_OAUTH_REDIRECTS.connect, connect: sealGoogleProof(proof) };
      }
      ({ id } = await tx.customerProfile.create({
        data: { email: proof.email, displayName: proof.name, googleSubject: proof.subject, supabaseUserId: proof.supabaseUserId }, select,
      }));
      await auditAccountCreated(tx, id, "GOOGLE", meta.requestId);
    }
    if (!(await lockCustomer(tx, id))) return { redirectTo: SHOPPER_OAUTH_REDIRECTS.restart };
    const profile = await tx.customerProfile.findUniqueOrThrow({ where: { id }, select: { id: true, email: true, displayName: true } });
    const signedIn = await startSignedInSession(tx, { ...profile, email: profile.email! }, "GOOGLE", meta);
    return { redirectTo: SHOPPER_OAUTH_REDIRECTS.account, signedIn };
  });
}

/** GET /login/google/callback. Never logs a provider description or arbitrary query text. */
export async function completeShopperGoogle(
  auth: AuthInput & { code: string | null; attempt: string | null; providerError: string | null },
  intentCookie: string | undefined,
  meta: { previousToken?: string | null; requestId: string | null },
): Promise<GoogleReturn> {
  const intent = readIntent(intentCookie);
  if (!intent || !auth.attempt || !constantTimeEqual(auth.attempt, intent.nonce)) return { redirectTo: SHOPPER_OAUTH_REDIRECTS.restart };
  if (!auth.code && auth.providerError !== null) {
    const code = oauthProviderErrorCode(auth.providerError);
    if (code === null) return { redirectTo: SHOPPER_OAUTH_REDIRECTS.cancelled };
    logEvent("warn", "shopper_oauth_provider_failed", { code, requestId: meta.requestId });
    return { redirectTo: SHOPPER_OAUTH_REDIRECTS.unavailable };
  }
  if (!auth.code || auth.code.length > 2048) return { redirectTo: SHOPPER_OAUTH_REDIRECTS.notAllowed };
  const exchanger = oauthExchanger();
  if (!exchanger) return { redirectTo: SHOPPER_OAUTH_REDIRECTS.unavailable };
  const session = await exchanger.exchange(auth.code, auth);
  if (!session) return { redirectTo: SHOPPER_OAUTH_REDIRECTS.notAllowed };
  // Only the identity is needed. The provider session ends whatever is decided next.
  await session.discard();
  const proof = googleProof(session);
  if (!proof) return { redirectTo: SHOPPER_OAUTH_REDIRECTS.notAllowed };
  return decide(proof, meta);
}

/** POST /account/session with a CONNECT_GOOGLE code: the code proves the account, the sealed cookie the Google identity. */
export async function connectGoogleWithCode(
  input: { codeId: string; code: string; browserToken: string; sealedProof: string | undefined; knownBrowser?: string },
  meta: { previousToken?: string | null; requestId: string | null },
): Promise<SignedIn> {
  const { sealedProof, ...code } = input;
  const google = openGoogleProof(sealedProof);
  const proof = await verifyCode({ ...code, purpose: "CONNECT_GOOGLE" });
  return transaction(async (tx) => {
    await lockPersonaGrants(tx);
    const { email } = await consumeCode(tx, proof);
    if (email !== google.email) throw proofRejected();
    const identity = { authUserId: google.supabaseUserId, email };
    // The sign-in identity may have become a staff member's, or be on its way out, since the return from Google.
    if ((await isStaffIdentity(tx, identity)) || (await hasPendingIdentityDeletion(tx, identity))) {
      throw new DomainError("ACTION_NOT_ALLOWED", "Google cannot be connected at the moment. Please try again later.");
    }
    const found = await tx.customerProfile.findFirst({ where: { email, deletedAt: null }, select: { id: true } });
    const customer = found && (await lockCustomer(tx, found.id));
    // Deleted since, or this Google account was connected to another shopper account meanwhile.
    if (!customer || (await tx.customerProfile.findFirst({ where: { googleSubject: google.subject, id: { not: customer.id } }, select: { id: true } }))) {
      throw new DomainError("CONFLICT", "Your account changed. Please sign in again.");
    }
    // One Google account per shopper account: a second one never takes over the link.
    const { googleSubject } = await tx.customerProfile.findUniqueOrThrow({ where: { id: customer.id }, select: { googleSubject: true } });
    if (googleSubject !== null && googleSubject !== google.subject) {
      throw new DomainError("ACTION_NOT_ALLOWED", "Another Google account is already connected to this account. Sign in with that one, or with a code sent to your e-mail.");
    }
    const { displayName } = await tx.customerProfile.update({
      where: { id: customer.id },
      data: { googleSubject: google.subject, supabaseUserId: google.supabaseUserId, version: { increment: 1 } },
      select: { displayName: true },
    });
    await audit(tx, {
      actor: { type: "CUSTOMER", id: customer.id }, entityType: "customer_profile", entityId: customer.id,
      action: "CUSTOMER_GOOGLE_CONNECTED", requestId: meta.requestId,
    });
    return startSignedInSession(tx, { id: customer.id, email, displayName }, "GOOGLE", meta);
  });
}
