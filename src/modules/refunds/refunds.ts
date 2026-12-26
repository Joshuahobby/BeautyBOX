import "server-only";
import { randomUUID } from "node:crypto";
import { db, transaction, type Tx } from "@/server/db";
import { paymentAdapter } from "@/adapters/registry";
import { addSeconds, now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { audit } from "@/modules/audit/audit";
import { backoffSeconds, enqueueJob, rescheduleJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import { createNotificationIntent } from "@/modules/notifications/intents";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { closeCaseIfDone, holdsRefundBudget, openRefundCase } from "./cases";
import { allocateRefund, hasOwedObligations, mandatoryOutstandingRwf, resumeDeferredResidual, settleAllocations, uncoveredOwedByCase } from "./obligations";
import { lockOrderAggregate, lockReceipt, lockRefundCase } from "@/modules/shared/locks";
import { REFUND_CHECK_KEY } from "@/modules/payments/handlers";
import { openOperation, operationView, resolveOperations, type OperationView } from "@/modules/operations/operations";

// Refunds (FSD REF-01/02, Data-and-State-Model "Refund transaction", T11/T12).
// - Requests record intent; only ADMIN/FINANCE approve.
// - Approval locks the receipt and reserves budget: approved + queued + submitted +
//   pending + succeeded refunds never exceed the verified collection (also a DB trigger).
// - One provider refund per deposit in flight at a time (partial unique index).
// - The provider refund id is fixed at approval and reused on every retry; an unknown
//   outcome is looked up, never resubmitted as a new refund.
// - A refund flagged NEEDS_REVIEW (the provider's records differ from ours) keeps its amount
//   reserved, even when failed, until finance resolves the review (DR-043).
// - A refund is allocated to what its case owes when it is created; the provider's outcome
//   verifies or releases those allocations (obligations.ts, Phase 2 M3a).

const RESERVING = ["APPROVED", "QUEUED", "SUBMITTED", "PENDING", "SUCCEEDED"] as const;
const IN_FLIGHT = ["SUBMITTED", "PENDING"] as const;
const REFUND_SUBMIT_KEY = (providerRefundId: string) => `refund-submit:${providerRefundId}`;

/** Receipts whose money belongs to the order (the order's payment state follows them). */
export const ORDER_MONEY_DISPOSITIONS = ["APPLIED", "AFTER_CANCELLATION", "REVIEW"] as const;

export type RefundView = {
  id: string;
  orderId: string;
  receiptId: string;
  amountRwf: number;
  currency: "RWF";
  reason: string;
  version: number;
  state: "REQUESTED" | "APPROVED" | "QUEUED" | "SUBMITTED" | "PENDING" | "SUCCEEDED" | "FAILED" | "REJECTED";
  providerRefundId: string | null;
  // Additions (CC-17): a provider-confirmed amount that differs from the request.
  verificationFlag: "MISMATCH" | "NEEDS_REVIEW" | "UNKNOWN" | null;
  providerAmountRwf: number | null;
};

export type ReceiptView = {
  id: string;
  orderId: string;
  amountRwf: number;
  currency: "RWF";
  verifiedAt: string;
  providerReference: string;
  refundedRwf: number;
  reservedRefundRwf: number;
  remainingRefundableRwf: number;
};

export async function refundView(id: string): Promise<RefundView> {
  const r = await db().refund.findUniqueOrThrow({ where: { id }, include: { refundCase: true } });
  return {
    id: r.id,
    orderId: r.refundCase.orderId,
    receiptId: r.receiptId,
    amountRwf: toRwf(r.amountRwf),
    currency: "RWF",
    reason: r.reason,
    version: r.version,
    state: r.state,
    providerRefundId: r.providerRefundId,
    verificationFlag: r.verificationFlag,
    providerAmountRwf: r.providerAmountRwf === null ? null : toRwf(r.providerAmountRwf),
  };
}

export async function receiptBudget(client: Tx | ReturnType<typeof db>, receiptId: string) {
  const receipt = await client.paymentReceipt.findUniqueOrThrow({ where: { id: receiptId } });
  const refunds = await client.refund.findMany({ where: { receiptId } });
  // Exact bigint arithmetic; the number fields are the same amounts for display, through toRwf.
  const sum = (rows: typeof refunds) => rows.reduce((n, r) => n + r.amountRwf, 0n);
  const collectedRwf = receipt.verifiedAmountRwf;
  const refundedRwf = sum(refunds.filter((r) => r.state === "SUCCEEDED"));
  const reservedRwf = sum(refunds.filter((r) => r.state !== "SUCCEEDED" && holdsRefundBudget(r)));
  const left = collectedRwf - refundedRwf - reservedRwf;
  const remainingRwf = left > 0n ? left : 0n;
  return {
    receipt, collectedRwf, refundedRwf, reservedRwf, remainingRwf,
    collected: toRwf(collectedRwf), refunded: toRwf(refundedRwf), reserved: toRwf(reservedRwf), remaining: toRwf(remainingRwf),
  };
}

export async function receiptView(receiptId: string): Promise<ReceiptView> {
  const b = await receiptBudget(db(), receiptId);
  return {
    id: b.receipt.id,
    orderId: b.receipt.orderId,
    amountRwf: b.collected,
    currency: "RWF",
    verifiedAt: b.receipt.verifiedAt.toISOString(),
    providerReference: b.receipt.providerTransactionId ?? b.receipt.evidenceRef,
    refundedRwf: b.refunded,
    reservedRefundRwf: b.reserved,
    remainingRefundableRwf: b.remaining,
  };
}

export async function requestRefund(
  staff: StaffIdentity,
  input: { orderId: string; receiptId: string; amountRwf: number; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<RefundView> {
  if (!can(staff.role, "refunds.request")) throw new DomainError("FORBIDDEN", "Your role does not allow refund requests.");
  if (!input.reason.trim()) throw new DomainError("VALIDATION_ERROR", "Give the refund reason.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  const id = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, { scope: `staff:${staff.staffId}:refund-request`, key: idempotencyKey, requestHash: requestHash("requestRefund", input) });
    if (claim.kind === "REPLAY") return claim.resourceId;
    const found = await tx.paymentReceipt.findUnique({ where: { id: input.receiptId }, select: { orderId: true } });
    if (!found || found.orderId !== input.orderId) throw notFound();
    // DR-011: order aggregate -> receipt -> case -> refund, so allocating to the case's
    // obligations is serialized with every other writer of this money.
    await lockOrderAggregate(tx, input.orderId);
    const receipt = await lockReceipt(tx, input.receiptId);
    const budget = await receiptBudget(tx, receipt.id);
    if (!Number.isSafeInteger(input.amountRwf) || input.amountRwf < 1 || BigInt(input.amountRwf) > budget.remainingRwf) {
      throw new DomainError("REFUND_LIMIT", `At most ${budget.remaining} RWF can still be refunded from this payment.`);
    }
    const caseId = await openRefundCase(tx, { orderId: input.orderId, receiptId: receipt.id, source: "STAFF_REQUEST", reason: input.reason.trim(), requestedByStaffId: staff.staffId });
    if (!caseId) throw new DomainError("REFUND_LIMIT", "Nothing is left to refund from this payment.");
    await lockRefundCase(tx, caseId);
    const refund = await tx.refund.create({
      data: { caseId, receiptId: receipt.id, amountRwf: BigInt(input.amountRwf), reason: input.reason.trim(), requestedByStaffId: staff.staffId },
    });
    await allocateRefund(tx, refund.id);
    await audit(tx, { actor: { type: "STAFF", id: staff.staffId }, entityType: "refund", entityId: refund.id, action: "REFUND_REQUESTED", after: { amountRwf: input.amountRwf, orderId: input.orderId }, reason: input.reason.trim(), requestId });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "refund", resourceId: refund.id, responseStatus: 201 });
    return refund.id;
  });
  return refundView(id);
}

export async function decideRefund(
  staff: StaffIdentity,
  refundId: string,
  input: { expectedVersion: number; decision: "APPROVE" | "REJECT"; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<RefundView> {
  if (!can(staff.role, "refunds.approve")) throw new DomainError("FORBIDDEN", "Only finance or an administrator can approve refunds.");
  if (!input.reason.trim()) throw new DomainError("VALIDATION_ERROR", "Give the decision reason.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, { scope: `staff:${staff.staffId}:refund-decision:${refundId}`, key: idempotencyKey, requestHash: requestHash("decideRefund", input) });
    if (claim.kind === "REPLAY") return;
    const ref = await tx.refund.findUnique({ where: { id: refundId } });
    if (!ref) throw notFound();
    // Lock order: checkout -> order -> receipt -> refund case -> refund. The receipt lock serializes every budget
    // decision; the order lock comes first because a rejection may record a deferred residual.
    await lockRefundAggregate(tx, refundId);
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    if (refund.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", "This refund changed. Reload before deciding.");
    if (refund.state !== "REQUESTED") throw new DomainError("ACTION_NOT_ALLOWED", "Only a requested refund can be approved or rejected.");
    const at = now();
    if (input.decision === "REJECT") {
      await tx.refund.update({ where: { id: refundId }, data: { state: "REJECTED", version: { increment: 1 } } });
      await settleAllocations(tx, refundId, "RELEASED");
      // A rejected goodwill refund may be the last one a deferred full-cancel residual waits for.
      await resumeDeferredResidual(tx, refund.receiptId);
      // A case that owes specific amounts may now be settled by its other refunds, and one that only asked for a
      // goodwill refund has nothing left to wait for.
      const { source } = await tx.refundCase.findUniqueOrThrow({ where: { id: refund.caseId }, select: { source: true } });
      if (source === "STAFF_REQUEST" || (await hasOwedObligations(tx, refund.caseId))) await closeCaseIfDone(tx, refund.caseId);
    } else {
      const budget = await receiptBudget(tx, refund.receiptId);
      if (refund.amountRwf > budget.remainingRwf) {
        throw new DomainError("REFUND_LIMIT", `Only ${budget.remaining} RWF remains refundable from this payment.`);
      }
      // Ruling R20: a goodwill refund is discretionary, a return or a cancelled slice is owed. A
      // goodwill refund is approved only if the receipt can still pay what those mandatory
      // obligations are owed (less their platform shortfalls). Nothing is recorded here.
      const goodwillRwf = (
        await tx.refundAllocation.findMany({ where: { refundId, releasedAt: null, obligation: { source: "GOODWILL" } }, select: { intendedAmountRwf: true } })
      ).reduce((n, a) => n + a.intendedAmountRwf, 0n);
      if (goodwillRwf > 0n && budget.remainingRwf - goodwillRwf < (await mandatoryOutstandingRwf(tx, refund.receiptId))) {
        throw new DomainError("REFUND_LIMIT", "Approve the refunds owed for returned or cancelled items first.");
      }
      const providerRefundId = randomUUID();
      await tx.refund.update({
        where: { id: refundId },
        data: { state: "QUEUED", approvedByStaffId: staff.staffId, approvedAt: at, providerRefundId, version: { increment: 1 } },
      });
      await enqueueJob(tx, { type: "REFUND_SUBMIT", uniqueIntentKey: `refund-submit:${providerRefundId}`, entityId: refundId, dueAt: at });
    }
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId },
      entityType: "refund",
      entityId: refundId,
      action: input.decision === "APPROVE" ? "REFUND_APPROVED" : "REFUND_REJECTED",
      after: { amountRwf: toRwf(refund.amountRwf) },
      reason: input.reason.trim(),
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "refund", resourceId: refundId, responseStatus: 200 });
  }).catch((error) => {
    // The DB budget trigger is the last line of defence against an over-approval race.
    if (error instanceof Error && /refund budget exceeded/.test(error.message)) {
      throw new DomainError("REFUND_LIMIT", "This approval would exceed the amount collected.");
    }
    throw error;
  });
  return refundView(refundId);
}

