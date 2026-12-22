import "server-only";
import type { Tx } from "@/server/db";
import type { RefundCaseSource, RefundObligationSource } from "@/generated/prisma/client";
import { now } from "@/modules/shared/clock";

// Refund/resolution cases. Opening a case moves no money: refunds are requested,
// approved (ADMIN/FINANCE), budget-reserved and submitted separately (I10).
//
// One OPEN case per receipt, whatever triggered it (stock hold, cancellation,
// overpayment, review, staff request): a later trigger for the same money adds to that
// case instead of stacking a second one that could never close (RF-16). No case is
// opened for a receipt that has nothing left to refund.

/**
 * A refund whose amount cannot be refunded again: approved through succeeded, or failed but
 * flagged NEEDS_REVIEW (the provider's records differ, so money may have left) until finance
 * resolves the review (DR-043).
 */
export function holdsRefundBudget(r: { state: string; verificationFlag: string | null }): boolean {
  return ["APPROVED", "QUEUED", "SUBMITTED", "PENDING", "SUCCEEDED"].includes(r.state) || (r.state === "FAILED" && r.verificationFlag === "NEEDS_REVIEW");
}

/**
 * An obligation the shopper is owed and a case must see paid before it closes. GOODWILL is
 * defined by its own refund, and SHORTFALL_PLATFORM is paid by Finance outside pawaPay, so
 * neither is a debt the case's refunds must cover (Phase 2 M3a).
 */
export const NOT_OWED_OBLIGATION_SOURCES = ["GOODWILL", "SHORTFALL_PLATFORM"] as const satisfies readonly RefundObligationSource[];

export function isOwedObligation(source: RefundObligationSource): boolean {
  return !(NOT_OWED_OBLIGATION_SOURCES as readonly RefundObligationSource[]).includes(source);
}

/** An allocation with what its refund records: enough to say what it paid (allocationAmounts). */
export type CappableAllocation = {
  id: string;
  refundId: string;
  createdAt: Date;
  intendedAmountRwf: bigint;
  verifiedAmountRwf: bigint | null;
  refund: { state: string; amountRwf: bigint };
};

/**
 * What each allocation paid or will pay: a succeeded refund's verified amount (never above the
 * intended amount), else the intended amount. A refund's allocations, oldest first, never add up
 * to more than the refund's recorded amount: a finance review can record a refund as paid for
 * less after the provider's evidence was written on its allocations (DR-043). Every reader of
 * allocations (case closing, open amounts, budget, goodwill consumed) uses this one rule.
 */
export function allocationAmounts(allocations: readonly CappableAllocation[]): Map<string, bigint> {
  const ordered = [...allocations].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const left = new Map<string, bigint>();
  const amounts = new Map<string, bigint>();
  for (const a of ordered) {
    const cap = left.get(a.refundId) ?? a.refund.amountRwf;
    const paid = a.refund.state === "SUCCEEDED" && a.verifiedAmountRwf !== null && a.verifiedAmountRwf < a.intendedAmountRwf ? a.verifiedAmountRwf : a.intendedAmountRwf;
    const amount = paid > cap ? (cap > 0n ? cap : 0n) : paid;
    left.set(a.refundId, cap - amount);
    amounts.set(a.id, amount);
  }
  return amounts;
}

/**
 * A provider-confirmed amount finance must still check: confirmed in a currency other than RWF or
 * unreadable (no amount kept), or for more than the refund. A case never closes over one (spec
 * §4.3.E). A confirmed amount below the refund is verified as paid, and the rest stays owed.
 */
export function hasUnresolvedMismatch(r: { verificationFlag: string | null; providerAmountRwf: bigint | null; amountRwf: bigint }): boolean {
  return r.verificationFlag === "MISMATCH" && (r.providerAmountRwf === null || r.providerAmountRwf > r.amountRwf);
}

/** The inputs of a full-cancel residual (refunds/obligations.ts addResidualOrShortfall). */
export type ResidualInput = { caseId: string; orderId: string; receiptId: string; source: "FULL_CANCEL"; dedupeKey: string };

export const RESIDUAL_DEFERRED = "REFUND_RESIDUAL_DEFERRED";
export const RESIDUAL_RESUMED = "REFUND_RESIDUAL_RESUMED";

/**
 * Full-cancel residuals deferred on this case (a goodwill refund was in flight) and not yet
 * computed: a REFUND_RESIDUAL_DEFERRED audit with no REFUND_RESIDUAL_RESUMED audit for the same
 * dedupe key. The audit rows are the record, written in the same transaction as the decision.
 */
export async function pendingResidualDeferrals(tx: Tx, caseId: string): Promise<ResidualInput[]> {
  const rows = await tx.auditEvent.findMany({
    where: { entityType: "refund_case", entityId: caseId, action: { in: [RESIDUAL_DEFERRED, RESIDUAL_RESUMED] } },
    orderBy: { occurredAt: "asc" },
    select: { action: true, afterSummary: true },
  });
  const pending = new Map<string, ResidualInput>();
  for (const row of rows) {
    const input = row.afterSummary as ResidualInput;
    if (row.action === RESIDUAL_DEFERRED) pending.set(input.dedupeKey, { caseId: input.caseId, orderId: input.orderId, receiptId: input.receiptId, source: "FULL_CANCEL", dedupeKey: input.dedupeKey });
    else pending.delete(input.dedupeKey);
  }
  return [...pending.values()];
}

/** Money still refundable from a receipt: verified amount minus succeeded and reserved refunds. */
export async function receiptRemaining(tx: Tx, receiptId: string): Promise<bigint> {
  const receipt = await tx.paymentReceipt.findUniqueOrThrow({ where: { id: receiptId } });
  const refunds = await tx.refund.findMany({ where: { receiptId } });
  return receipt.verifiedAmountRwf - refunds.filter(holdsRefundBudget).reduce((n, r) => n + r.amountRwf, 0n);
}

