import "server-only";
import { Prisma, StaffRole, type PayoutState, type Seller, type VendorPayout } from "@/generated/prisma/client";
import { SYSTEM_ACTOR, audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { postLedgerEntry, sellerBalances } from "@/modules/ledger/ledger";
import { enqueueJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import { heldForReturnRequests, heldPart, payoutRecord } from "@/modules/returns/holds";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound, type ErrorCode } from "@/modules/shared/errors";
import { formatRwf, toRwf } from "@/modules/shared/money";
import { lockPayout, lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { settingRwf } from "@/modules/shared/money-split";
import { assertSafeStaffReason } from "@/modules/shared/sensitive-text";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { decryptField, encryptField } from "@/server/crypto";
import { transaction, type Tx } from "@/server/db";
import { adapterOutcome } from "./adapter";

// Finance payouts to third-party sellers (Phase 2 M3a, spec §3.3 and §4.3.E). A seller is never
// paid twice and never paid early:
//
//  - reservePayout locks the seller row, checks the matured balance and writes the DRAFT payout
//    and its PAYOUT_DEBIT in one transaction, so two concurrent reservations queue on the seller
//    lock and the second one finds the first (PAYOUT_OUTSTANDING);
//  - approvePayout is dual control: the creator cannot approve their own payout while two or
//    more active staff can execute payouts;
//  - resolvePayout records what happened. FAILED and CANCELLED post one PAYOUT_REVERSAL
//    (dedupe key payout-reversal:{id}); a payout in a final state never changes again, so a
//    replay returns the same result and writes nothing.
//
// Lock order (DR-011): sellers, then vendor_payouts. Every command starts with the 5 s lock and
// 15 s statement timeouts. There is no route in M3a; the Staff -> Finance queue is M3b.

const HOUR_MS = 3_600_000;
export const DESTINATION_COOLDOWN_MS = 24 * HOUR_MS;

/** A payout in one of these states is still in progress: a seller has at most one. */
export const OUTSTANDING: readonly PayoutState[] = ["DRAFT", "PROCESSING", "NEEDS_REVIEW"];

/**
 * The seller's outstanding payout, if any, read through the partial unique index
 * vendor_payouts_one_outstanding_per_seller. The states are written into the SQL as literals: a
 * Prisma `state: { in: [...] }` sends them as CAST($n::text AS "PayoutState"), which the planner
 * cannot fold, so it can never prove the index's WHERE clause and reads every payout of the
 * seller instead (found by the Task 11 index-plan test).
 */
async function findOutstandingPayout(tx: Tx, sellerId: string): Promise<{ id: string } | null> {
  const states = Prisma.raw(OUTSTANDING.map((state) => `'${state}'`).join(", "));
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM commerce.vendor_payouts WHERE seller_id = ${sellerId}::uuid AND state IN (${states}) LIMIT 1`;
  return rows[0] ?? null;
}

export type PayoutRefusalCode =
  | "PAYOUT_OUTSTANDING"
  | "PAYOUT_ON_HOLD"
  | "PAYOUT_DESTINATION_MISSING"
  | "PAYOUT_COOLDOWN"
  | "PAYOUT_DESTINATION_UNVERIFIED"
  | "PAYOUT_BELOW_MINIMUM"
  | "PAYOUT_OVER_BALANCE"
  | "PAYOUT_NOT_DRAFT"
  | "PAYOUT_SAME_APPROVER"
  | "PAYOUT_SOLO_ADMIN_ONLY"
  | "PAYOUT_SOLO_NOTE_REQUIRED"
  | "PAYOUT_TRANSITION_NOT_ALLOWED"
  | "PAYOUT_REFERENCE_REQUIRED";

/**
 * A refusal with its own payout code. The contract's `Error.code` vocabulary has no payout codes
 * yet (CC-53 / M3b routes decide how they are shown), so the base `code` is the nearest existing
 * one and `payoutCode` says which rule refused.
 */
export class PayoutRefusal extends DomainError {
  readonly payoutCode: PayoutRefusalCode;
  constructor(payoutCode: PayoutRefusalCode, message: string, baseCode: ErrorCode = "ACTION_NOT_ALLOWED") {
    super(baseCode, message);
    this.name = "PayoutRefusal";
    this.payoutCode = payoutCode;
  }
}

/** A payout as staff see it: never the decrypted destination. */
export type PayoutView = {
  id: string;
  sellerId: string;
  state: PayoutState;
  adapter: VendorPayout["adapter"];
  amountRwf: bigint;
  destinationVersion: number;
  destinationMasked: string;
  createdByStaffId: string;
  approvedByStaffId: string | null;
  soloApprovalNote: string | null;
  approvedAt: Date | null;
  providerReference: string | null;
  failureNote: string | null;
  resolvedAt: Date | null;
  version: number;
  createdAt: Date;
};

function viewOf(payout: VendorPayout): PayoutView {
  return {
    id: payout.id,
    sellerId: payout.sellerId,
    state: payout.state,
    adapter: payout.adapter,
    amountRwf: payout.amountRwf,
    destinationVersion: payout.destinationVersion,
    destinationMasked: payout.destinationMasked,
    createdByStaffId: payout.createdByStaffId,
    approvedByStaffId: payout.approvedByStaffId,
    soloApprovalNote: payout.soloApprovalNote,
    approvedAt: payout.approvedAt,
    providerReference: payout.providerReference,
    failureNote: payout.failureNote,
    resolvedAt: payout.resolvedAt,
    version: payout.version,
    createdAt: payout.createdAt,
  };
}

const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

function requireCapability(staff: StaffIdentity) {
  if (!can(staff.role, "payouts.execute")) throw new DomainError("FORBIDDEN", "Only Finance or an administrator can handle payouts.");
}

/** A note staff type: trimmed, required, and free of phone numbers and similar identifiers. */
function requireNote(raw: string | undefined, field: string, message: string): string {
  const note = (raw ?? "").trim();
  if (!note) throw new DomainError("VALIDATION_ERROR", message, { fieldErrors: [{ field, message }] });
  assertSafeStaffReason(note);
  return note;
}

// ---- reservePayout -------------------------------------------------------------------------

/**
 * Reserves a payout for a third-party seller: locks the seller, runs the checks in the order
 * below, then writes the DRAFT payout (MANUAL_FINANCE, with the destination as it is now) and
 * the PAYOUT_DEBIT (minus the amount, available at once) in one transaction. The amount
 * defaults to the whole matured balance, less the earnings held back for open return requests (DR-203).
 *
 * Refusals, in order: PAYOUT_OUTSTANDING, PAYOUT_ON_HOLD, PAYOUT_DESTINATION_MISSING,
 * PAYOUT_COOLDOWN (destination changed less than 24 h ago), PAYOUT_DESTINATION_UNVERIFIED
 * (not verified by Finance since the last change), PAYOUT_BELOW_MINIMUM, PAYOUT_OVER_BALANCE.
 */
export async function reservePayout(
  staff: StaffIdentity,
  input: { sellerId: string; amountRwf?: number },
  idempotencyKey: string,
  requestId: string | null,
): Promise<PayoutView> {
  requireCapability(staff);
  if (!isUuid(input.sellerId)) throw notFound();
  if (input.amountRwf !== undefined && (!Number.isSafeInteger(input.amountRwf) || input.amountRwf < 1)) {
    throw new DomainError("VALIDATION_ERROR", "Enter a payout amount of at least RWF 1.", {
      fieldErrors: [{ field: "amountRwf", message: "Enter a whole number of RWF, at least 1." }],
    });
  }
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:payout-reserve:${input.sellerId}`,
      key: idempotencyKey,
      requestHash: requestHash("reservePayout", { sellerId: input.sellerId, amountRwf: input.amountRwf ?? null }),
    });
    if (claim.kind === "REPLAY") return viewOf(await tx.vendorPayout.findUniqueOrThrow({ where: { id: claim.resourceId } }));

    const [seller] = await lockSellers(tx, [input.sellerId]);
    if (!seller || seller.type !== "THIRD_PARTY") throw notFound();

    const outstanding = await findOutstandingPayout(tx, seller.id);
    if (outstanding) throw new PayoutRefusal("PAYOUT_OUTSTANDING", "This shop already has a payout in progress. Finish or cancel it first.");
    if (seller.payoutHoldActive) throw new PayoutRefusal("PAYOUT_ON_HOLD", "Payouts to this shop are on hold.");
    if (!seller.payoutMethod || !seller.payoutDestinationEncrypted || !seller.payoutAccountHolderName || !seller.payoutDestinationMasked) {
      throw new PayoutRefusal("PAYOUT_DESTINATION_MISSING", "This shop has not given a payout destination.");
    }
    const at = now();
    if (seller.payoutAccountUpdatedAt && at.getTime() - seller.payoutAccountUpdatedAt.getTime() < DESTINATION_COOLDOWN_MS) {
      throw new PayoutRefusal("PAYOUT_COOLDOWN", "The payout destination changed less than 24 hours ago. Try again later.");
    }
    if (
      !seller.payoutDestinationVerifiedAt ||
      (seller.payoutAccountUpdatedAt && seller.payoutDestinationVerifiedAt.getTime() < seller.payoutAccountUpdatedAt.getTime())
    ) {
      throw new PayoutRefusal("PAYOUT_DESTINATION_UNVERIFIED", "Finance has not verified the current payout destination.");
    }

    const settings = await currentSettings(tx);
    // A closed shop is paid what it is owed, however little (DR-215): the minimum only spares an open shop small payouts.
    const closed = seller.status === "CLOSED";
    const minimum = closed ? 1n : settingRwf(settings.minPayoutRwf);
    const { maturedRwf } = await sellerBalances(tx, seller.id, at);
    // Read under the seller lock, which every request takes before it starts or ends a hold.
    const held = heldPart(maturedRwf, await heldForReturnRequests(tx, seller.id, at));
    const payable = maturedRwf - held;
    const why = held > 0n ? ` ${formatRwf(toRwf(held))} is held back for open return requests.` : "";
    const amount = input.amountRwf === undefined ? payable : BigInt(input.amountRwf);
    if (closed && payable < minimum) throw new PayoutRefusal("PAYOUT_BELOW_MINIMUM", `This closed shop has no matured balance to pay out.${why}`);
    if (payable < minimum) throw new PayoutRefusal("PAYOUT_BELOW_MINIMUM", `The matured balance is below the minimum payout of ${formatRwf(toRwf(minimum))}.${why}`);
    if (amount > payable) throw new PayoutRefusal("PAYOUT_OVER_BALANCE", `At most ${formatRwf(toRwf(payable))} can be paid out now.${why}`);
    if (amount < minimum) throw new PayoutRefusal("PAYOUT_BELOW_MINIMUM", `The minimum payout is ${formatRwf(toRwf(minimum))}.`);

    const payout = await tx.vendorPayout.create({
      data: {
        sellerId: seller.id,
        state: "DRAFT",
        adapter: "MANUAL_FINANCE",
        amountRwf: amount,
        ...(await payoutRecord(tx, seller.id, at, maturedRwf - amount)),
        destinationVersion: seller.payoutDestinationVersion,
        destinationMasked: seller.payoutDestinationMasked,
        destinationSnapshotEncrypted: encryptField(JSON.stringify(destinationSnapshot(seller))),
        createdByStaffId: staff.staffId,
        createdAt: at,
        updatedAt: at,
      },
    });
    await postLedgerEntry(tx, {
      sellerId: seller.id,
      type: "PAYOUT_DEBIT",
      amountRwf: -amount,
      availableAt: at,
      dedupeKey: `payout-debit:${payout.id}`,
      vendorPayoutId: payout.id,
      note: "Payout reserved",
      createdByStaffId: staff.staffId,
    });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId },
      entityType: "vendor_payout",
      entityId: payout.id,
      action: "PAYOUT_RESERVED",
      after: { sellerId: seller.id, amountRwf: amount.toString(), destinationVersion: payout.destinationVersion, state: "DRAFT" },
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "vendor_payout", resourceId: payout.id, responseStatus: 201 });
    return viewOf(payout);
  });
}

