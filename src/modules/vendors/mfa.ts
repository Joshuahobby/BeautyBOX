import "server-only";
import { authAdminAdapter } from "@/adapters/registry";
import { audit } from "@/modules/audit/audit";
import { now } from "@/modules/shared/clock";
import { recomputeSellerPayoutHold } from "@/modules/payouts/hold";
import { DomainError, notFound } from "@/modules/shared/errors";
import { assertSafeStaffReason } from "@/modules/shared/sensitive-text";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { db, transaction, type Tx } from "@/server/db";
import { hasFreshVendorMfa, mfaRevocationCutoff, VENDOR_MFA_REVOKED_ACTION, type VendorContext } from "./identity";
import { enqueueVendorNotification } from "./notifications";

/** Records, in the caller's transaction, that the provider has revoked this credential epoch's factors and sessions. */
export async function recordVendorMfaRevoked(
  tx: Tx, input: { staffId: string; ownerId: string; epoch: number; requestId: string },
) {
  await audit(tx, {
    actor: { type: "STAFF", id: input.staffId }, entityType: "SellerMembership", entityId: input.ownerId,
    action: VENDOR_MFA_REVOKED_ACTION, requestId: input.requestId,
    after: { credentialEpoch: input.epoch, revokedAt: now().toISOString() },
  });
}

/**
 * Whether this owner is still in the recovery (credential epoch) that a provider revocation started for.
 * A revocation that finishes after the owner recovered, or after another reset opened a newer epoch, must
 * record nothing: it would revoke the factors the owner has enrolled since, or mark the wrong epoch revoked.
 */
export async function isCurrentMfaRecovery(tx: Pick<Tx, "sellerMembership">, ownerId: string, epoch: number) {
  const owner = await tx.sellerMembership.findUnique({ where: { id: ownerId }, select: { mfaState: true, credentialEpoch: true } });
  return owner?.mfaState === "RECOVERY_PENDING" && owner.credentialEpoch === epoch;
}