export function refundReconcileOutcome(state: string, detail: { notFound?: boolean; mismatch?: boolean; needsReview?: boolean } = {}): string {
  if (detail.mismatch) return "The provider confirmed this refund for a different amount. Finance must review it with the provider.";
  if (detail.needsReview) return "The provider's records for this refund differ from ours. Finance must check the payment with the provider before refunding again.";
  if (detail.notFound && (state === "SUBMITTED" || state === "PENDING")) {
    return "The provider has no record of this refund yet. Submission is retried with the same refund reference; no second refund is created.";
  }
  switch (state) {
    case "SUCCEEDED":
      return "The provider confirmed this refund.";
    case "FAILED":
      return "The provider confirmed this refund failed. The amount is available to refund again.";
    case "REQUESTED":
      return "This refund is waiting for approval; nothing has been sent to the provider.";
    case "REJECTED":
      return "This refund was rejected; nothing was sent to the provider.";
    case "QUEUED":
    case "APPROVED":
      return "This refund is queued for submission (one refund per payment at a time).";
    default:
      return "The provider still reports this refund as pending. Checks continue automatically.";
  }
}

/**
 * Staff "check now" (contract reconcileRefund): re-arms the status lookup for the SAME
 * provider refund id and returns a pollable operation. It never submits a new refund,
 * however often it is clicked (T12).
 */