/** The destination as it was when the payout was reserved, so a later change cannot redirect it. */
function destinationSnapshot(seller: Seller) {
  return {
    method: seller.payoutMethod,
    destination: decryptField(seller.payoutDestinationEncrypted!),
    accountHolderName: seller.payoutAccountHolderName,
    version: seller.payoutDestinationVersion,
  };
}

// ---- approvePayout -------------------------------------------------------------------------

/** How many staff roles hold `payouts.execute`, counted over ACTIVE members. */
async function activeExecutors(tx: Tx): Promise<number> {
  const roles = Object.values(StaffRole).filter((role) => can(role, "payouts.execute"));
  return tx.staffMember.count({ where: { isActive: true, role: { in: roles } } });
}

/**
 * DRAFT -> PROCESSING, and the VENDOR_PAYOUT_EXECUTE job is queued in the same transaction.
 * Dual control: the approver must differ from the creator while two or more ACTIVE staff can
 * execute payouts. With fewer, the creator may approve their own payout only as an ADMIN and
 * with a note (PAYOUT_SOLO_NOTE_REQUIRED); the note is audited. Locks the seller, then the payout
 * (DR-011), and refuses while the shop's payouts are on hold (PAYOUT_ON_HOLD) or when the
 * destination changed after the payout was reserved.
 */
