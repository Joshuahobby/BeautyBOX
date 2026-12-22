import "server-only";
import type { Tx } from "@/server/db";
import { audit, type Actor } from "@/modules/audit/audit";
import { lockSellers } from "@/modules/shared/locks";

// One place decides whether a shop's payouts are on hold (sellers.payout_hold_active).
//
// A shop is held for any of three reasons, and the hold comes off only when none is left:
//
//   1. MFA_RECOVERY: an active member of the shop is in a two-step verification reset
//      (seller_memberships.mfa_state = RECOVERY_PENDING).
//   2. COMPLAINT: an order with a complaint payout pause (orders.complaint_payout_hold_active)
//      has a live slice of the shop on its current revision.
//   3. MANUAL: the shop was already on hold before either of the two above began.
//
// The first two are read from the rows themselves. The third has no column of its own, so it is
// kept in the audit trail: every evaluation that changes anything writes one
// SELLER_PAYOUT_HOLD_EVALUATED record on the seller, numbered in order, saying which reasons held
// and what the flag became. The next evaluation reads the latest record to learn whether a manual
// hold was there.
//
// Both callers (the two-step reset and recovery in vendors/mfa.ts, the complaint pause and release
// in fulfillment/stops.ts) change their own reason first and then call recomputeSellerPayoutHold in
// the same transaction. It takes the seller lock itself, so two evaluations of one shop never
// interleave. Lock order (DR-011): the caller's own rows first (seller_memberships, or order and
// vendor_orders), then sellers. A caller that evaluates several shops locks them all first with
// lockSellers, in ascending id; locking one again here is then a no-op.

export const PAYOUT_HOLD_EVALUATED_ACTION = "SELLER_PAYOUT_HOLD_EVALUATED";

export type PayoutHoldCause = "MFA_RESET" | "MFA_RECOVERED" | "COMPLAINT_PAUSED" | "COMPLAINT_RELEASED";

export type PayoutHoldEvaluation = {
  sellerId: string;
  /** The flag as it stood under the seller lock, before this evaluation. */
  before: boolean;
  /** The flag after this evaluation. */
  after: boolean;
  manual: boolean;
  mfaRecovery: boolean;
  complaint: boolean;
};

type HoldRecord = { sequence: number; payoutHoldActive: boolean; manual: boolean; mfaRecovery: boolean; complaint: boolean };

function parseRecord(summary: unknown): HoldRecord | null {
  if (typeof summary !== "object" || summary === null) return null;
  const value = summary as Record<string, unknown>;
  if (typeof value.sequence !== "number" || typeof value.payoutHoldActive !== "boolean" || typeof value.manual !== "boolean") return null;
  return {
    sequence: value.sequence,
    payoutHoldActive: value.payoutHoldActive,
    manual: value.manual,
    mfaRecovery: value.mfaRecovery === true,
    complaint: value.complaint === true,
  };
}

/** The seller's latest evaluation record. Read under the seller lock, so the numbering has no gaps or ties. */
async function latestRecord(tx: Tx, sellerId: string): Promise<HoldRecord | null> {
  const events = await tx.auditEvent.findMany({
    where: { entityType: "seller", entityId: sellerId, action: PAYOUT_HOLD_EVALUATED_ACTION },
    select: { afterSummary: true },
  });
  let latest: HoldRecord | null = null;
  for (const event of events) {
    const record = parseRecord(event.afterSummary);
    if (record && (!latest || record.sequence > latest.sequence)) latest = record;
  }
  return latest;
}

/** Whether an active member of the shop is in a two-step verification reset. */
async function inMfaRecovery(tx: Tx, sellerId: string): Promise<boolean> {
  return (await tx.sellerMembership.count({ where: { sellerId, isActive: true, mfaState: "RECOVERY_PENDING" } })) > 0;
}

/**
 * Checks whether a legacy MFA reset (written before SELLER_PAYOUT_HOLD_EVALUATED existed) placed
 * the current payout hold on the shop, so ownership is resolved cleanly whichever caller runs first.
 */