export async function reconcileRefund(staff: StaffIdentity, refundId: string, reason: string, idempotencyKey: string, requestId: string | null): Promise<OperationView> {
  if (!can(staff.role, "payments.reconcile")) throw new DomainError("FORBIDDEN", "Your role does not allow reconciliation.");
  if (!reason.trim()) throw new DomainError("VALIDATION_ERROR", "Give a reason.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  const operationId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, { scope: `staff:${staff.staffId}:refund-reconcile:${refundId}`, key: idempotencyKey, requestHash: requestHash("reconcileRefund", { reason }) });
    if (claim.kind === "REPLAY") return claim.resourceId;
    const found = await tx.refund.findUnique({ where: { id: refundId }, select: { receiptId: true } });
    if (!found) throw notFound();
    // The global lock order (checkout -> order -> receipt -> refund), so two concurrent "check
    // now" clicks share one pending operation, and the operation insert (which references the
    // order) never waits on an order lock while holding the receipt.
    await lockRefundAggregate(tx, refundId);
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { refundCase: true } });
    const op = await openOperation(tx, { orderId: refund.refundCase.orderId, type: "REFUND_RECONCILE", subjectId: refund.id, reason: reason.trim(), requestedByStaffId: staff.staffId });
    const pid = refund.providerRefundId;
    if (pid && (refund.state === "QUEUED" || refund.state === "SUBMITTED")) {
      // Re-arm the submission for the SAME refund id (it looks the refund up before any resend).
      await enqueueJob(tx, { type: "REFUND_SUBMIT", uniqueIntentKey: REFUND_SUBMIT_KEY(pid), entityId: refund.id });
      await rescheduleJob(tx, REFUND_SUBMIT_KEY(pid), now());
    }
    if (pid && (refund.state === "SUBMITTED" || refund.state === "PENDING")) {
      await enqueueJob(tx, { type: "REFUND_CHECK", uniqueIntentKey: REFUND_CHECK_KEY(pid), entityId: refund.id });
      await rescheduleJob(tx, REFUND_CHECK_KEY(pid), now());
    } else {
      // Nothing is with the provider right now: answer from the refund's own state.
      const flags = { mismatch: refund.verificationFlag === "MISMATCH", needsReview: refund.verificationFlag === "NEEDS_REVIEW" };
      await resolveOperations(tx, { id: op.id }, flags.mismatch || flags.needsReview ? "FAILED" : "SUCCEEDED", refundReconcileOutcome(refund.state, flags));
    }
    await audit(tx, { actor: { type: "STAFF", id: staff.staffId }, entityType: "refund", entityId: refund.id, action: "REFUND_RECONCILE_REQUESTED", reason: reason.trim(), requestId });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "operation", resourceId: op.id, responseStatus: 202 });
    return op.id;
  });
  return operationView(await db().operation.findUniqueOrThrow({ where: { id: operationId } }));
}