export async function approvePayout(
  staff: StaffIdentity,
  payoutId: string,
  input: { expectedVersion: number; soloApprovalNote?: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<PayoutView> {
  requireCapability(staff);
  if (!isUuid(payoutId)) throw notFound();
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:payout-approve:${payoutId}`,
      key: idempotencyKey,
      requestHash: requestHash("approvePayout", { payoutId, expectedVersion: input.expectedVersion, soloApprovalNote: input.soloApprovalNote ?? null }),
    });
    if (claim.kind === "REPLAY") return viewOf(await tx.vendorPayout.findUniqueOrThrow({ where: { id: claim.resourceId } }));

    // The seller comes first in the lock order (DR-011), so read it from the payout (it never changes), lock, then lock the payout.
    const ref = await tx.vendorPayout.findUnique({ where: { id: payoutId }, select: { sellerId: true } });
    if (!ref) throw notFound();
    const [seller] = await lockSellers(tx, [ref.sellerId]);
    if (!seller || !(await lockPayout(tx, payoutId))) throw notFound();
    const payout = await tx.vendorPayout.findUniqueOrThrow({ where: { id: payoutId } });
    if (payout.version !== input.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "This payout changed since you opened it. Reload to see the current state.");
    }
    if (payout.state !== "DRAFT") throw new PayoutRefusal("PAYOUT_NOT_DRAFT", "Only a draft payout can be approved.");
    if (seller.payoutHoldActive) throw new PayoutRefusal("PAYOUT_ON_HOLD", "Payouts to this shop are on hold.");
    // Defence in depth: a destination change cancels the draft (invalidateDraftPayouts), so this should never be reached.
    if (seller.payoutDestinationVersion !== payout.destinationVersion) {
      throw new PayoutRefusal("PAYOUT_DESTINATION_UNVERIFIED", "The payout destination changed after this payout was reserved. Cancel it and reserve a new one.");
    }

    let soloNote: string | null = null;
    if (payout.createdByStaffId === staff.staffId) {
      if ((await activeExecutors(tx)) >= 2) {
        throw new PayoutRefusal("PAYOUT_SAME_APPROVER", "A different person must approve this payout.");
      }
      if (staff.role !== "ADMIN") throw new PayoutRefusal("PAYOUT_SOLO_ADMIN_ONLY", "Only an administrator can approve their own payout.", "FORBIDDEN");
      if (!(input.soloApprovalNote ?? "").trim()) {
        throw new PayoutRefusal("PAYOUT_SOLO_NOTE_REQUIRED", "Write a note saying why you are approving your own payout.", "VALIDATION_ERROR");
      }
      soloNote = requireNote(input.soloApprovalNote, "soloApprovalNote", "Write a note saying why you are approving your own payout.");
    }

    const at = now();
    const updated = await tx.vendorPayout.update({
      where: { id: payoutId },
      data: {
        state: "PROCESSING",
        approvedByStaffId: staff.staffId,
        approvedAt: at,
        soloApprovalNote: soloNote,
        version: { increment: 1 },
        updatedAt: at,
      },
    });
    await enqueueJob(tx, { type: "VENDOR_PAYOUT_EXECUTE", uniqueIntentKey: `vendor-payout-execute:${payoutId}`, entityId: payoutId });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId },
      entityType: "vendor_payout",
      entityId: payoutId,
      action: "PAYOUT_APPROVED",
      before: { state: payout.state, version: payout.version },
      after: { state: updated.state, version: updated.version, solo: soloNote !== null },
      reason: soloNote,
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "vendor_payout", resourceId: payoutId, responseStatus: 200 });
    return viewOf(updated);
  });
}

// ---- resolvePayout -------------------------------------------------------------------------

export type PayoutOutcome = "PAID" | "FAILED" | "NEEDS_REVIEW" | "CANCELLED";

const FINAL: readonly PayoutOutcome[] = ["PAID", "FAILED", "CANCELLED"];

/** Which states each outcome can be recorded from. */
const FROM: Record<PayoutOutcome, readonly PayoutState[]> = {
  PAID: ["PROCESSING", "NEEDS_REVIEW"],
  FAILED: ["PROCESSING", "NEEDS_REVIEW"],
  NEEDS_REVIEW: ["PROCESSING"],
  CANCELLED: ["DRAFT"],
};

/**
 * Records what happened to a payout.
 *  - PAID needs a provider reference, from PROCESSING or NEEDS_REVIEW.
 *  - FAILED (from PROCESSING or NEEDS_REVIEW) and CANCELLED (from DRAFT) post exactly one
 *    PAYOUT_REVERSAL `payout-reversal:{id}` that puts the money back on the seller's balance.
 *  - NEEDS_REVIEW (from PROCESSING) keeps the debit.
 * A payout already in the requested final outcome (PAID, FAILED, CANCELLED) returns as it is,
 * whatever the key or version: a final state never changes again, so a replay or a race writes
 * nothing twice. NEEDS_REVIEW is not final, so a repeat of it is checked like any other change.
 */
export async function resolvePayout(
  staff: StaffIdentity,
  payoutId: string,
  input: { expectedVersion: number; outcome: PayoutOutcome; providerReference?: string; note: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<PayoutView> {
  requireCapability(staff);
  if (!isUuid(payoutId)) throw notFound();
  const note = requireNote(input.note, "note", "Write a note saying what happened.");
  const reference = (input.providerReference ?? "").trim();
  if (input.outcome === "PAID" && !reference) {
    throw new PayoutRefusal("PAYOUT_REFERENCE_REQUIRED", "Enter the transfer reference before marking a payout paid.", "VALIDATION_ERROR");
  }
  // A transfer reference is an identifier (often a long run of digits), not free text, so it is length-checked only.
  if (reference.length > 120) {
    throw new DomainError("VALIDATION_ERROR", "The transfer reference is too long.", { fieldErrors: [{ field: "providerReference", message: "Use at most 120 characters." }] });
  }

  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:payout-resolve:${payoutId}`,
      key: idempotencyKey,
      requestHash: requestHash("resolvePayout", { payoutId, expectedVersion: input.expectedVersion, outcome: input.outcome, providerReference: reference || null, note }),
    });
    if (claim.kind === "REPLAY") return viewOf(await tx.vendorPayout.findUniqueOrThrow({ where: { id: claim.resourceId } }));

    // The seller comes first in the lock order, so read it from the payout (it never changes), lock, then lock the payout.
    const ref = await tx.vendorPayout.findUnique({ where: { id: payoutId }, select: { sellerId: true } });
    if (!ref) throw notFound();
    await lockSellers(tx, [ref.sellerId]);
    if (!(await lockPayout(tx, payoutId))) throw notFound();
    const payout = await tx.vendorPayout.findUniqueOrThrow({ where: { id: payoutId } });

    // Already in the final state the caller wants (a replay under another key, or the loser of a race): the same result.
    // NEEDS_REVIEW is not final, so a repeat of it goes through the version and transition checks below.
    if (FINAL.includes(input.outcome) && payout.state === input.outcome) {
      await completeIdempotencyKey(tx, claim.recordId, { resourceType: "vendor_payout", resourceId: payoutId, responseStatus: 200 });
      return viewOf(payout);
    }
    if (payout.version !== input.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "This payout changed since you opened it. Reload to see the current state.");
    }
    if (!FROM[input.outcome].includes(payout.state)) {
      if (payout.state === "NEEDS_REVIEW" && input.outcome === "CANCELLED") {
        throw new PayoutRefusal("PAYOUT_TRANSITION_NOT_ALLOWED", "This payout is being reviewed. Resolve the review first.");
      }
      throw new PayoutRefusal("PAYOUT_TRANSITION_NOT_ALLOWED", `A ${payout.state.toLowerCase().replace("_", " ")} payout cannot be marked ${input.outcome.toLowerCase().replace("_", " ")}.`);
    }

    const at = now();
    const updated = await tx.vendorPayout.update({
      where: { id: payoutId },
      data: {
        state: input.outcome,
        providerReference: input.outcome === "PAID" ? reference : payout.providerReference,
        failureNote: input.outcome === "PAID" ? payout.failureNote : note,
        resolvedAt: FINAL.includes(input.outcome) ? at : null,
        version: { increment: 1 },
        updatedAt: at,
      },
    });
    if (input.outcome === "FAILED" || input.outcome === "CANCELLED") await reversePayout(tx, payout, at, staff.staffId);
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId },
      entityType: "vendor_payout",
      entityId: payoutId,
      action: `PAYOUT_${input.outcome}`,
      before: { state: payout.state, version: payout.version },
      after: { state: updated.state, version: updated.version, amountRwf: payout.amountRwf.toString() },
      reason: note,
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "vendor_payout", resourceId: payoutId, responseStatus: 200 });
    return viewOf(updated);
  });
}

