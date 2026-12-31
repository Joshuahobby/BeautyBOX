import "server-only";
import type { AuthInput, StaffIdentityVerifier, VerifiedStaffClaims } from "@/adapters/auth/types";
import { SupabaseStaffVerifier } from "@/adapters/auth/supabase";
import { TestVendorVerifier } from "@/adapters/auth/test";
import type { Prisma, SellerRole, SellerStatus, VendorMfaState } from "@/generated/prisma/client";
import { DomainError } from "@/modules/shared/errors";
import { hasPendingIdentityDeletion, identityDeletedSince, identityMatch, lockPersonaGrants, type PersonaIdentity } from "@/modules/shared/personas";
import { sha256Hex } from "@/server/crypto";
import { db, type Db, type Tx } from "@/server/db";
import { serverEnv } from "@/server/env";

export type VendorContext = Readonly<{
  authUserId: string;
  email: string;
  membershipId: string;
  sellerId: string;
  role: SellerRole;
  mfaState: VendorMfaState;
  sellerStatus: SellerStatus;
  sellerSlug: string | null;
  sessionId: string;
  credentialEpoch: number;
  aal: VerifiedStaffClaims["aal"];
  amrMethods: readonly string[];
  passwordVerifiedAt: Date | null;
  totpVerifiedAt: Date | null;
  /** How this session proved the first factor; always the way the membership was created (DR-162). */
  firstFactor: VendorFirstFactor;
  oauthVerifiedAt: Date | null;
  providers: readonly string[];
  ipHash: string;
  userAgentHash: string;
}>;

// What a seller who cannot write is told (founder wording, M2c Task 5 and 6). A paused or closed shop,
// or a member whose access was switched off, hears that access is paused; a shop that is not approved
// yet hears what it needs approval for.
const WRITER_REFUSAL = {
  paused: "Your access to this shop is paused.",
  products: "Your shop needs approval to add products.",
  offers: "Your shop needs approval to run offers.",
} as const;

// Recheck approval and credentials under lock. The membership also serializes first
// saves, when there is no active draft yet, with submissions from other tabs.
export async function lockProductWriter(tx: Tx, ctx: VendorContext, purpose: "products" | "offers" = "products") {
  const [writer] = await tx.$queryRaw<{ slug: string | null; trusted: boolean; approved: boolean; open: boolean }[]>`
    SELECT s.slug, s.trusted_auto_publish AS trusted, s.status = 'APPROVED' AS approved,
      s.status <> 'SUSPENDED' AND s.is_active AND m.is_active AND m.superseded_at IS NULL
        AND m.credential_epoch = ${ctx.credentialEpoch} AND m.mfa_state <> 'RECOVERY_PENDING' AS open
    FROM commerce.sellers s JOIN commerce.seller_memberships m ON m.seller_id = s.id
    WHERE s.id = ${ctx.sellerId}::uuid AND s.type = 'THIRD_PARTY'
      AND m.id = ${ctx.membershipId}::uuid AND m.auth_user_id = ${ctx.authUserId}::uuid
    FOR SHARE OF s FOR UPDATE OF m`;
  if (!writer?.open) throw new DomainError("FORBIDDEN", WRITER_REFUSAL.paused);
  if (!writer.approved || ctx.sellerStatus !== "APPROVED") throw new DomainError("FORBIDDEN", WRITER_REFUSAL[purpose]);
  return { slug: writer.slug, trusted: writer.trusted };
}

export type VendorAccessOptions = {
  allowDraft?: boolean;
  allowPending?: boolean;
  /** A closed shop's owner may read its money and statements (DR-215). Nothing else opts in. */
  allowClosed?: boolean;
  /** Only the MFA enrollment endpoint may opt in. */
  allowRecoveryEnrollment?: boolean;
  ip?: string;
  userAgent?: string;
};

/**
 * USE_PASSWORD: a session from Google reached a shop whose account was made with an e-mail and password.
 * USE_GOOGLE: a password session reached a shop whose account was made through Google.
 * Neither is ever linked to the other (founder decision, DR-162): the seller signs in the way they signed up.
 */
