import "server-only";
import type { AuthInput, StaffIdentityVerifier, VerifiedStaffClaims } from "@/adapters/auth/types";
import { SupabaseStaffVerifier } from "@/adapters/auth/supabase";
import { TestVendorVerifier } from "@/adapters/auth/test";
import type { SellerRole, SellerStatus, VendorMfaState } from "@/generated/prisma/client";
import { DomainError } from "@/modules/shared/errors";
import { identityMatch, lockPersonaGrants, type PersonaIdentity } from "@/modules/shared/personas";
import { sha256Hex } from "@/server/crypto";
import { db, type Tx } from "@/server/db";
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
  ipHash: string;
  userAgentHash: string;
}>;

export type VendorAccessOptions = {
  allowDraft?: boolean;
  allowPending?: boolean;
  /** Only the MFA enrollment endpoint may opt in. */
  allowRecoveryEnrollment?: boolean;
  ip?: string;
  userAgent?: string;
};

export type VendorAuthState =
  | { kind: "SIGNED_OUT" | "MFA_REQUIRED" | "FORBIDDEN" }
  | { kind: "OK"; vendor: VendorContext };

/** Call inside the onboarding transaction immediately before creating membership. */
export async function assertVendorIdentityAvailable(tx: Tx, identity: PersonaIdentity) {
  await lockPersonaGrants(tx);
  const query = { where: identityMatch(identity), select: { id: true } };
  if (await tx.staffMember.findFirst(query) || await tx.sellerMembership.findFirst(query)) {
    throw new DomainError("ACTION_NOT_ALLOWED", "This account cannot be registered as a vendor.");
  }
}

function vendorVerifier(): StaffIdentityVerifier | null {
  const env = serverEnv();
  if (env.STAFF_AUTH_PROVIDER === "supabase") {
    return new SupabaseStaffVerifier(env.NEXT_PUBLIC_SUPABASE_URL!, env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!);
  }
  if (env.STAFF_AUTH_PROVIDER === "test" && env.APP_ENV === "test") return new TestVendorVerifier();
  return null;
}

function eligible(status: SellerStatus, active: boolean, opts: VendorAccessOptions): boolean {
  switch (status) {
    case "APPROVED": return active;
    case "DRAFT":
    case "REJECTED": return opts.allowDraft === true;
    case "PENDING_APPROVAL": return opts.allowPending === true;
    default: return false;
  }
}

export function hasVendorMfa(claims: VerifiedStaffClaims, resetAt?: Date): boolean {
  if (claims.aal !== "aal2" || !claims.amrMethods.includes("password") || !claims.amrMethods.includes("totp")) return false;
  if (!resetAt) return true;
  return claims.passwordVerifiedAt != null && claims.totpVerifiedAt != null &&
    claims.passwordVerifiedAt.getTime() > resetAt.getTime() && claims.totpVerifiedAt.getTime() > resetAt.getTime();
}

export async function resolveVendor(auth: AuthInput, opts: VendorAccessOptions = {}): Promise<VendorAuthState> {
  const claims = await vendorVerifier()?.verify(auth);
  if (!claims?.sessionId) return { kind: "SIGNED_OUT" };

  const member = await db().sellerMembership.findUnique({
    where: { authUserId: claims.authUserId },
    include: { seller: { select: { type: true, status: true, slug: true, isActive: true } } },
  });
  if (!claims.amrMethods.includes("password")) {
    return { kind: member?.mfaState === "RECOVERY_PENDING" ? "MFA_REQUIRED" : "SIGNED_OUT" };
  }
  if (!member?.isActive || member.seller.type !== "THIRD_PARTY") return { kind: "FORBIDDEN" };
  if (await db().staffMember.findFirst({ where: identityMatch(member), select: { id: true } })) {
    return { kind: "FORBIDDEN" };
  }
  if (member.mfaState === "RECOVERY_PENDING" &&
      (opts.allowRecoveryEnrollment !== true || !hasVendorMfa(claims, member.updatedAt))) {
    return { kind: "MFA_REQUIRED" };
  }
  if (member.mfaState === "VERIFIED_REQUIRED" && !hasVendorMfa(claims)) {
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
      ipHash: sha256Hex(`${secret}:ip:${opts.ip ?? ""}`),
      userAgentHash: sha256Hex(`${secret}:ua:${opts.userAgent ?? ""}`),
    },
  };
}

export async function requireEligibleVendorContext(
  auth: AuthInput & { requestId?: string },
  opts?: VendorAccessOptions,
): Promise<VendorContext> {
  const state = await resolveVendor(auth, opts);
  switch (state.kind) {
    case "SIGNED_OUT": throw new DomainError("UNAUTHORIZED", "Sign in with your vendor account to continue.");
    case "MFA_REQUIRED": throw new DomainError("FORBIDDEN", "Complete two-step verification to continue.");
    case "FORBIDDEN": throw new DomainError("FORBIDDEN", "This account does not have vendor access.");
    case "OK": return state.vendor;
  }
}