/** The case a receipt's money needs when it is owed back in full, or null when it is the order's own payment. */
export function owedCaseSource(orderState: string, disposition: string): "CANCELLATION" | "OVERPAYMENT" | "PAYMENT_REVIEW" | null {
  if (disposition === "OVERPAYMENT") return "OVERPAYMENT";
  if (disposition === "REVIEW") return "PAYMENT_REVIEW";
  if (disposition === "AFTER_CANCELLATION" || orderState === "CANCELLED") return "CANCELLATION";
  return null;
}

export const REFUND_CASE_REOPENED = "REFUND_CASE_REOPENED";

/**
 * A mandatory debt is never left in a closed case. A case that owes specific amounts (a return, a
 * cancelled slice, the rest of a cancelled order) closes once its succeeded refunds cover them.
 * When Finance later records one of those refunds as having paid back less (a mismatch resolved
 * for a lower amount), part of the debt is uncovered again while no case is open to refund it
 * from. The closed case that holds the uncovered obligation is then opened again: the refund's own
 * case first (`preferred`), else the one closed most recently. Nothing happens while a case is
 * open on the receipt, or while nothing mandatory is outstanding. The caller holds the receipt
 * locked, which every writer of the receipt's cases takes first (DR-011).
 */
async function reopenCaseOwingMoney(tx: Tx, input: { orderId: string; receiptId: string; preferred: string[] }, reason: string): Promise<void> {
  if ((await tx.refundCase.count({ where: { receiptId: input.receiptId, state: "OPEN" } })) > 0) return;
  const outstandingRwf = await mandatoryOutstandingRwf(tx, input.receiptId);
  if (outstandingRwf <= 0n) return;
  const uncovered = await uncoveredOwedByCase(tx, input.receiptId);
  const closed = (
    await tx.refundCase.findMany({
      where: { receiptId: input.receiptId, state: "CLOSED", obligations: { some: { source: { in: ["RETURN", "PARTIAL_CANCEL", "FULL_CANCEL"] } } } },
      orderBy: [{ closedAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      select: { id: true },
    })
  ).map((c) => c.id);
  const caseId = input.preferred.find((id) => closed.includes(id) && uncovered.has(id)) ?? closed.find((id) => uncovered.has(id)) ?? closed[0];
  if (!caseId) return;
  await tx.refundCase.update({ where: { id: caseId }, data: { state: "OPEN", closedAt: null } });
  await audit(tx, {
    actor: { type: "SYSTEM", id: null },
    entityType: "refund_case",
    entityId: caseId,
    action: REFUND_CASE_REOPENED,
    before: { state: "CLOSED" },
    after: { state: "OPEN", orderId: input.orderId, receiptId: input.receiptId, outstandingRwf: toRwf(outstandingRwf) },
    reason,
  });
}

/**
 * Recheck the whole receipt, including cases opened since the original refund closed: close what
 * is done, reopen the closed case that still owes a mandatory amount (reopenCaseOwingMoney), and
 * open a case when the receipt's money is owed back in full and none is open.
 */
export async function reconcileRefundCases(
  tx: Tx,
  { orderId, receiptId, caseId }: { orderId: string; receiptId: string; caseId: string },
  reason: string,
  targetCaseId = caseId,
) {
  const where = { receiptId, state: "OPEN" as const };
  const open = await tx.refundCase.findMany({ where, select: { id: true } });
  for (const id of new Set([caseId, targetCaseId, ...open.map((c) => c.id)])) await closeCaseIfDone(tx, id);
  await reopenCaseOwingMoney(tx, { orderId, receiptId, preferred: [targetCaseId, caseId] }, reason);
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { state: true } });
  const receipt = await tx.paymentReceipt.findUniqueOrThrow({ where: { id: receiptId }, select: { disposition: true } });
  const owed = owedCaseSource(order.state, receipt.disposition);
  if (owed && (await tx.refundCase.count({ where })) === 0) {
    await openRefundCase(tx, { orderId, receiptId, source: owed, reason });
  }
}

/**
 * Finance closes a refund's NEEDS_REVIEW flag after checking the payment in the provider's
 * dashboard (contract resolveRefundReview, CC-18, DR-043). Audited, idempotent and versioned.
 * - AS_RECORDED: the provider agrees with the refund's record. For a failed refund: no refund
 *   of this payment was made by any other route, so its amount becomes refundable again. For
 *   one still with the provider or succeeded (flagged because pawaPay was processing a refund
 *   this app did not send): that other refund is a separate one, not a duplicate.
 * - PAID_BY_PROVIDER: a refund recorded as failed was in fact paid out (a later signed
 *   "completed", or the money went back through a refund made outside the app). It is recorded
 *   as succeeded for the amount actually paid back, with the provider reference finance saw.
 */