export type VendorAuthState =
  | { kind: "SIGNED_OUT" | "MFA_REQUIRED" | "FORBIDDEN" | "USE_PASSWORD" | "USE_GOOGLE" }
  | { kind: "OK"; vendor: VendorContext };

export type VendorFirstFactor = "password" | "google";

/** Identities a Google seller's account may hold. Anything else (another OAuth provider, a phone) refuses Google. */
const GOOGLE_SELLER_PROVIDERS: ReadonlySet<string> = new Set(["email", "google"]);

export const vendorGoogleSignInEnabled = () => serverEnv().VENDOR_GOOGLE_SIGN_IN === "on";

/**
 * The first factor this session proves for seller access (DR-162), or null. The password always counts.
 * An `oauth` session counts as Google only while the switch is on and the account's signed provider list
 * holds Google and nothing outside e-mail and Google: the `oauth` amr entry does not name the provider,
 * so with any other OAuth identity linked it could be that one. A one-time code (`otp`) never counts.
 * Whether the factor matches the membership is checked separately (resolveVendor).
 */
export function vendorFirstFactor(claims: VerifiedStaffClaims, googleEnabled: boolean): VendorFirstFactor | null {
  if (claims.amrMethods.includes("password")) return "password";
  if (!googleEnabled || !claims.amrMethods.includes("oauth")) return null;
  const providers = claims.providers ?? [];
  if (!providers.includes("google") || providers.some((provider) => !GOOGLE_SELLER_PROVIDERS.has(provider))) return null;
  return "google";
}

/**
 * Call inside the onboarding transaction immediately before creating membership. With `provenAt`, an identity
 * deleted at the provider since that moment is refused too: its shop could never be opened again.
 */
export async function assertVendorIdentityAvailable(tx: Tx, { provenAt, ...identity }: PersonaIdentity & { provenAt?: Date }) {
  await lockPersonaGrants(tx);
  const query = { where: identityMatch(identity), select: { id: true } };
  if (await tx.staffMember.findFirst(query) || await tx.sellerMembership.findFirst(query) || await hasPendingIdentityDeletion(tx, identity)
      || (provenAt && await identityDeletedSince(tx, identity.email, provenAt))) {
    throw new DomainError("ACTION_NOT_ALLOWED", "This account cannot be registered as a vendor.");
  }
}

/**
 * The membership a sign-in acts with: the one that is not superseded (DR-223). A sign-in has at most one (a partial
 * unique index), and a seller who closed a shop and applied again also keeps the superseded membership of each
 * earlier shop, which only opens that shop's money and statements (new-shop.ts). Every look-up of "the seller behind
 * this sign-in" goes through here, so none can pick an earlier shop by accident.
 */
export function currentMembership<T extends Omit<Prisma.SellerMembershipFindFirstArgs, "where">>(authUserId: string, args: T) {
  return db().sellerMembership.findFirst({ ...args, where: { authUserId, supersededAt: null } } as Prisma.SelectSubset<T & { where: { authUserId: string; supersededAt: null } }, Prisma.SellerMembershipFindFirstArgs>);
}

function vendorVerifier(): StaffIdentityVerifier | null {
  const env = serverEnv();
  if (env.STAFF_AUTH_PROVIDER === "supabase") {
    return new SupabaseStaffVerifier(env.NEXT_PUBLIC_SUPABASE_URL!, env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!);
  }
  if (env.STAFF_AUTH_PROVIDER === "test" && env.APP_ENV === "test") return new TestVendorVerifier();
  return null;
}

/** A recovery session may learn only its own membership method. It grants no workspace access. */
export async function recoveryMethod(auth: AuthInput) {
  const claims = await vendorVerifier()?.verify(auth);
  if (!claims?.sessionId) throw new DomainError("UNAUTHORIZED", "Open your password reset link again.", { reason: "SESSION_ENDED" });
  if (!claims.amrMethods.some(method => method === "recovery" || method === "otp")) {
    throw new DomainError("FORBIDDEN", "Request a new password reset link.");
  }
  const member = await currentMembership(claims.authUserId, { select: { signupMethod: true, isActive: true } });
  if (!member?.isActive) throw new DomainError("FORBIDDEN", "This account does not have vendor access.");
  return { method: member.signupMethod ?? "PASSWORD" };
}

