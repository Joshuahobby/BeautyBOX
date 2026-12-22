import "server-only";
import type { Tx } from "@/server/db";
import type { RefundObligationSource } from "@/generated/prisma/client";
import { audit, SYSTEM_ACTOR } from "@/modules/audit/audit";
import { now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { formatRwf, toRwf } from "@/modules/shared/money";
import { lockReceipt, lockRefundCase } from "@/modules/shared/locks";
import {
  allocationAmounts,
  closeCaseIfDone,
  holdsRefundBudget,
  isOwedObligation,
  NOT_OWED_OBLIGATION_SOURCES,
  pendingResidualDeferrals,
  receiptRemaining,
  RESIDUAL_DEFERRED,
  RESIDUAL_RESUMED,
  type ResidualInput,
} from "./cases";

// Refund obligations say what a refund case owes the shopper, and for what (a cancelled slice,
// the rest of a cancelled order, a return, goodwill). Allocations say how much of each refund
// pays which obligation: intended when the refund is created, verified once when the provider
// confirms it, released once when it fails or is rejected (Phase 2 M3a, spec §4.3.E).
//
// Two kinds of obligation are records rather than debts:
// - GOODWILL: the part of a staff refund beyond what the case owed. It is defined by its own
//   refund and never keeps a case open. It consumes the receipt's headroom only once its refund
//   has finally SUCCEEDED. A full-cancel residual is computed exactly once, from final goodwill
//   state: while a goodwill refund on the receipt is not final, the residual is deferred, and it
//   is computed when the last one finishes (controller ruling R8, M3a Task 4 fix round 2). So the
//   shopper is paid the same total however the timing falls.
// - SHORTFALL_PLATFORM: what the receipt can no longer cover (a goodwill refund already used
//   the headroom). Finance pays it outside pawaPay; it closes the gap when a case is closed.
//
// Every function here locks the receipt, then the case (DR-011). The caller has locked the order
// aggregate first when the command touches the order. All amounts are exact bigint RWF.
// commerce.enforce_refund_budget() (DR-043) is unchanged: these rows never move money.

type AllocationWithRefund = {
  /** What the allocation paid or will pay (allocationAmounts). */
  effectiveRwf: bigint;
  refund: { state: string; verificationFlag: string | null };
};

/** A refund whose allocation no longer pays anything: rejected, or failed without a review. */
function isDead(r: { state: string; verificationFlag: string | null }): boolean {
  return r.state === "REJECTED" || (r.state === "FAILED" && r.verificationFlag !== "NEEDS_REVIEW");
}

const sum = (values: bigint[]) => values.reduce((n, v) => n + v, 0n);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const atLeastZero = (v: bigint) => (v > 0n ? v : 0n);

/** What an allocation paid or will pay, never past what its refund records (allocationAmounts). */
function effective(a: AllocationWithRefund): bigint {
  return a.effectiveRwf;
}

/** How much of an obligation an allocation claims, so a second refund is never allocated to it. */
function claimed(a: AllocationWithRefund): bigint {
  return isDead(a.refund) ? 0n : effective(a);
}

/** How much of an obligation an allocation covers from the receipt's budget (as receiptRemaining counts refunds). */
function reserved(a: AllocationWithRefund): bigint {
  return holdsRefundBudget(a.refund) ? effective(a) : 0n;
}

/** How much of the receipt's headroom a goodwill allocation has consumed: only once its refund SUCCEEDED. */
function consumedGoodwill(a: AllocationWithRefund): bigint {
  return a.refund.state === "SUCCEEDED" ? effective(a) : 0n;
}

/**
 * A case's (or a receipt's) obligations, oldest first, each allocation with what it paid or will
 * pay. Every allocation of a refund is on its own case, so each refund's cap sees all of them.
 */
async function obligationsWithAllocations(tx: Tx, where: { caseId: string } | { receiptId: string }) {
  const rows = await tx.refundObligation.findMany({
    where,
    include: { allocations: { include: { refund: { select: { state: true, verificationFlag: true, amountRwf: true } } } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const amounts = allocationAmounts(rows.flatMap((o) => o.allocations));
  return rows.map((o) => ({ ...o, allocations: o.allocations.map((a) => ({ ...a, effectiveRwf: amounts.get(a.id)! })) }));
}

/** The platform-funded shortfall recorded for each obligation, by the obligation's dedupe key (`{key}:shortfall`). */
function ownShortfalls(obligations: { source: RefundObligationSource; dedupeKey: string; amountRwf: bigint }[]): Map<string, bigint> {
  const suffix = ":shortfall";
  return new Map(
    obligations.filter((o) => o.source === "SHORTFALL_PLATFORM" && o.dedupeKey.endsWith(suffix)).map((o) => [o.dedupeKey.slice(0, -suffix.length), o.amountRwf]),
  );
}

async function insertObligation(
  tx: Tx,
  input: {
    caseId: string;
    orderId: string;
    receiptId: string;
    source: RefundObligationSource;
    amountRwf: bigint;
    vendorOrderId?: string | null;
    returnRecordId?: string | null;
    vendorClawbackRwf?: bigint;
    platformFundedRwf?: bigint;
    dedupeKey: string;
  },
): Promise<{ obligationId: string; created: boolean }> {
  // The tables refuse 0: a zero amount is a caller bug, never a row.
  if (input.amountRwf <= 0n) throw new Error(`Refund obligation ${input.dedupeKey} must be more than 0 RWF; skip it instead.`);
  await lockReceipt(tx, input.receiptId);
  const refundCase = await lockRefundCase(tx, input.caseId);
  const existing = await tx.refundObligation.findUnique({ where: { dedupeKey: input.dedupeKey }, select: { id: true } });
  if (existing) return { obligationId: existing.id, created: false };
  if (refundCase.state !== "OPEN") throw new DomainError("ACTION_NOT_ALLOWED", "This refund case is closed. Open a new case for the money still owed.");
  const created = await tx.refundObligation.create({
    data: {
      caseId: input.caseId,
      orderId: input.orderId,
      receiptId: input.receiptId,
      vendorOrderId: input.vendorOrderId ?? null,
      returnRecordId: input.returnRecordId ?? null,
      source: input.source,
      amountRwf: input.amountRwf,
      vendorClawbackRwf: input.vendorClawbackRwf ?? 0n,
      platformFundedRwf: input.platformFundedRwf ?? 0n,
      dedupeKey: input.dedupeKey,
      createdAt: now(),
    },
    select: { id: true },
  });
  return { obligationId: created.id, created: true };
}

/** Records what a case owes. Idempotent by dedupe key: a replay returns the first row, `created: false`. */
export async function addObligation(
  tx: Tx,
  input: {
    caseId: string;
    orderId: string;
    receiptId: string;
    source: RefundObligationSource;
    amountRwf: bigint;
    vendorOrderId?: string;
    returnRecordId?: string;
    vendorClawbackRwf?: bigint;
    dedupeKey: string;
  },
): Promise<{ obligationId: string; created: boolean }> {
  return insertObligation(tx, input);
}

/**
 * Records a mandatory obligation whose amount is fixed (a return; later a cancelled slice), and
 * the part of it the receipt can no longer pay. The obligation is always recorded in full. When
 * what the receipt owes and has not yet refunded is more than it can still refund (an earlier
 * discretionary goodwill refund used the headroom), the difference is recorded as a
 * SHORTFALL_PLATFORM obligation (`{dedupeKey}:shortfall`, platform-funded, audited
 * REFUND_SHORTFALL_RECORDED) that Finance pays outside pawaPay. Nothing throws.
 *
 * The shortfall recorded is this obligation's own, at most its amount: `min(amount, max(0, gap))`
 * (ruling R14). Every mandatory obligation records its own shortfall when it is inserted, so a
 * later obligation never inherits a gap an earlier one left uncovered.
 *
 * Returns `payableRwf`: how much a pawaPay refund may now be requested for (the amount minus that
 * capped shortfall, never below 0), and `shortfallRwf`. Idempotent: a replay returns the same
 * numbers and writes nothing.
 *
 * Unlike the full-cancel residual (addResidualOrShortfall), this never defers while a goodwill
 * refund is in flight. The obligation's amount is fixed whatever goodwill does; only the split
 * between the pawaPay refund and BeautyBOX's platform-funded part depends on the timing, so the
 * shopper is paid the same total either way. An in-flight goodwill refund that holds budget
 * counts as if it will succeed; if it later fails, its own amount becomes refundable again.
 */
export async function addObligationWithShortfall(
  tx: Tx,
  input: Parameters<typeof addObligation>[1],
): Promise<{ obligationId: string; created: boolean; payableRwf: bigint; shortfallRwf: bigint }> {
  const { obligationId, created } = await insertObligation(tx, input);
  const shortfallKey = `${input.dedupeKey}:shortfall`;
  if (created) {
    const gap = await shortfallGap(tx, input.receiptId);
    const own = min(input.amountRwf, gap.shortfall > 0n ? gap.shortfall : 0n);
    if (own > 0n) {
      await recordShortfall(tx, { caseId: input.caseId, orderId: input.orderId, receiptId: input.receiptId, dedupeKey: shortfallKey, gap: { ...gap, shortfall: own } });
    }
  }
  const obligation = await tx.refundObligation.findUniqueOrThrow({ where: { id: obligationId }, select: { amountRwf: true } });
  const shortfall = await tx.refundObligation.findUnique({ where: { dedupeKey: shortfallKey }, select: { amountRwf: true } });
  const shortfallRwf = shortfall?.amountRwf ?? 0n;
  const payableRwf = obligation.amountRwf > shortfallRwf ? obligation.amountRwf - shortfallRwf : 0n;
  return { obligationId, created, payableRwf, shortfallRwf };
}

/**
 * The receipt's verified amount minus everything already owed from it: every obligation (a
 * goodwill one only for what its SUCCEEDED refund paid; never a platform shortfall, which the
 * receipt does not pay), and any refund holding budget that no obligation accounts for (refunds
 * made before obligations existed). Negative when goodwill used more than the receipt can still cover.
 */
export async function owedUnallocatedRwf(tx: Tx, receiptId: string): Promise<bigint> {
  const receipt = await tx.paymentReceipt.findUniqueOrThrow({ where: { id: receiptId }, select: { verifiedAmountRwf: true } });
  const obligations = await obligationsWithAllocations(tx, { receiptId });
  const owed = sum(
    obligations.map((o) => (o.source === "SHORTFALL_PLATFORM" ? 0n : o.source === "GOODWILL" ? sum(o.allocations.map(consumedGoodwill)) : o.amountRwf)),
  );
  const refunds = await tx.refund.findMany({ where: { receiptId }, include: { allocations: { select: { intendedAmountRwf: true } } } });
  const unaccounted = sum(
    refunds.filter(holdsRefundBudget).map((r) => {
      const rest = r.amountRwf - sum(r.allocations.map((a) => a.intendedAmountRwf));
      return rest > 0n ? rest : 0n;
    }),
  );
  return receipt.verifiedAmountRwf - owed - unaccounted;
}

/** Goodwill refunds on the receipt that are not final: requested (may still be approved), with the provider, or failed under review. */
async function goodwillInFlight(tx: Tx, receiptId: string): Promise<number> {
  return tx.refund.count({
    where: {
      receiptId,
      allocations: { some: { obligation: { source: "GOODWILL" } } },
      OR: [{ state: { in: ["REQUESTED", "APPROVED", "QUEUED", "SUBMITTED", "PENDING"] } }, { state: "FAILED", verificationFlag: "NEEDS_REVIEW" }],
    },
  });
}

/**
 * Full cancel: records the residual the receipt still owes the shopper (nothing when it is 0).
 * When what is owed and not yet refunded exceeds what the receipt can still refund, the
 * difference is recorded as SHORTFALL_PLATFORM (platform-funded) and audited; nothing throws.
 *
 * While a goodwill refund on the receipt is not final, nothing is recorded: the deferral is
 * audited (REFUND_RESIDUAL_DEFERRED) and the case cannot close until resumeDeferredResidual runs
 * this again from final goodwill state. Idempotent: a replay finds the residual and the shortfall
 * already counted, and a deferral is audited once per dedupe key.
 */
export async function addResidualOrShortfall(tx: Tx, input: ResidualInput): Promise<void> {
  await lockReceipt(tx, input.receiptId);
  await lockRefundCase(tx, input.caseId);
  const pending = await pendingResidualDeferrals(tx, input.caseId);
  const deferredBefore = pending.some((d) => d.dedupeKey === input.dedupeKey);
  if ((await goodwillInFlight(tx, input.receiptId)) > 0) {
    if (!deferredBefore) {
      await audit(tx, { actor: SYSTEM_ACTOR, entityType: "refund_case", entityId: input.caseId, action: RESIDUAL_DEFERRED, after: { ...input } });
    }
    return;
  }
  const residual = await owedUnallocatedRwf(tx, input.receiptId);
  if (residual > 0n) await insertObligation(tx, { ...input, amountRwf: residual });
  const gap = await shortfallGap(tx, input.receiptId);
  if (gap.shortfall > 0n) {
    await recordShortfall(tx, { caseId: input.caseId, orderId: input.orderId, receiptId: input.receiptId, dedupeKey: `${input.dedupeKey}:shortfall`, gap });
  }
  if (deferredBefore) {
    await audit(tx, { actor: SYSTEM_ACTOR, entityType: "refund_case", entityId: input.caseId, action: RESIDUAL_RESUMED, after: { ...input, residualRwf: toRwf(residual > 0n ? residual : 0n) } });
  }
  // A case whose whole gap is now platform-funded has no refund to wait for.
  await closeCaseIfDone(tx, input.caseId);
}

/**
 * A refund on this receipt has just become final (succeeded, or released: failed without review,
 * rejected, or a review finance resolved as recorded). When the order is cancelled, a full-cancel
 * residual was deferred and no goodwill refund is still in flight, the residual is computed now
 * with the deferred inputs, from final goodwill state, and the case is closed if that settles it.
 * A replay finds nothing pending and changes nothing.
 */
export async function resumeDeferredResidual(tx: Tx, receiptId: string): Promise<void> {
  const open = await tx.refundCase.findFirst({ where: { receiptId, state: "OPEN" }, select: { id: true, orderId: true } });
  if (!open) return;
  const pending = await pendingResidualDeferrals(tx, open.id);
  if (pending.length === 0) return;
  const order = await tx.order.findUniqueOrThrow({ where: { id: open.orderId }, select: { state: true } });
  if (order.state !== "CANCELLED" || (await goodwillInFlight(tx, receiptId)) > 0) return;
  for (const deferred of pending) await addResidualOrShortfall(tx, deferred);
  await closeCaseIfDone(tx, open.id);
}

/**
 * What the receipt's refunds can no longer pay of what is owed: owed obligations not yet covered
 * by budget-holding allocations, minus the shortfall already recorded, minus the refundable
 * remainder. Computed only when no goodwill refund is in flight.
 */
async function shortfallGap(tx: Tx, receiptId: string) {
  const obligations = await obligationsWithAllocations(tx, { receiptId });
  const outstanding = sum(
    obligations.filter((o) => isOwedObligation(o.source)).map((o) => o.amountRwf - min(o.amountRwf, sum(o.allocations.map(reserved)))),
  );
  const recorded = sum(obligations.filter((o) => o.source === "SHORTFALL_PLATFORM").map((o) => o.amountRwf));
  const left = await receiptRemaining(tx, receiptId);
  const remaining = left > 0n ? left : 0n;
  return { outstanding, recorded, remaining, shortfall: outstanding - recorded - remaining };
}

async function recordShortfall(
  tx: Tx,
  input: { caseId: string; orderId: string; receiptId: string; dedupeKey: string; gap: Awaited<ReturnType<typeof shortfallGap>> },
) {
  const { obligationId, created } = await insertObligation(tx, {
    caseId: input.caseId,
    orderId: input.orderId,
    receiptId: input.receiptId,
    source: "SHORTFALL_PLATFORM",
    amountRwf: input.gap.shortfall,
    platformFundedRwf: input.gap.shortfall,
    dedupeKey: input.dedupeKey,
  });
  if (!created) return;
  await audit(tx, {
    actor: SYSTEM_ACTOR,
    entityType: "refund_obligation",
    entityId: obligationId,
    action: "REFUND_SHORTFALL_RECORDED",
    after: {
      caseId: input.caseId,
      orderId: input.orderId,
      receiptId: input.receiptId,
      amountRwf: toRwf(input.gap.shortfall),
      outstandingRwf: toRwf(input.gap.outstanding),
      remainingRwf: toRwf(input.gap.remaining),
    },
  });
}

/**
 * On refund creation: the refund's amount goes to the case's open obligations, oldest first (or,
 * with `targetObligationId`, only to that one: a return's own refund pays its own RETURN
 * obligation). Any excess is a staff discretionary refund: on a STAFF_REQUEST case it becomes a
 * GOODWILL obligation (`goodwill:{refundId}`). A case that owes nothing specific (no obligations,
 * today's cancellation, overpayment and review cases) keeps its refunds unallocated. A case that
 * owes specific amounts refuses a refund beyond them.
 *
 * What pawaPay may pay of an obligation is its amount minus its own platform shortfall
 * (`{key}:shortfall`), which Finance pays outside pawaPay and which never shrinks once recorded,
 * even when a goodwill refund that caused it later fails. Across the case, the refunds never claim
 * more than the owed obligations minus every platform shortfall on the case (a full-cancel
 * shortfall covers several obligations). So the shopper is never paid the same money twice.
 */
export async function allocateRefund(tx: Tx, refundId: string, options: { targetObligationId?: string } = {}): Promise<void> {
  const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { refundCase: true } });
  await lockReceipt(tx, refund.receiptId);
  await lockRefundCase(tx, refund.caseId);
  if ((await tx.refundAllocation.count({ where: { refundId } })) > 0) return;
  const obligations = await obligationsWithAllocations(tx, { caseId: refund.caseId });
  const owed = obligations.filter((o) => isOwedObligation(o.source));
  const shortfallOf = ownShortfalls(obligations);
  const claimedOf = (o: (typeof owed)[number]) => min(o.amountRwf, sum(o.allocations.map(claimed)));
  let caseLeft = atLeastZero(
    sum(owed.map((o) => o.amountRwf - claimedOf(o))) - sum(obligations.filter((o) => o.source === "SHORTFALL_PLATFORM").map((o) => o.amountRwf)),
  );
  let left = refund.amountRwf;
  for (const o of owed) {
    if (left === 0n || caseLeft === 0n) break;
    if (options.targetObligationId && o.id !== options.targetObligationId) continue;
    const open = o.amountRwf - claimedOf(o) - (shortfallOf.get(o.dedupeKey) ?? 0n);
    if (open <= 0n) continue;
    const take = min(min(open, left), caseLeft);
    await tx.refundAllocation.create({ data: { refundId, obligationId: o.id, intendedAmountRwf: take, createdAt: now() }, select: { id: true } });
    left -= take;
    caseLeft -= take;
  }
  if (left === 0n) return;
  if (refund.refundCase.source === "STAFF_REQUEST") {
    const { obligationId } = await insertObligation(tx, {
      caseId: refund.caseId,
      orderId: refund.refundCase.orderId,
      receiptId: refund.receiptId,
      source: "GOODWILL",
      amountRwf: left,
      dedupeKey: `goodwill:${refundId}`,
    });
    await tx.refundAllocation.create({ data: { refundId, obligationId, intendedAmountRwf: left, createdAt: now() }, select: { id: true } });
    return;
  }
  if (owed.length === 0) return;
  const stillOwed = refund.amountRwf - left;
  throw new DomainError("REFUND_LIMIT", stillOwed > 0n ? `At most ${formatRwf(toRwf(stillOwed))} is still owed on this refund case.` : "Nothing more is owed on this refund case.");
}

/**
 * What the receipt must still be able to refund for its mandatory obligations (a return, a slice
 * cancel, a full-cancel residual): what they owe, less what refunds holding budget already cover,
 * less what BeautyBOX pays outside pawaPay as platform shortfalls. Never below 0.
 */
export async function mandatoryOutstandingRwf(tx: Tx, receiptId: string): Promise<bigint> {
  const gap = await shortfallGap(tx, receiptId);
  return atLeastZero(gap.outstanding - gap.recorded);
}

/**
 * The refund cases on a receipt that hold a mandatory obligation its budget-holding refunds do not
 * cover in full, each with the amount still uncovered (counted as mandatoryOutstandingRwf counts
 * it, before platform shortfalls). Empty when every such obligation is covered.
 */
export async function uncoveredOwedByCase(tx: Tx, receiptId: string): Promise<Map<string, bigint>> {
  const byCase = new Map<string, bigint>();
  for (const o of await obligationsWithAllocations(tx, { receiptId })) {
    if (!isOwedObligation(o.source)) continue;
    const uncovered = o.amountRwf - min(o.amountRwf, sum(o.allocations.map(reserved)));
    if (uncovered > 0n) byCase.set(o.caseId, (byCase.get(o.caseId) ?? 0n) + uncovered);
  }
  return byCase;
}

/**
 * Settles a refund's allocations once its outcome is known.
 * - SUCCEEDED: the verified amount (the provider's when it differs, else the refund's) fills the
 *   allocations in order, each up to its intended amount. Also used for a provider success that
 *   arrives after a failure (DR-043): the evidence is kept even on a released allocation.
 * - RELEASED: the refund failed without review or was rejected; its allocations pay nothing.
 * Each value is set once (a DB trigger refuses a second write), so replays change nothing.
 */
export async function settleAllocations(tx: Tx, refundId: string, outcome: "SUCCEEDED" | "RELEASED", verifiedAmountRwf?: bigint): Promise<void> {
  if (outcome === "RELEASED") {
    await tx.refundAllocation.updateMany({ where: { refundId, releasedAt: null }, data: { releasedAt: now() } });
    return;
  }
  const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, select: { amountRwf: true } });
  const allocations = await tx.refundAllocation.findMany({ where: { refundId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  let left = (verifiedAmountRwf ?? refund.amountRwf) - sum(allocations.map((a) => a.verifiedAmountRwf ?? 0n));
  for (const a of allocations) {
    if (a.verifiedAmountRwf !== null) continue;
    const verified = left > 0n ? min(a.intendedAmountRwf, left) : 0n;
    await tx.refundAllocation.updateMany({ where: { id: a.id, verifiedAmountRwf: null }, data: { verifiedAmountRwf: verified } });
    left -= verified;
  }
}

/** True when the case owes specific amounts (other than goodwill or a platform shortfall). */
export async function hasOwedObligations(tx: Tx, caseId: string): Promise<boolean> {
  return (await tx.refundObligation.count({ where: { caseId, source: { notIn: [...NOT_OWED_OBLIGATION_SOURCES] } } })) > 0;
}