export async function markVendorMfaVerified(ctx: VendorContext, requestId: string) {
  return transaction(async (tx) => {
    const where = {
      id: ctx.membershipId, sellerId: ctx.sellerId, authUserId: ctx.authUserId,
      isActive: true, credentialEpoch: ctx.credentialEpoch,
    };
    const owner = await tx.sellerMembership.findUnique({ where });
    if (!owner) throw new DomainError("FORBIDDEN", "This account cannot complete enrollment.");
    const recovering = owner.mfaState === "RECOVERY_PENDING";
    // After a reset, proof counts only if it is newer than the provider's recorded revocation. That holds
    // for a recovering owner and for a recovered one, so an old session cannot ride along afterwards.
    if (!(await hasFreshVendorMfa(tx, ctx, owner))) {
      throw new DomainError(
        "FORBIDDEN",
        recovering || owner.credentialEpoch > 1
          ? "Sign in and verify both factors again after the reset."
          : "Complete two-step verification to continue.",
      );
    }
    if (owner.mfaState === "VERIFIED_REQUIRED") return;
    const changed = await tx.sellerMembership.updateMany({
      where: { ...where, version: owner.version, mfaState: owner.mfaState },
      data: { mfaState: "VERIFIED_REQUIRED", version: { increment: 1 } },
    });
    if (!changed.count) throw new DomainError("VERSION_CONFLICT", "The vendor account has changed.");

    let payoutHoldCleared = false;
    if (recovering) {
      // A reset recorded by an earlier build left no hold evaluation: its own audit record then says
      // whether it added the hold. Missing evidence leaves the hold in place.
      const resetAddedHold = await tx.auditEvent.findFirst({
        where: {
          entityType: "SellerMembership", entityId: owner.id, action: "VENDOR_MFA_RESET",
          AND: [
            { afterSummary: { path: ["credentialEpoch"], equals: owner.credentialEpoch } },
            { afterSummary: { path: ["holdAddedByMfaReset"], equals: true } },
          ],
        },
        select: { id: true },
      });
      // The member row is already locked by the update above, so the seller lock comes after it.
      // The hold stays while a complaint pause, another member's reset or an earlier manual hold needs it.
      const hold = await recomputeSellerPayoutHold(tx, owner.sellerId, {
        actor: { type: "VENDOR", id: owner.id }, cause: "MFA_RECOVERED", requestId, legacyHoldWasAutomatic: resetAddedHold !== null,
      });
      payoutHoldCleared = hold.before && !hold.after;
    }
    await audit(tx, {
      actor: { type: "VENDOR", id: owner.id }, entityType: "SellerMembership", entityId: owner.id,
      action: recovering ? "VENDOR_MFA_RECOVERED" : "VENDOR_MFA_VERIFIED", requestId,
      after: { mfaState: "VERIFIED_REQUIRED", ...(recovering ? { payoutHoldCleared } : {}) },
    });
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MfaRecovery =
  | { kind: "REVOKE"; authUserId: string; ownerId: string; epoch: number }
  | { kind: "SUPERSEDED" };

/**
 * The database half of an admin reset: moves the owner into recovery, holds payouts (recomputeSellerPayoutHold), voids open
 * step-up challenges, audits and queues the notice. Runs inside the caller's transaction and returns
 * the provider user whose factors and sessions must then be revoked, with the owner and credential
 * epoch this recovery belongs to. Calling it again while the same epoch's revocation is still unfinished
 * only records a retry. Once that epoch's revocation has been recorded, a fresh reset opens a new epoch
 * (the owner may have signed in and enrolled factors since), so the owner is locked out again until the
 * provider has revoked that epoch too.
 *
 * `expectedRecovery` binds a retry to the recovery it started: if the owner has since recovered, been
 * reset again, or that epoch's revocation was already recorded, nothing is written and the result is SUPERSEDED.
 *
 * Lock order for every vendor and staff transaction: settings_versions, vendor-mfa-reset:<seller>,
 * seller_memberships, sellers, beautybox:kyc:<seller>:<type>, then documents, challenges and locations.
 * The owner membership is therefore locked here before anything touches the seller.
 */
/** What an administrator reads when a two-step reset is asked for through a shop its owner has left behind. */
export const MFA_RESET_MOVED = "The owner of this shop now signs in for a newer shop. Reset two-step verification from that shop's page.";

export async function lockAndMarkVendorMfaRecovery(
  tx: Tx, staff: StaffIdentity, sellerId: string, input: { requestId: string; reason: string },
  expectedRecovery?: { ownerId: string; epoch: number },
): Promise<MfaRecovery> {
  if (!can(staff.role, "staff.manage")) throw new DomainError("FORBIDDEN", "Only admins can reset two-step verification.");
  if (!input.reason.trim()) throw new DomainError("VALIDATION_ERROR", "Give a reason for the reset.");
  assertSafeStaffReason(input.reason);
  if (!UUID.test(sellerId)) throw notFound();
  const [locked] = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM commerce.seller_memberships m JOIN commerce.sellers s ON s.id = m.seller_id
    WHERE m.seller_id = ${sellerId}::uuid AND m.role = 'OWNER' AND m.is_active AND s.type = 'THIRD_PARTY'
      AND m.superseded_at IS NULL
    FOR UPDATE OF m`;
  if (!locked) {
    // The owner has applied with a new shop since this one closed (DR-223). The sign-in is one and the same, and its
    // two-step verification belongs to the membership it acts with now: a reset through the earlier shop would
    // revoke the factors at the provider and leave the current membership believing they are still there.
    const moved = await tx.sellerMembership.findFirst({ where: { sellerId, role: "OWNER", supersededAt: { not: null } }, select: { id: true } });
    if (moved) throw new DomainError("ACTION_NOT_ALLOWED", MFA_RESET_MOVED);
    throw notFound();
  }
  const owner = await tx.sellerMembership.findUnique({ where: { id: locked.id } });
  if (!owner) throw notFound();
  if (
    expectedRecovery &&
    !(owner.mfaState === "RECOVERY_PENDING" && owner.id === expectedRecovery.ownerId && owner.credentialEpoch === expectedRecovery.epoch)
  ) {
    return { kind: "SUPERSEDED" };
  }
  const recoveringAgain = owner.mfaState === "RECOVERY_PENDING";
  if (recoveringAgain) {
    // The revocation record, not the membership row, is what opens recovery, so a retry changes no state.
    if ((await mfaRevocationCutoff(tx, owner.id, owner.credentialEpoch)) === null) {
      await audit(tx, {
        actor: { type: "STAFF", id: staff.staffId }, entityType: "SellerMembership", entityId: owner.id,
        action: "VENDOR_MFA_REVOCATION_RETRY", reason: input.reason, requestId: input.requestId,
      });
      return { kind: "REVOKE", authUserId: owner.authUserId, ownerId: owner.id, epoch: owner.credentialEpoch };
    }
    // This epoch is already revoked: a retry bound to it is finished, a fresh reset starts the next epoch.
    if (expectedRecovery) return { kind: "SUPERSEDED" };
  }
  // The reset that put the shop on hold keeps ownership of that hold through every later reset of the recovery.
  let priorResetAddedHold = false;
  if (recoveringAgain) {
    const prior = await tx.auditEvent.findFirst({
      where: {
        entityType: "SellerMembership", entityId: owner.id, action: "VENDOR_MFA_RESET",
        afterSummary: { path: ["credentialEpoch"], equals: owner.credentialEpoch },
      },
      select: { afterSummary: true },
    });
    priorResetAddedHold = (prior?.afterSummary as { holdAddedByMfaReset?: unknown } | null)?.holdAddedByMfaReset === true;
  }
  const changed = await tx.sellerMembership.updateMany({
    where: { id: owner.id, version: owner.version, credentialEpoch: owner.credentialEpoch },
    data: { mfaState: "RECOVERY_PENDING", updatedAt: now(), credentialEpoch: { increment: 1 }, version: { increment: 1 } },
  });
  if (!changed.count) throw new DomainError("VERSION_CONFLICT", "The vendor account has changed.");
  // The member is in recovery now, so the shop goes on hold (seller lock after the member lock). The
  // evaluation records whether a hold was already there, so recovery later lifts only what it may.
  const hold = await recomputeSellerPayoutHold(tx, sellerId, {
    actor: { type: "STAFF", id: staff.staffId }, cause: "MFA_RESET", reason: input.reason, requestId: input.requestId,
    legacyHoldWasAutomatic: priorResetAddedHold,
  });
  const holdAddedByMfaReset = recoveringAgain && hold.before ? priorResetAddedHold : !hold.before;
  await tx.stepUpChallenge.updateMany({
    where: { sellerId, actorAuthUserId: owner.authUserId, consumedAt: null },
    data: { consumedAt: now() },
  });
  const epoch = owner.credentialEpoch + 1;
  await audit(tx, {
    actor: { type: "STAFF", id: staff.staffId }, entityType: "SellerMembership", entityId: owner.id,
    action: "VENDOR_MFA_RESET", reason: input.reason, requestId: input.requestId,
    before: { mfaState: owner.mfaState, credentialEpoch: owner.credentialEpoch, payoutHoldActive: hold.before },
    after: {
      mfaState: "RECOVERY_PENDING", credentialEpoch: epoch, payoutHoldActive: true,
      holdAddedByMfaReset,
    },
  });
  await enqueueVendorNotification(tx, {
    eventType: "VENDOR_MFA_RESET", sellerId, recipientEmail: owner.email,
    dedupeKey: `vendor-mfa-reset:${owner.id}:${epoch}`,
  });
  return { kind: "REVOKE", authUserId: owner.authUserId, ownerId: owner.id, epoch };
}

/** Provider half of a reset. Blocks access first: a partial failure must never leave a removed factor usable. */
export async function revokeVendorMfaAtProvider(authUserId: string) {
  try {
    await authAdminAdapter().revokeUserMfaAndSessions(authUserId);
  } catch {
    throw new DomainError("PROVIDER_UNAVAILABLE", "Vendor access is blocked. Retry the session reset.");
  }
}

export async function resetVendorMfaByAdmin(
  staff: StaffIdentity, sellerId: string, input: { requestId: string; reason: string },
) {
  // Fail fast on role and reason before opening a transaction.
  if (!can(staff.role, "staff.manage")) throw new DomainError("FORBIDDEN", "Only admins can reset two-step verification.");
  if (!input.reason.trim()) throw new DomainError("VALIDATION_ERROR", "Give a reason for the reset.");
  const recovery = await transaction((tx) => lockAndMarkVendorMfaRecovery(tx, staff, sellerId, input));
  // No expected recovery is passed, so the result cannot be superseded.
  if (recovery.kind !== "REVOKE") throw new DomainError("ACTION_NOT_ALLOWED", "This recovery attempt has already been superseded.");
  // Staff can retry the revocation.
  await revokeVendorMfaAtProvider(recovery.authUserId);
  // Only now may the owner recover: sign-ins from before this moment never count.
  await transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM commerce.seller_memberships WHERE id = ${recovery.ownerId}::uuid FOR UPDATE`;
    if (!(await isCurrentMfaRecovery(tx, recovery.ownerId, recovery.epoch))) {
      throw new DomainError("ACTION_NOT_ALLOWED", "This recovery attempt has already been superseded.");
    }
    await recordVendorMfaRevoked(tx, {
      staffId: staff.staffId, ownerId: recovery.ownerId, epoch: recovery.epoch, requestId: input.requestId,
    });
  });
}

/** The vendor's stored two-step state, and whether this session already carries both factors. */
export async function vendorMfaStatus(ctx: VendorContext) {
  const owner = await db().sellerMembership.findFirstOrThrow({
    where: { id: ctx.membershipId, authUserId: ctx.authUserId, sellerId: ctx.sellerId },
    select: { id: true, mfaState: true, credentialEpoch: true },
  });
  return { mfaState: owner.mfaState, sessionVerified: await hasFreshVendorMfa(db(), ctx, owner) };
}