function eligible(status: SellerStatus, active: boolean, opts: VendorAccessOptions): boolean {
  switch (status) {
    case "APPROVED": return active;
    case "DRAFT":
    case "REJECTED": return opts.allowDraft === true;
    case "PENDING_APPROVAL": return opts.allowPending === true;
    case "CLOSED": return opts.allowClosed === true;
    default: return false;
  }
}

/** Audited once the provider has revoked every factor and session of a membership's credential epoch. */
export const VENDOR_MFA_REVOKED_ACTION = "VENDOR_MFA_REVOKED";

/**
 * When the provider finished revoking this membership's factors and sessions for the credential epoch,
 * or null while revocation has not been recorded (never started, still running or failed). Proof of both
 * factors only counts if it is newer than this. It lives here, not in mfa.ts, so mfa.ts imports identity.ts
 * and never the reverse.
 */
export async function mfaRevocationCutoff(
  client: Pick<Db, "auditEvent">, membershipId: string, credentialEpoch: number,
): Promise<Date | null> {
  const rows = await client.auditEvent.findMany({
    where: {
      entityType: "SellerMembership", entityId: membershipId, action: VENDOR_MFA_REVOKED_ACTION,
      afterSummary: { path: ["credentialEpoch"], equals: credentialEpoch },
    },
    select: { afterSummary: true, occurredAt: true },
  });
  let latest: Date | null = null;
  for (const row of rows) {
    const recorded = (row.afterSummary as { revokedAt?: unknown } | null)?.revokedAt;
    let at = typeof recorded === "string" ? new Date(recorded) : null;
    if (!at || Number.isNaN(at.getTime())) at = row.occurredAt;
    if (at && !Number.isNaN(at.getTime()) && (!latest || at.getTime() > latest.getTime())) latest = at;
  }
  return latest;
}

/** A shop that was reset has to prove both factors after its revocation, in recovery and ever after. */
export async function hasFreshVendorMfa(
  client: Pick<Db, "auditEvent">, claims: VerifiedStaffClaims, member: { id: string; mfaState: VendorMfaState; credentialEpoch: number },
): Promise<boolean> {
  if (member.mfaState !== "RECOVERY_PENDING" && member.credentialEpoch <= 1) return hasVendorMfa(claims);
  const cutoff = await mfaRevocationCutoff(client, member.id, member.credentialEpoch);
  return cutoff !== null && hasVendorMfa(claims, cutoff);
}

/**
 * Both factors: aal2 with the first factor (password, or Google under vendorFirstFactor) and an
 * authenticator code. After a reset, both the first factor's own sign-in time and the code must be
 * newer than the revocation: a Google time never stands in for the password, or the reverse.
 */
export function hasVendorMfa(claims: VerifiedStaffClaims, resetAt?: Date, googleEnabled = vendorGoogleSignInEnabled()): boolean {
  const factor = vendorFirstFactor(claims, googleEnabled);
  if (claims.aal !== "aal2" || !factor || !claims.amrMethods.includes("totp")) return false;
  if (!resetAt) return true;
  const firstAt = factor === "password" ? claims.passwordVerifiedAt : claims.oauthVerifiedAt;
  return firstAt != null && claims.totpVerifiedAt != null &&
    firstAt.getTime() > resetAt.getTime() && claims.totpVerifiedAt.getTime() > resetAt.getTime();
}

