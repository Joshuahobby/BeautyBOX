import "server-only";
import { authAdminAdapter } from "@/adapters/registry";
import { audit } from "@/modules/audit/audit";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { transaction } from "@/server/db";
import type { VendorContext } from "./identity";
import { enqueueVendorNotification } from "./notifications";

export async function markVendorMfaVerified(ctx: VendorContext, requestId: string) {
  if (ctx.aal !== "aal2" || !ctx.amrMethods.includes("password") || !ctx.amrMethods.includes("totp")) {
    throw new DomainError("FORBIDDEN", "Complete two-step verification to continue.");
  }
  return transaction(async (tx) => {
    const member = await tx.sellerMembership.updateMany({
      where: {
        id: ctx.membershipId, sellerId: ctx.sellerId, authUserId: ctx.authUserId,
        isActive: true, credentialEpoch: ctx.credentialEpoch, mfaState: "OPTIONAL",
      },
      data: { mfaState: "VERIFIED_REQUIRED", version: { increment: 1 } },
    });
    if (!member.count) throw new DomainError("FORBIDDEN", "This account cannot complete enrollment.");
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "SellerMembership", entityId: ctx.membershipId,
      action: "VENDOR_MFA_VERIFIED", requestId, after: { mfaState: "VERIFIED_REQUIRED" },
    });
  });
}

export async function resetVendorMfaByAdmin(
  staff: StaffIdentity, sellerId: string, input: { requestId: string; reason: string },
) {
  if (!can(staff.role, "staff.manage")) throw new DomainError("FORBIDDEN", "Only admins can reset two-step verification.");
  if (!input.reason.trim()) throw new DomainError("VALIDATION_ERROR", "Give a reason for the reset.");
  const admin = authAdminAdapter();
  const authUserId = await transaction(async (tx) => {
    const owner = await tx.sellerMembership.findFirst({
      where: { sellerId, role: "OWNER", isActive: true, seller: { type: "THIRD_PARTY" } },
    });
    if (!owner) throw notFound();
    if (owner.mfaState === "RECOVERY_PENDING") {
      await audit(tx, {
        actor: { type: "STAFF", id: staff.staffId }, entityType: "SellerMembership", entityId: owner.id,
        action: "VENDOR_MFA_REVOCATION_RETRY", reason: input.reason, requestId: input.requestId,
      });
      return owner.authUserId;
    }
    const changed = await tx.sellerMembership.updateMany({
      where: { id: owner.id, version: owner.version, credentialEpoch: owner.credentialEpoch },
      data: { mfaState: "RECOVERY_PENDING", credentialEpoch: { increment: 1 }, version: { increment: 1 } },
    });
    if (!changed.count) throw new DomainError("VERSION_CONFLICT", "The vendor account has changed.");
    await tx.seller.update({ where: { id: sellerId }, data: { payoutHoldActive: true, version: { increment: 1 } } });
    await tx.stepUpChallenge.updateMany({
      where: { sellerId, actorAuthUserId: owner.authUserId, consumedAt: null },
      data: { consumedAt: now() },
    });
    const epoch = owner.credentialEpoch + 1;
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "SellerMembership", entityId: owner.id,
      action: "VENDOR_MFA_RESET", reason: input.reason, requestId: input.requestId,
      before: { mfaState: owner.mfaState, credentialEpoch: owner.credentialEpoch },
      after: { mfaState: "RECOVERY_PENDING", credentialEpoch: epoch, payoutHoldActive: true },
    });
    await enqueueVendorNotification(tx, {
      eventType: "VENDOR_MFA_RESET", sellerId, recipientEmail: owner.email,
      dedupeKey: `vendor-mfa-reset:${owner.id}:${epoch}`,
    });
    return owner.authUserId;
  });
  // Block access first. A partial provider failure must never leave an account
  // accessible with a removed factor. Staff can retry the revocation.
  try {
    await admin.revokeUserMfaAndSessions(authUserId);
  } catch {
    throw new DomainError("PROVIDER_UNAVAILABLE", "Vendor access is blocked. Retry the session reset.");
  }
}