/** Puts a payout's money back on the seller's balance, once: the dedupe key is the payout. */
async function reversePayout(tx: Tx, payout: VendorPayout, at: Date, staffId: string | null) {
  await postLedgerEntry(tx, {
    sellerId: payout.sellerId,
    type: "PAYOUT_REVERSAL",
    amountRwf: payout.amountRwf,
    availableAt: at,
    dedupeKey: `payout-reversal:${payout.id}`,
    vendorPayoutId: payout.id,
    note: "Payout reversed",
    ...(staffId ? { createdByStaffId: staffId } : {}),
  });
}

// ---- destination change --------------------------------------------------------------------

/**
 * A change to a seller's payout destination (an M3b seller flow) must call this in the same
 * transaction: a DRAFT payout was reserved for the old destination, so it is cancelled and its
 * debit reversed. A payout already approved is Finance's to resolve. Returns the cancelled
 * payout's id, or null when there was no draft.
 */
export async function invalidateDraftPayouts(tx: Tx, sellerId: string): Promise<string | null> {
  await lockSellers(tx, [sellerId]);
  const draft = await tx.vendorPayout.findFirst({ where: { sellerId, state: "DRAFT" }, select: { id: true } });
  if (!draft || !(await lockPayout(tx, draft.id))) return null;
  const payout = await tx.vendorPayout.findUniqueOrThrow({ where: { id: draft.id } });
  if (payout.state !== "DRAFT") return null;
  const at = now();
  const updated = await tx.vendorPayout.update({
    where: { id: payout.id },
    data: { state: "CANCELLED", failureNote: "The payout destination changed", resolvedAt: at, version: { increment: 1 }, updatedAt: at },
  });
  await reversePayout(tx, payout, at, null);
  await audit(tx, {
    actor: SYSTEM_ACTOR,
    entityType: "vendor_payout",
    entityId: payout.id,
    action: "PAYOUT_CANCELLED",
    before: { state: payout.state, version: payout.version },
    after: { state: updated.state, version: updated.version, amountRwf: payout.amountRwf.toString() },
    reason: "The seller changed the payout destination, so the draft payout was cancelled.",
  });
  return payout.id;
}