export async function openRefundCase(
  tx: Tx,
  input: { orderId: string; receiptId: string | null; source: RefundCaseSource; reason: string; requestedByStaffId?: string | null },
  options: { evenWhenExhausted?: boolean } = {},
): Promise<string | null> {
  const existing = await tx.refundCase.findFirst({
    where: input.receiptId
      ? { receiptId: input.receiptId, state: "OPEN" }
      : { orderId: input.orderId, receiptId: null, source: input.source, state: "OPEN" },
    orderBy: { createdAt: "asc" },
  });
  if (existing) {
    // A staff request closes once its own refunds are final; any other trigger means the
    // customer is owed the whole collection. The case takes on that stronger purpose, so it
    // cannot close while money is still owed (DR-043 review).
    if (existing.source === "STAFF_REQUEST" && input.source !== "STAFF_REQUEST") {
      await tx.refundCase.update({ where: { id: existing.id }, data: { source: input.source, reason: `${input.reason} (was: ${existing.reason})`.slice(0, 500) } });
    }
    return existing.id;
  }
  // A mandatory obligation (a return) is owed even when goodwill used the whole receipt: with
  // evenWhenExhausted the case is opened anyway, to carry its platform shortfall.
  if (input.receiptId && !options.evenWhenExhausted && (await receiptRemaining(tx, input.receiptId)) <= 0n) return null;
  const created = await tx.refundCase.create({
    data: {
      orderId: input.orderId,
      receiptId: input.receiptId,
      source: input.source,
      reason: input.reason,
      requestedByStaffId: input.requestedByStaffId ?? null,
      createdAt: now(),
    },
  });
  return created.id;
}

/**
 * Closes a case when its purpose is fulfilled.
 * - A case that owes specific amounts (refund obligations other than goodwill and a platform
 *   shortfall: a cancelled slice, the rest of a cancelled order, a return) closes when all its
 *   refunds are final and the provider-verified allocations of its succeeded refunds cover every
 *   such obligation. Only what the case records as a platform shortfall may stay unpaid by
 *   refunds: Finance settles it outside pawaPay.
 * - Otherwise, today's rule. A case created by a staff request (a discretionary, possibly
 *   partial refund) closes when all its refunds are final. Every other case (cancellation,
 *   stock hold, overpayment, payment review) means the customer is owed the collected money,
 *   so it stays open until the receipt is fully refunded: a partial refund never silently
 *   closes it (RF-16).
 */
export async function closeCaseIfDone(tx: Tx, caseId: string): Promise<void> {
  const refundCase = await tx.refundCase.findUniqueOrThrow({ where: { id: caseId }, include: { refunds: true } });
  if (refundCase.state !== "OPEN") return;
  // A failed refund still under finance review is not final: money may have left (DR-043).
  const allFinal = refundCase.refunds.every((r) => r.state === "SUCCEEDED" || r.state === "REJECTED" || (r.state === "FAILED" && r.verificationFlag !== "NEEDS_REVIEW"));
  // An amount the provider confirmed that finance must still check (spec §4.3.E).
  if (refundCase.refunds.some(hasUnresolvedMismatch)) return;
  // A deferred full-cancel residual is still owed but not yet recorded: never close before it is.
  if ((await pendingResidualDeferrals(tx, caseId)).length > 0) return;
  const obligations = await tx.refundObligation.findMany({ where: { caseId } });
  const owed = obligations.filter((o) => isOwedObligation(o.source));
  // Without owed allocations there is no coverage check to catch an underpayment.
  if (!owed.length && refundCase.refunds.some((r) => r.verificationFlag === "MISMATCH")) return;
  let done: boolean;
  if (owed.length > 0) {
    // Verified coverage per obligation, from succeeded refunds only. Each allocation counts at most
    // its intended amount, and each refund at most what it is recorded to have paid back: evidence
    // from a late provider success never covers more than finance later records as paid.
    const covered = new Map<string, bigint>();
    const succeeded = refundCase.refunds.filter((r) => r.state === "SUCCEEDED").map((r) => r.id);
    const allocations = await tx.refundAllocation.findMany({
      where: { refundId: { in: succeeded }, verifiedAmountRwf: { not: null } },
      include: { refund: { select: { state: true, amountRwf: true } } },
    });
    const amounts = allocationAmounts(allocations);
    for (const a of allocations) covered.set(a.obligationId, (covered.get(a.obligationId) ?? 0n) + amounts.get(a.id)!);
    const uncovered = owed.reduce((n, o) => {
      const verified = covered.get(o.id) ?? 0n;
      return verified >= o.amountRwf ? n : n + (o.amountRwf - verified);
    }, 0n);
    const platformFunded = obligations.reduce((n, o) => (o.source === "SHORTFALL_PLATFORM" ? n + o.amountRwf : n), 0n);
    done = allFinal && uncovered <= platformFunded;
  } else if (refundCase.source === "STAFF_REQUEST") {
    done = refundCase.refunds.length > 0 && allFinal;
  } else if (refundCase.receiptId) {
    const receipt = await tx.paymentReceipt.findUniqueOrThrow({ where: { id: refundCase.receiptId } });
    const succeeded = await tx.refund.findMany({ where: { receiptId: refundCase.receiptId, state: "SUCCEEDED" } });
    done = allFinal && succeeded.reduce((n, r) => n + r.amountRwf, 0n) >= receipt.verifiedAmountRwf;
  } else {
    done = refundCase.refunds.length > 0 && allFinal;
  }
  if (done) await tx.refundCase.update({ where: { id: caseId }, data: { state: "CLOSED", closedAt: now() } });
}
