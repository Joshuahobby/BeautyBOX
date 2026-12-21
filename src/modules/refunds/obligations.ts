import "server-only";
import type { Tx } from "@/server/db";
import type { RefundObligationSource } from "@/generated/prisma/client";
import { audit, SYSTEM_ACTOR } from "@/modules/audit/audit";
import { now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { lockReceipt, lockRefundCase } from "@/modules/shared/locks";
import { closeCaseIfDone, holdsRefundBudget, isOwedObligation, NOT_OWED_OBLIGATION_SOURCES, receiptRemaining } from "./cases";

// Refund obligations say what a refund case owes the shopper, and for what (a cancelled slice,
// the rest of a cancelled order, a return, goodwill). Allocations say how much of each refund
// pays which obligation: intended when the refund is created, verified once when the provider
// confirms it, released once when it fails or is rejected (Phase 2 M3a, spec §4.3.E).
//
// Two kinds of obligation are records rather than debts:
// - GOODWILL: the part of a staff refund beyond what the case owed. It is defined by its own
//   refund and never keeps a case open. It consumes the receipt's headroom only once its refund
//   has finally SUCCEEDED: a goodwill refund still in flight never shrinks a full-cancel residual,
//   and if it later succeeds on a case that owes specific amounts, the platform shortfall is
//   topped up at that moment (controller ruling, M3a Task 4 fix round 1).
// - SHORTFALL_PLATFORM: what the receipt can no longer cover (a goodwill refund already used
//   the headroom). Finance pays it outside pawaPay; it closes the gap when a case is closed.
//
// Every function here locks the receipt, then the case (DR-011). The caller has locked the order
// aggregate first when the command touches the order. All amounts are exact bigint RWF.
// commerce.enforce_refund_budget() (DR-043) is unchanged: these rows never move money.

type AllocationWithRefund = {
  intendedAmountRwf: bigint;
  verifiedAmountRwf: bigint | null;
  refund: { state: string; verificationFlag: string | null };
};

/** A refund whose allocation no longer pays anything: rejected, or failed without a review. */
function isDead(r: { state: string; verificationFlag: string | null }): boolean {
  return r.state === "REJECTED" || (r.state === "FAILED" && r.verificationFlag !== "NEEDS_REVIEW");
}

const sum = (values: bigint[]) => values.reduce((n, v) => n + v, 0n);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** What an allocation paid or will pay: a succeeded refund's verified amount (never above intended), else the intended amount. */
function effective(a: AllocationWithRefund): bigint {
  return a.refund.state === "SUCCEEDED" && a.verifiedAmountRwf !== null ? min(a.intendedAmountRwf, a.verifiedAmountRwf) : a.intendedAmountRwf;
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

/** A goodwill allocation whose refund holds budget but has not succeeded: its amount is still headroom. */
function inFlightGoodwill(a: AllocationWithRefund): bigint {
  return holdsRefundBudget(a.refund) && a.refund.state !== "SUCCEEDED" ? a.intendedAmountRwf : 0n;
}

function obligationsWithAllocations(tx: Tx, where: { caseId: string } | { receiptId: string }) {
  return tx.refundObligation.findMany({
    where,
    include: { allocations: { include: { refund: { select: { state: true, verificationFlag: true } } } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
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

/**
 * Full cancel: records the residual the receipt still owes the shopper (nothing when it is 0).
 * When what is owed and not yet refunded exceeds what the receipt can still refund, the
 * difference is recorded as SHORTFALL_PLATFORM (platform-funded) and audited; nothing throws.
 * Idempotent: a replay finds the residual and the shortfall already counted.
 */
export async function addResidualOrShortfall(
  tx: Tx,
  input: { caseId: string; orderId: string; receiptId: string; source: "FULL_CANCEL"; dedupeKey: string },
): Promise<void> {
  await lockReceipt(tx, input.receiptId);
  await lockRefundCase(tx, input.caseId);
  const residual = await owedUnallocatedRwf(tx, input.receiptId);
  if (residual > 0n) await insertObligation(tx, { ...input, amountRwf: residual });
  const gap = await shortfallGap(tx, input.receiptId);
  if (gap.shortfall > 0n) {
    await recordShortfall(tx, { caseId: input.caseId, orderId: input.orderId, receiptId: input.receiptId, dedupeKey: `${input.dedupeKey}:shortfall`, gap });
  }
  // A case whose whole gap is now platform-funded has no refund to wait for.
  await closeCaseIfDone(tx, input.caseId);
}

/**
 * What the receipt's refunds can no longer pay of what is owed: owed obligations not yet covered
 * by budget-holding allocations, minus the shortfall already recorded, minus the refundable
 * remainder (in-flight goodwill counted back as headroom: it has not consumed it yet).
 */
async function shortfallGap(tx: Tx, receiptId: string) {
  const obligations = await obligationsWithAllocations(tx, { receiptId });
  const outstanding = sum(
    obligations.filter((o) => isOwedObligation(o.source)).map((o) => o.amountRwf - min(o.amountRwf, sum(o.allocations.map(reserved)))),
  );
  const recorded = sum(obligations.filter((o) => o.source === "SHORTFALL_PLATFORM").map((o) => o.amountRwf));
  const inFlight = sum(obligations.filter((o) => o.source === "GOODWILL").flatMap((o) => o.allocations.map(inFlightGoodwill)));
  const headroom = BigInt(Math.max(0, await receiptRemaining(tx, receiptId))) + inFlight;
  return { outstanding, recorded, headroom, shortfall: outstanding - recorded - headroom };
}

async function recordShortfall(
  tx: Tx,
  input: { caseId: string; orderId: string; receiptId: string; dedupeKey: string; refundId?: string; gap: Awaited<ReturnType<typeof shortfallGap>> },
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
      ...(input.refundId ? { goodwillRefundId: input.refundId } : {}),
      amountRwf: Number(input.gap.shortfall),
      outstandingRwf: Number(input.gap.outstanding),
      remainingRwf: Number(input.gap.headroom),
    },
  });
}

/**
 * A goodwill refund has just SUCCEEDED (finishRefund, or finance recording it paid). If its case
 * owes specific amounts, the headroom it consumed may leave them unpayable from the receipt: the
 * platform shortfall is topped up by max(0, owed − refundable remaining − shortfall already
 * recorded), once per goodwill refund (`shortfall:{caseId}:goodwill:{refundId}`). It only ever
 * increases. The caller runs closeCaseIfDone afterwards. A goodwill refund that fails or is
 * rejected needs nothing: it never consumed headroom.
 */
export async function topUpShortfallForGoodwill(tx: Tx, refundId: string): Promise<void> {
  const refund = await tx.refund.findUniqueOrThrow({
    where: { id: refundId },
    include: { refundCase: true, allocations: { select: { obligation: { select: { source: true } } } } },
  });
  if (refund.state !== "SUCCEEDED" || !refund.allocations.some((a) => a.obligation.source === "GOODWILL")) return;
  await lockReceipt(tx, refund.receiptId);
  const refundCase = await lockRefundCase(tx, refund.caseId);
  if (refundCase.state !== "OPEN" || !(await hasOwedObligations(tx, refund.caseId))) return;
  const gap = await shortfallGap(tx, refund.receiptId);
  if (gap.shortfall <= 0n) return;
  await recordShortfall(tx, {
    caseId: refund.caseId,
    orderId: refund.refundCase.orderId,
    receiptId: refund.receiptId,
    dedupeKey: `shortfall:${refund.caseId}:goodwill:${refundId}`,
    refundId,
    gap,
  });
}

/**
 * On refund creation: the refund's amount goes to the case's open obligations, oldest first.
 * Any excess is a staff discretionary refund: on a STAFF_REQUEST case it becomes a GOODWILL
 * obligation (`goodwill:{refundId}`). A case that owes nothing specific (no obligations, today's
 * cancellation, overpayment and review cases) keeps its refunds unallocated. A case that owes
 * specific amounts refuses a refund beyond them.
 */
export async function allocateRefund(tx: Tx, refundId: string): Promise<void> {
  const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { refundCase: true } });
  await lockReceipt(tx, refund.receiptId);
  await lockRefundCase(tx, refund.caseId);
  if ((await tx.refundAllocation.count({ where: { refundId } })) > 0) return;
  const owed = (await obligationsWithAllocations(tx, { caseId: refund.caseId })).filter((o) => isOwedObligation(o.source));
  let left = refund.amountRwf;
  for (const o of owed) {
    if (left === 0n) break;
    const open = o.amountRwf - sum(o.allocations.map(claimed));
    if (open <= 0n) continue;
    const take = min(open, left);
    await tx.refundAllocation.create({ data: { refundId, obligationId: o.id, intendedAmountRwf: take, createdAt: now() }, select: { id: true } });
    left -= take;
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
  throw new DomainError("REFUND_LIMIT", `At most ${refund.amountRwf - left} RWF is still owed on this refund case.`);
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
