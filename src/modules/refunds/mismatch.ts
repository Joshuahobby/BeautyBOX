import "server-only";
import { z } from "zod";
import { transaction } from "@/server/db";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { setCommandTimeouts } from "@/modules/shared/locks";
import { toRwf } from "@/modules/shared/money";
import { assertSafeStaffReason } from "@/modules/shared/sensitive-text";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { openRefundCase } from "./cases";
import { hasOwedObligations, mandatoryOutstandingRwf, settleAllocations } from "./obligations";
import { applyRefundMoneyLeft, lockRefundAggregate, reconcileRefundCases, refundView } from "./refunds";

type MismatchInput = {
  expectedVersion: number;
  resolution: "ACCEPT_PROVIDER_AMOUNT" | "RECORD_EXTRA_SHORTFALL" | "MARK_UNDER_REVIEW_COMPLETE";
  resolvedAmountRwf?: number;
  reference: string;
  reason: string;
};

/** A transfer reference as staff type it. It may be a long number, but not a phone number. */
export function cleanReference(raw: string): string {
  const reference = raw.trim();
  const normalizedReference = reference.normalize("NFKC");
  const isUuidRef = z.uuid().safeParse(normalizedReference).success;
  if (
    reference.length > 120 ||
    (!isUuidRef && /(?<!\d)(?:\+?250|0)[\s./()-]*7[\s./()-]*[2389](?:[\s./()-]*\d){7}(?!\d)/.test(normalizedReference))
  ) {
    throw new DomainError("VALIDATION_ERROR", "Give a reference of at most 120 characters without a phone number.");
  }
  return reference;
}