// ---- VENDOR_PAYOUT_EXECUTE -----------------------------------------------------------------

/**
 * The real handler for VENDOR_PAYOUT_EXECUTE (DR-158). It only moves a PROCESSING payout:
 * MANUAL_FINANCE is complete once the audit says the transfer is waiting for Finance (written
 * once, however many times the job runs); PAWAPAY_PAYOUT goes to NEEDS_REVIEW with the note
 * "Automatic payouts are not switched on". A payout no longer PROCESSING needs nothing, and no
 * provider is ever called.
 */
export async function handleVendorPayoutExecute(job: ClaimedJob): Promise<JobOutcome> {
  return transaction(async (tx): Promise<JobOutcome> => {
    await setCommandTimeouts(tx);
    if (!isUuid(job.entityId) || !(await lockPayout(tx, job.entityId))) return { kind: "NEEDS_REVIEW", errorCode: "PAYOUT_NOT_FOUND" };
    const payout = await tx.vendorPayout.findUniqueOrThrow({ where: { id: job.entityId } });
    if (payout.state !== "PROCESSING") return { kind: "DONE" };

    const outcome = adapterOutcome(payout.adapter);
    if (outcome.kind === "AWAITING_MANUAL_TRANSFER") {
      const written = await tx.auditEvent.findFirst({
        where: { entityType: "vendor_payout", entityId: payout.id, action: "PAYOUT_AWAITING_MANUAL_TRANSFER" },
        select: { id: true },
      });
      if (!written) {
        await audit(tx, {
          actor: SYSTEM_ACTOR,
          entityType: "vendor_payout",
          entityId: payout.id,
          action: "PAYOUT_AWAITING_MANUAL_TRANSFER",
          after: { state: payout.state, amountRwf: payout.amountRwf.toString(), destinationMasked: payout.destinationMasked },
          reason: "Approved. Finance sends the money by hand and records the result.",
        });
      }
      return { kind: "DONE" };
    }

    const at = now();
    const updated = await tx.vendorPayout.update({
      where: { id: payout.id },
      data: { state: "NEEDS_REVIEW", failureNote: outcome.note, version: { increment: 1 }, updatedAt: at },
    });
    await audit(tx, {
      actor: SYSTEM_ACTOR,
      entityType: "vendor_payout",
      entityId: payout.id,
      action: "PAYOUT_NEEDS_REVIEW",
      before: { state: payout.state, version: payout.version },
      after: { state: updated.state, version: updated.version },
      reason: outcome.note,
    });
    return { kind: "DONE" };
  });
}