export async function resolveRefundReview(
  staff: StaffIdentity,
  refundId: string,
  input: { expectedVersion: number; outcome: "AS_RECORDED" | "PAID_BY_PROVIDER"; providerReference?: string | null; paidAmountRwf?: number | null; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<RefundView> {
  if (!can(staff.role, "refunds.approve")) throw new DomainError("FORBIDDEN", "Only finance or an administrator can resolve a refund review.");
  const reason = input.reason.trim();
  if (!reason) throw new DomainError("VALIDATION_ERROR", "Say what the provider's dashboard shows.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  const providerReference = input.providerReference?.trim() || null;
  if (input.outcome === "PAID_BY_PROVIDER" && !providerReference) {
    throw new DomainError("VALIDATION_ERROR", "Give the provider's reference for the refund that paid the customer.", { fieldErrors: [{ field: "providerReference", message: "Required." }] });
  }
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, { scope: `staff:${staff.staffId}:refund-review:${refundId}`, key: idempotencyKey, requestHash: requestHash("resolveRefundReview", input) });
    if (claim.kind === "REPLAY") return;
    if (!(await tx.refund.findUnique({ where: { id: refundId }, select: { id: true } }))) throw notFound();
    const ref = await lockRefundAggregate(tx, refundId);
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    if (refund.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", "This refund changed. Reload before resolving.");
    if (refund.verificationFlag !== "NEEDS_REVIEW") throw new DomainError("ACTION_NOT_ALLOWED", "This refund is not waiting for a finance review.");
    const amount = toRwf(refund.amountRwf);
    const paid = input.paidAmountRwf ?? amount;
    if (input.outcome === "PAID_BY_PROVIDER") {
      if (refund.state !== "FAILED") throw new DomainError("ACTION_NOT_ALLOWED", "Only a refund recorded as failed can be recorded as paid; the provider's status settles the others.");
      if (!Number.isSafeInteger(paid) || paid < 1 || paid > amount) {
        throw new DomainError("VALIDATION_ERROR", `The amount paid back must be between 1 and ${amount} RWF.`, { fieldErrors: [{ field: "paidAmountRwf", message: "Out of range." }] });
      }
      // Recorded for what the customer actually got back; the approved amount stays in the audit.
      await tx.refund.update({
        where: { id: refundId },
        data: { state: "SUCCEEDED", amountRwf: BigInt(paid), verifiedAt: now(), verificationFlag: null, failureCode: null, resolutionReference: providerReference, version: { increment: 1 } },
      });
      await settleAllocations(tx, refundId, "SUCCEEDED", BigInt(paid));
      await applyRefundMoneyLeft(tx, refundId, ref.receiptId, ref.orderId, true);
    } else {
      await tx.refund.update({ where: { id: refundId }, data: { verificationFlag: null, version: { increment: 1 } } });
      // A failed refund the provider agrees failed pays nothing: its allocations are released.
      if (refund.state === "FAILED") await settleAllocations(tx, refundId, "RELEASED");
    }
    // The refund is final now: a full-cancel residual deferred on it is computed.
    await resumeDeferredResidual(tx, ref.receiptId);
    await reconcileRefundCases(tx, ref, "Money still owed after a refund review");
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId },
      entityType: "refund",
      entityId: refundId,
      action: "REFUND_REVIEW_RESOLVED",
      before: { state: refund.state, verificationFlag: refund.verificationFlag, amountRwf: amount, failureCode: refund.failureCode },
      after: { outcome: input.outcome, state: input.outcome === "PAID_BY_PROVIDER" ? "SUCCEEDED" : refund.state, providerReference, ...(input.outcome === "PAID_BY_PROVIDER" ? { amountRwf: paid } : {}) },
      reason,
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "refund", resourceId: refundId, responseStatus: 200 });
  }).catch((error) => {
    // The DB budget trigger: another refund already used this amount.
    if (error instanceof Error && /refund budget exceeded/.test(error.message)) {
      throw new DomainError("REFUND_LIMIT", "Recording this refund as paid would exceed the amount collected: another refund already used this amount. Check both with the provider.");
    }
    throw error;
  });
  return refundView(refundId);
}

// ---------------------------------------------------------------- worker handlers