export async function resolveRefundMismatch(
  staff: StaffIdentity,
  refundId: string,
  input: MismatchInput,
  idempotencyKey: string,
  requestId: string | null,
) {
  if (!can(staff.role, "refunds.approve")) throw new DomainError("FORBIDDEN", "Only Finance or an administrator can resolve a refund mismatch.");
  if (!z.uuid().safeParse(refundId).success) throw notFound();
  const reason = input.reason.trim();
  if (!reason || !input.reference.trim()) throw new DomainError("VALIDATION_ERROR", "Give a reference and the reason for this resolution.");
  const reference = cleanReference(input.reference);
  assertSafeStaffReason(reason);
  const { resolution, resolvedAmountRwf } = input;
  if (resolvedAmountRwf !== undefined && (!Number.isSafeInteger(resolvedAmountRwf) || resolvedAmountRwf < 0)) {
    throw new DomainError("VALIDATION_ERROR", "Enter a whole amount in RWF.");
  }
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:refund-mismatch:${refundId}`, key: idempotencyKey,
      requestHash: requestHash("resolveRefundMismatch", input),
    });
    if (claim.kind === "REPLAY") return;
    const ref = await lockRefundAggregate(tx, refundId);
    const { orderId, receiptId, caseId } = ref;
    const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: { refundCase: true } });
    if (refund.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", "The refund changed. Reload before resolving.");
    if (refund.state !== "SUCCEEDED" || refund.verificationFlag !== "MISMATCH") {
      throw new DomainError("ACTION_NOT_ALLOWED", "This refund has no amount mismatch to resolve.");
    }

    const approved = refund.amountRwf;
    const reported = refund.providerAmountRwf;
    const confirmed = resolvedAmountRwf === undefined ? null : BigInt(resolvedAmountRwf);
    let paid: bigint;
    switch (resolution) {
      case "ACCEPT_PROVIDER_AMOUNT":
      case "RECORD_EXTRA_SHORTFALL":
        if (reported !== null && confirmed !== null && reported !== confirmed) {
          throw new DomainError("VALIDATION_ERROR", "The amount differs from the provider's recorded amount.");
        }
        if (reported === null && confirmed === null) throw new DomainError("VALIDATION_ERROR", "Confirm the amount paid in RWF.");
        paid = reported ?? confirmed!;
        break;
      case "MARK_UNDER_REVIEW_COMPLETE":
        if (confirmed === null && (reported === null || reported > approved)) {
          throw new DomainError("VALIDATION_ERROR", "Confirm the amount paid in RWF.");
        }
        paid = confirmed ?? reported!;
        if (reported !== null && paid > reported) {
          throw new DomainError("VALIDATION_ERROR", "The confirmed amount exceeds the verified payment.");
        }
        break;
      default:
        throw new DomainError("VALIDATION_ERROR", "Choose a resolution.");
    }
    const shortfall = resolution === "RECORD_EXTRA_SHORTFALL" ? approved - paid : 0n;
    if (resolution === "RECORD_EXTRA_SHORTFALL" && shortfall <= 0n) {
      throw new DomainError("ACTION_NOT_ALLOWED", "Only an underpayment can receive a shortfall.");
    }
    // A platform-funded gap consumes the original reservation. Otherwise only the
    // confirmed payment counts, leaving the balance available for a follow-up refund.
    const amountRwf = paid + shortfall;
    if (amountRwf === 0n) throw new DomainError("VALIDATION_ERROR", "A succeeded refund must have a positive amount.");
    await tx.refund.update({
      where: { id: refundId },
      data: { amountRwf, verificationFlag: null, resolutionReference: reference, version: { increment: 1 } },
    });
    await settleAllocations(tx, refundId, "SUCCEEDED", paid);
    const actor = { type: "STAFF" as const, id: staff.staffId };
    let targetCaseId = caseId;
    if (shortfall > 0n) {
      const hasOwed = await hasOwedObligations(tx, caseId);
      if (!hasOwed && refund.refundCase.source === "STAFF_REQUEST") {
        throw new DomainError("ACTION_NOT_ALLOWED", "A discretionary refund underpayment does not take a platform shortfall; accept the provider amount instead.");
      }
      if (hasOwed && shortfall > await mandatoryOutstandingRwf(tx, receiptId)) {
        throw new DomainError("ACTION_NOT_ALLOWED", "The underpayment is already covered in whole or in part.");
      }
      if (refund.refundCase.state === "CLOSED") {
        targetCaseId = (await openRefundCase(tx, {
          orderId, receiptId, source: refund.refundCase.source, reason: "Platform shortfall for resolved refund mismatch",
        }, { evenWhenExhausted: true }))!;
      }
      const obligation = await tx.refundObligation.create({
        data: {
          caseId: targetCaseId, orderId, receiptId, source: "SHORTFALL_PLATFORM", amountRwf: shortfall, platformFundedRwf: shortfall,
          dedupeKey: `refund-mismatch:${refundId}:shortfall`, createdAt: now(),
        },
      });
      await audit(tx, {
        actor, entityType: "refund_obligation", entityId: obligation.id, action: "REFUND_SHORTFALL_RECORDED",
        after: { caseId: targetCaseId, orderId, receiptId, refundId, amountRwf: toRwf(shortfall) }, reason, requestId,
      });
    }
    await applyRefundMoneyLeft(tx, refundId, receiptId, orderId, true);
    await audit(tx, {
      actor, entityType: "refund", entityId: refundId, action: "REFUND_MISMATCH_RESOLVED",
      before: { verificationFlag: refund.verificationFlag, amountRwf: toRwf(approved), providerAmountRwf: reported === null ? null : toRwf(reported) },
      after: { resolution, reference, resolvedAmountRwf: toRwf(paid), platformFundedRwf: toRwf(shortfall), version: refund.version + 1 },
      reason, requestId,
    });
    await reconcileRefundCases(tx, ref, "Money still owed after a refund mismatch resolution", targetCaseId);
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "refund", resourceId: refundId, responseStatus: 200 });
  }).catch((error) => {
    if (error instanceof Error && /refund budget exceeded/.test(error.message)) {
      throw new DomainError("REFUND_LIMIT", "Recording this refund as paid would exceed the amount collected. Settle the provider over-payment outside the app.");
    }
    throw error;
  });
  return refundView(refundId);
}