async function legacyMfaResetAddedHold(tx: Tx, sellerId: string): Promise<boolean> {
  const recovering = await tx.sellerMembership.findMany({
    where: { sellerId, isActive: true, mfaState: "RECOVERY_PENDING" },
    select: { id: true, credentialEpoch: true },
  });
  for (const member of recovering) {
    const resetAddedHold = await tx.auditEvent.findFirst({
      where: {
        entityType: "SellerMembership",
        entityId: member.id,
        action: "VENDOR_MFA_RESET",
        AND: [
          { afterSummary: { path: ["credentialEpoch"], equals: member.credentialEpoch } },
          { afterSummary: { path: ["holdAddedByMfaReset"], equals: true } },
        ],
      },
      select: { id: true },
    });
    if (resetAddedHold) return true;
  }
  return false;
}

/** Whether an order with a complaint payout pause has a live slice of the shop on its current revision. */
async function underComplaint(tx: Tx, sellerId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM commerce.orders o
      JOIN commerce.vendor_orders v ON v.order_id = o.id AND v.snapshot_revision = o.snapshot_revision
     WHERE o.complaint_payout_hold_active
       AND v.seller_id = ${sellerId}::uuid AND v.superseded_at IS NULL AND v.state <> 'CANCELLED_BEFORE_PICKUP'
     LIMIT 1`;
  return rows.length > 0;
}

/**
 * Works out again whether the shop's payouts are on hold, and writes the flag when it is wrong:
 * on hold while any reason holds (a member in a two-step reset, an order under a complaint pause,
 * a hold the shop already had), off otherwise.
 *
 * Call it after changing the reason this command owns (the member's mfaState, or the order's
 * complaint flag), in the same transaction. The other reason is read as committed, after the
 * seller lock, so two commands on one shop see each other's result whichever runs second.
 *
 * The manual hold: if the flag is as the latest record left it, the record's answer stands. If the
 * flag differs, someone changed it outside these commands, and the flag itself is the answer (set
 * by hand: a manual hold; cleared by hand: none). With no record yet, a hold that is already on is
 * manual, unless the caller knows an earlier build's reset added it (`legacyHoldWasAutomatic`).
 *
 * A record is written only when the flag or a reason changed since the latest one.
 */
export async function recomputeSellerPayoutHold(
  tx: Tx,
  sellerId: string,
  input: { actor: Actor; cause: PayoutHoldCause; reason?: string | null; requestId?: string | null; legacyHoldWasAutomatic?: boolean },
): Promise<PayoutHoldEvaluation> {
  const [seller] = await lockSellers(tx, [sellerId]);
  const before = seller!.payoutHoldActive;
  const latest = await latestRecord(tx, sellerId);
  const mfaRecovery = await inMfaRecovery(tx, sellerId);
  const complaint = await underComplaint(tx, sellerId);
  const legacyAutomatic =
    latest === null && before && (input.legacyHoldWasAutomatic === true || (mfaRecovery && (await legacyMfaResetAddedHold(tx, sellerId))));
  const manual = latest ? (before === latest.payoutHoldActive ? latest.manual : before) : before && !legacyAutomatic;
  const after = manual || mfaRecovery || complaint;

  if (after !== before) {
    await tx.seller.update({ where: { id: sellerId }, data: { payoutHoldActive: after, version: { increment: 1 } } });
  }
  const unchanged =
    latest !== null && latest.payoutHoldActive === after && latest.manual === manual && latest.mfaRecovery === mfaRecovery && latest.complaint === complaint;
  if (!unchanged) {
    await audit(tx, {
      actor: input.actor,
      entityType: "seller",
      entityId: sellerId,
      action: PAYOUT_HOLD_EVALUATED_ACTION,
      before: { payoutHoldActive: before },
      after: { sequence: (latest?.sequence ?? 0) + 1, cause: input.cause, payoutHoldActive: after, manual, mfaRecovery, complaint },
      reason: input.reason ?? null,
      requestId: input.requestId ?? null,
    });
  }
  return { sellerId, before, after, manual, mfaRecovery, complaint };
}