export async function handleRefundSubmit(job: ClaimedJob): Promise<JobOutcome> {
  const refund = await db().refund.findUnique({ where: { id: job.entityId }, include: { receipt: { include: { attempt: true } } } });
  if (!refund || !refund.providerRefundId) return { kind: "NEEDS_REVIEW", errorCode: "REFUND_MISSING" };
  if (refund.state !== "QUEUED" && refund.state !== "SUBMITTED") return { kind: "DONE" };
  const adapter = paymentAdapter();

  if (refund.state === "SUBMITTED") {
    // A previous claim may have reached the provider: look it up before any resend (T12).
    const status = await adapter.getRefund(refund.providerRefundId);
    if (status.kind === "UNKNOWN") return { kind: "RETRY", afterSeconds: backoffSeconds(job.attempts), errorCode: "LOOKUP_UNKNOWN" };
    if (status.kind !== "NOT_FOUND") {
      await markRefundPending(refund.id);
      return { kind: "DONE" };
    }
  } else {
    // Serialize per deposit: wait while another refund for this receipt is with the provider.
    const moved = await transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM commerce.payment_receipts WHERE id = ${refund.receiptId}::uuid FOR UPDATE`;
      const busy = await tx.refund.count({ where: { receiptId: refund.receiptId, state: { in: [...IN_FLIGHT] }, id: { not: refund.id } } });
      if (busy > 0) return false;
      const updated = await tx.refund.updateMany({ where: { id: refund.id, state: "QUEUED" }, data: { state: "SUBMITTED", submittedAt: now(), version: { increment: 1 } } });
      return updated.count === 1;
    });
    // Another refund for this deposit is with the provider. The job never retires on this
    // wait (worker NEVER_EXHAUST), and finishing that refund re-arms this one at once.
    if (!moved) return { kind: "RETRY", afterSeconds: backoffSeconds(job.attempts, 30, 300), errorCode: "REFUND_SERIALIZED_WAIT" };
  }

  const result = await adapter.initiateRefund({ refundId: refund.providerRefundId, depositId: refund.receipt.attempt.providerDepositId, amountRwf: toRwf(refund.amountRwf) });
  switch (result.kind) {
    case "ACCEPTED":
    case "DUPLICATE":
      await markRefundPending(refund.id);
      return { kind: "DONE" };
    case "REJECTED":
      // A definite refusal: nothing was created for this id, so the refund fails. When the
      // provider's record of the payment disagrees with the request (less left, already
      // refunded, ...) it is flagged and keeps its amount until finance has checked: this app
      // sends a refund only within what it collected and alone for its deposit (DR-043).
      // Applied only if no concurrent run has moved the refund on meanwhile.
      await finishRefund(refund.id, { kind: "FAILED", failureCode: result.failureCode, review: result.conflict === true, onlyIfSubmitted: true });
      return { kind: "DONE" };
    case "UNKNOWN":
      // Stays SUBMITTED (budget reserved); the retry looks the same refund id up first.
      // "Already in progress" while this app has nothing else in flight for the deposit means a
      // refund made outside the app: retried, and flagged so finance checks it is not the same one.
      if (result.refusedForNow === "BUSY") await flagRefundForReview(refund.id, "REFUND_PROVIDER_BUSY_OUTSIDE_APP");
      return { kind: "RETRY", afterSeconds: backoffSeconds(job.attempts, 5, 300), errorCode: result.refusedForNow ? `REFUND_PROVIDER_${result.refusedForNow}` : "REFUND_SUBMIT_UNKNOWN" };
  }
}

/** Locks a refund's receipt, then the refund: the order every refund writer takes (the budget trigger locks the receipt too). */
async function lockReceiptThenRefund(tx: Tx, refundId: string) {
  const { receiptId } = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, select: { receiptId: true } });
  await tx.$queryRaw`SELECT id FROM commerce.payment_receipts WHERE id = ${receiptId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM commerce.refunds WHERE id = ${refundId}::uuid FOR UPDATE`;
}

/**
 * Flags a submitted refund for finance review without changing its state, once per cause: a
 * review finance has closed is not reopened by the next retry meeting the same busy deposit.
 */
async function flagRefundForReview(refundId: string, action: string) {
  await transaction(async (tx) => {
    await lockReceiptThenRefund(tx, refundId);
    if ((await tx.auditEvent.count({ where: { entityType: "refund", entityId: refundId, action } })) > 0) return;
    const flagged = await tx.refund.updateMany({ where: { id: refundId, state: "SUBMITTED", verificationFlag: null }, data: { verificationFlag: "NEEDS_REVIEW", version: { increment: 1 } } });
    if (flagged.count === 1) await audit(tx, { actor: { type: "PROVIDER", id: null }, entityType: "refund", entityId: refundId, action, after: { verificationFlag: "NEEDS_REVIEW" } });
  });
}

async function markRefundPending(refundId: string) {
  await transaction(async (tx) => {
    await lockReceiptThenRefund(tx, refundId);
    const r = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    if (r.state === "SUBMITTED" || r.state === "QUEUED") {
      await tx.refund.update({ where: { id: refundId }, data: { state: "PENDING", version: { increment: 1 } } });
    }
    await enqueueJob(tx, { type: "REFUND_CHECK", uniqueIntentKey: REFUND_CHECK_KEY(r.providerRefundId!), entityId: refundId, dueAt: addSeconds(now(), 5) });
  });
}

export async function handleRefundCheck(job: ClaimedJob): Promise<JobOutcome> {
  const outcome = await checkRefund(job);
  // A staff "check now" request is answered once the provider has answered (including
  // "no such refund"); only a failed lookup leaves it pending.
  if (!(outcome.kind === "RETRY" && outcome.errorCode === "REFUND_UNKNOWN")) {
    const refund = await db().refund.findUnique({ where: { id: job.entityId } });
    if (refund) {
      const mismatch = refund.verificationFlag === "MISMATCH";
      const needsReview = refund.verificationFlag === "NEEDS_REVIEW";
      const notFound = outcome.kind === "RETRY" && outcome.errorCode === "REFUND_NOT_FOUND";
      await resolveOperations(db(), { type: "REFUND_RECONCILE", subjectId: refund.id }, mismatch || needsReview ? "FAILED" : "SUCCEEDED", refundReconcileOutcome(refund.state, { mismatch, needsReview, notFound }));
    }
  }
  return outcome;
}

async function checkRefund(job: ClaimedJob): Promise<JobOutcome> {
  const refund = await db().refund.findUnique({ where: { id: job.entityId } });
  if (!refund || !refund.providerRefundId) return { kind: "NEEDS_REVIEW", errorCode: "REFUND_MISSING" };
  if (refund.state === "SUCCEEDED" || refund.state === "FAILED" || refund.state === "REJECTED") return { kind: "DONE" };
  const status = await paymentAdapter().getRefund(refund.providerRefundId);
  const delay = backoffSeconds(job.attempts, 5, 600);
  if (status.kind === "SUCCEEDED") {
    if (status.amountRwf === null || status.amountRwf !== toRwf(refund.amountRwf) || status.currency !== "RWF") {
      // The provider completed the refund, but not visibly for the amount and currency we
      // sent (a different, fractional or unreadable amount). Record it as done (so the deposit
      // is no longer blocked), keep the provider's amount as evidence when there is one and
      // flag it for finance; the customer is not told a confirmed amount (RF-11, DR-042).
      // An amount in another currency is never read as RWF: no amount is kept, nothing is verified.
      await finishRefund(refund.id, { kind: "SUCCEEDED", mismatch: { providerAmountRwf: status.currency === "RWF" ? status.amountRwf : null } });
      return { kind: "DONE" };
    }
    await finishRefund(refund.id, { kind: "SUCCEEDED" });
    return { kind: "DONE" };
  }
  if (status.kind === "FAILED") {
    await finishRefund(refund.id, { kind: "FAILED", failureCode: status.failureCode });
    return { kind: "DONE" };
  }
  return { kind: "RETRY", afterSeconds: delay, errorCode: status.kind === "PENDING" ? "REFUND_PENDING" : `REFUND_${status.kind}` };
}

/** DR-011: checkout, order and slices, then receipt, case, obligations and refund. */
export async function lockRefundAggregate(tx: Tx, refundId: string) {
  const ref = await tx.refund.findUnique({ where: { id: refundId }, select: { receiptId: true, caseId: true, refundCase: { select: { orderId: true } } } });
  if (!ref) throw notFound();
  await lockOrderAggregate(tx, ref.refundCase.orderId);
  await tx.$queryRaw`SELECT id FROM commerce.payment_receipts WHERE id = ${ref.receiptId}::uuid FOR UPDATE`;
  // DR-011: refund_cases between the receipt and the refunds (obligation writers lock the case too).
  await lockRefundCase(tx, ref.caseId);
  await tx.$queryRaw`SELECT id FROM commerce.refund_obligations WHERE case_id = ${ref.caseId}::uuid ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM commerce.refunds WHERE id = ${refundId}::uuid FOR UPDATE`;
  return { orderId: ref.refundCase.orderId, caseId: ref.caseId, receiptId: ref.receiptId };
}

/** Money left for this refund: the order's payment state follows, and the customer is told (unless the amount is in doubt). */
export async function applyRefundMoneyLeft(tx: Tx, refundId: string, receiptId: string, orderId: string, announce: boolean) {
  // The order's payment state follows only the money collected for the order; an
  // overpayment refund leaves it unchanged.
  const receipt = await tx.paymentReceipt.findUniqueOrThrow({ where: { id: receiptId } });
  if ((ORDER_MONEY_DISPOSITIONS as readonly string[]).includes(receipt.disposition)) {
    const receipts = await tx.paymentReceipt.findMany({ where: { orderId, disposition: { in: [...ORDER_MONEY_DISPOSITIONS] } } });
    const collected = receipts.reduce((n, r) => n + r.verifiedAmountRwf, 0n);
    const refunded = (await tx.refund.findMany({ where: { receiptId: { in: receipts.map((r) => r.id) }, state: "SUCCEEDED" } })).reduce((n, r) => n + r.amountRwf, 0n);
    const current = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { paymentState: true } });
    const next = refunded >= collected ? "REFUNDED" : current.paymentState === "EXCEPTION" ? "EXCEPTION" : "PARTIALLY_REFUNDED";
    await tx.order.update({ where: { id: orderId }, data: { paymentState: next, version: { increment: 1 } } });
  }
  if (announce) await createNotificationIntent(tx, { orderId, event: "REFUND_CONFIRMED", intentKey: refundId });
}

/**
 * Verifies a refund's allocations with what the provider confirmed: its own amount when it
 * differs from the request (MISMATCH), else the refund's. An unreadable provider amount verifies
 * nothing: the allocations stay unverified, so what they pay for stays owed until finance checks.
 */
async function verifyAllocations(tx: Tx, refund: { id: string; amountRwf: bigint }, outcome: { mismatch?: { providerAmountRwf: number | null } }) {
  if (outcome.mismatch && outcome.mismatch.providerAmountRwf === null) return;
  const verified = outcome.mismatch ? BigInt(outcome.mismatch.providerAmountRwf!) : refund.amountRwf;
  await settleAllocations(tx, refund.id, "SUCCEEDED", verified);
}

/**
 * Terminal refund outcome. Budget is released only on a verified FAILED that is not flagged;
 * SUCCEEDED updates the order's payment state. `onlyIfSubmitted`: an initiation refusal applies
 * only while the refund is still SUBMITTED, never over a concurrent run that moved it on.
 */
async function finishRefund(
  refundId: string,
  outcome: { kind: "SUCCEEDED"; mismatch?: { providerAmountRwf: number | null } } | { kind: "FAILED"; failureCode: string; review?: boolean; onlyIfSubmitted?: boolean },
) {
  await transaction(async (tx) => {
    const ref = await lockRefundAggregate(tx, refundId);
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
    if (refund.state === "SUCCEEDED") return;
    if (refund.state === "FAILED") {
      // The provider now says COMPLETED for a refund already recorded as failed (another run
      // won the race): money may have left, so flag it rather than drop the answer.
      if (outcome.kind === "SUCCEEDED") {
        if (refund.verificationFlag !== "NEEDS_REVIEW") {
          await tx.refund.update({ where: { id: refundId }, data: { verificationFlag: "NEEDS_REVIEW", version: { increment: 1 } } });
          await audit(tx, { actor: { type: "PROVIDER", id: null }, entityType: "refund", entityId: refundId, action: "REFUND_COMPLETED_AFTER_FAILURE", after: { verificationFlag: "NEEDS_REVIEW" } });
        }
        // The provider's success is kept as evidence on the allocations (DR-043); the refund
        // stays failed and under review until finance resolves it.
        await verifyAllocations(tx, refund, outcome);
      }
      return;
    }
    if (outcome.kind === "FAILED" && outcome.onlyIfSubmitted && refund.state !== "SUBMITTED") return;
    // A verified callback already claimed this refund COMPLETED: the provider contradicts
    // itself and money may have left. Read under the receipt lock, which the callback path
    // takes too, so whichever commits second sees the other (DR-043).
    const review =
      outcome.kind === "FAILED" &&
      (outcome.review === true ||
        (await tx.providerEvent.count({
          where: { kind: "REFUND", reference: refund.providerRefundId!, claimedStatus: "COMPLETED", signatureStatus: { in: ["VERIFIED", "SIMULATED"] } },
        })) > 0);
    const at = now();
    const mismatch = outcome.kind === "SUCCEEDED" && outcome.mismatch !== undefined;
    const providerAmountRwf = outcome.kind === "SUCCEEDED" ? (outcome.mismatch?.providerAmountRwf ?? null) : null;
    await tx.refund.update({
      where: { id: refundId },
      data:
        outcome.kind === "SUCCEEDED"
          ? {
              state: "SUCCEEDED",
              verifiedAt: at,
              version: { increment: 1 },
              ...(mismatch ? { verificationFlag: "MISMATCH" as const, providerAmountRwf: providerAmountRwf === null ? null : BigInt(providerAmountRwf) } : {}),
            }
          : { state: "FAILED", failureCode: outcome.failureCode, verifiedAt: at, version: { increment: 1 }, ...(review ? { verificationFlag: "NEEDS_REVIEW" as const } : {}) },
    });
    // Released only when the refund ends unflagged: a review flag set earlier (for instance while it
    // was with a busy provider) keeps its amount and its allocations reserved (DR-043).
    if (outcome.kind === "SUCCEEDED") await verifyAllocations(tx, refund, outcome);
    else if (!(review || refund.verificationFlag === "NEEDS_REVIEW")) await settleAllocations(tx, refundId, "RELEASED");
    // A refund confirmed for a different amount is not announced with an amount.
    if (outcome.kind === "SUCCEEDED") {
      await applyRefundMoneyLeft(tx, refundId, ref.receiptId, ref.orderId, !mismatch);
    }
    // A refund that ended succeeded or released may be the last goodwill a deferred full-cancel
    // residual waits for (one that failed under review is not final and resumes nothing).
    await resumeDeferredResidual(tx, ref.receiptId);
    await closeCaseIfDone(tx, ref.caseId);
    // The deposit is free again: submit the next approved refund for it right away.
    const next = await tx.refund.findFirst({ where: { receiptId: ref.receiptId, state: "QUEUED", id: { not: refundId } }, orderBy: { approvedAt: "asc" } });
    if (next?.providerRefundId) {
      await enqueueJob(tx, { type: "REFUND_SUBMIT", uniqueIntentKey: REFUND_SUBMIT_KEY(next.providerRefundId), entityId: next.id, dueAt: at });
      await rescheduleJob(tx, REFUND_SUBMIT_KEY(next.providerRefundId), at);
    }
    await audit(tx, {
      actor: { type: "PROVIDER", id: null },
      entityType: "refund",
      entityId: refundId,
      action: outcome.kind === "FAILED" ? (outcome.review ? "REFUND_REFUSED_BY_PROVIDER" : review ? "REFUND_FAILED_CONTRADICTED" : "REFUND_FAILED") : mismatch ? "REFUND_SUCCEEDED_AMOUNT_MISMATCH" : "REFUND_SUCCEEDED",
      after:
        outcome.kind === "FAILED"
          ? { failureCode: outcome.failureCode, ...(review ? { verificationFlag: "NEEDS_REVIEW" } : {}) }
          : { amountRwf: toRwf(refund.amountRwf), ...(mismatch ? { providerAmountRwf } : {}) },
    });
  });
}

export async function listRefunds(input: { limit?: number; cursor?: string | null }) {
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 50);
  const rows = await db().refund.findMany({ orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: limit + 1, ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}), select: { id: true } });
  const items = [];
  for (const r of rows.slice(0, limit)) items.push(await refundView(r.id));
  return { items, nextCursor: rows.length > limit ? rows[limit - 1]!.id : null };
}

export async function listReceipts(input: { limit?: number; cursor?: string | null }) {
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 50);
  const rows = await db().paymentReceipt.findMany({ orderBy: [{ verifiedAt: "desc" }, { id: "asc" }], take: limit + 1, ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}), select: { id: true } });
  const items = [];
  for (const r of rows.slice(0, limit)) items.push(await receiptView(r.id));
  return { items, nextCursor: rows.length > limit ? rows[limit - 1]!.id : null };
}

export const RESERVING_STATES = RESERVING;