export async function resolveVendor(auth: AuthInput, opts: VendorAccessOptions = {}): Promise<VendorAuthState> {
  const claims = await vendorVerifier()?.verify(auth);
  if (!claims?.sessionId) return { kind: "SIGNED_OUT" };

  const member = await currentMembership(claims.authUserId, { include: { seller: { select: { type: true, status: true, slug: true, isActive: true } } } });
  const firstFactor = vendorFirstFactor(claims, vendorGoogleSignInEnabled());
  if (!firstFactor) {
    return { kind: member?.mfaState === "RECOVERY_PENDING" ? "MFA_REQUIRED" : "SIGNED_OUT" };
  }
  if (!member?.isActive || member.seller.type !== "THIRD_PARTY") return { kind: "FORBIDDEN" };
  if (await db().staffMember.findFirst({ where: identityMatch(member), select: { id: true } })) {
    return { kind: "FORBIDDEN" };
  }
  // No automatic linking (DR-162): Supabase may link a Google identity to a password account that shares
  // its verified e-mail, so the session's factor must be the one the membership was created with. A
  // membership from before sign-up methods were recorded (NULL) is a password account. Read only: the
  // refusal changes nothing about the membership, its two-step state or the shop.
  const signupFactor: VendorFirstFactor = member.signupMethod === "GOOGLE" ? "google" : "password";
  if (firstFactor !== signupFactor) return { kind: signupFactor === "password" ? "USE_PASSWORD" : "USE_GOOGLE" };
  if (member.mfaState === "RECOVERY_PENDING") {
    // Only the enrolment endpoint may see a recovering owner, and only with proof newer than the revocation.
    if (opts.allowRecoveryEnrollment !== true || !(await hasFreshVendorMfa(db(), claims, member))) {
      return { kind: "MFA_REQUIRED" };
    }
  } else if (member.mfaState === "VERIFIED_REQUIRED" && !(await hasFreshVendorMfa(db(), claims, member))) {
    // After a reset the cutoff outlives recovery, so a session from before the reset never comes back.
    return { kind: "MFA_REQUIRED" };
  }
  const { status, slug, isActive } = member.seller;
  if (!eligible(status, isActive, opts)) return { kind: "FORBIDDEN" };

  const secret = serverEnv().TOKEN_HASH_SECRET;
  return {
    kind: "OK",
    vendor: {
      authUserId: member.authUserId,
      email: member.email,
      membershipId: member.id,
      sellerId: member.sellerId,
      role: member.role,
      mfaState: member.mfaState,
      sellerStatus: status,
      sellerSlug: slug,
      sessionId: claims.sessionId,
      credentialEpoch: member.credentialEpoch,
      aal: claims.aal,
      amrMethods: claims.amrMethods,
      passwordVerifiedAt: claims.passwordVerifiedAt ?? null,
      totpVerifiedAt: claims.totpVerifiedAt ?? null,
      firstFactor,
      oauthVerifiedAt: claims.oauthVerifiedAt ?? null,
      providers: claims.providers ?? [],
      ipHash: sha256Hex(`${secret}:ip:${opts.ip ?? ""}`),
      userAgentHash: sha256Hex(`${secret}:ua:${opts.userAgent ?? ""}`),
    },
  };
}

export const VENDOR_USE_PASSWORD = "Sign in with your e-mail and password.";
export const VENDOR_USE_GOOGLE = "Sign in with Google.";

export async function requireEligibleVendorContext(
  auth: AuthInput,
  opts?: VendorAccessOptions,
): Promise<VendorContext> {
  const state = await resolveVendor(auth, opts);
  switch (state.kind) {
    case "SIGNED_OUT": throw new DomainError("UNAUTHORIZED", "Sign in with your vendor account to continue.", { reason: "SESSION_ENDED" });
    case "MFA_REQUIRED": throw new DomainError("FORBIDDEN", "Complete two-step verification to continue.", { reason: "MFA_REQUIRED" });
    case "FORBIDDEN": throw new DomainError("FORBIDDEN", "This account does not have vendor access.");
    case "USE_PASSWORD": throw new DomainError("FORBIDDEN", VENDOR_USE_PASSWORD, { reason: "USE_PASSWORD" });
    case "USE_GOOGLE": throw new DomainError("FORBIDDEN", VENDOR_USE_GOOGLE, { reason: "USE_GOOGLE" });
    case "OK": return state.vendor;
  }
}
