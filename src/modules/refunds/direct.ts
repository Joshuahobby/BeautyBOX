import "server-only";
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { db, transaction } from "@/server/db";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { setCommandTimeouts } from "@/modules/shared/locks";
import { toRwf } from "@/modules/shared/money";
import { assertSafeStaffReason } from "@/modules/shared/sensitive-text";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { cleanReference } from "./mismatch";

// What BeautyBOX pays a shopper itself, outside pawaPay, because the payment can no longer refund it: a
// SHORTFALL_PLATFORM obligation (DR-208). Finance sends the money, then records it here, once and for the whole
// amount. Recording moves no money and changes no refund, case or balance.

const include = { refundCase: { select: { reason: true } }, order: { select: { reference: true } }, directPayment: true } as const;
export const UNPAID_DIRECT_REFUND = { source: "SHORTFALL_PLATFORM", directPayment: null } satisfies Prisma.RefundObligationWhereInput;

export type DirectRefundView = {
  /** The obligation. */
  id: string;
  orderId: string;
  orderReference: string;
  currency: "RWF";
  amountRwf: number;
  /** Why the refund case was opened. */
  reason: string;
  createdAt: string;
  /** null until Finance has recorded that it is paid. */
  payment: { reference: string; note: string; recordedAt: string } | null;
};

const viewOf = (o: Prisma.RefundObligationGetPayload<{ include: typeof include }>): DirectRefundView => ({
  id: o.id, orderId: o.orderId, orderReference: o.order.reference, currency: "RWF", amountRwf: toRwf(o.amountRwf), reason: o.refundCase.reason,
  createdAt: o.createdAt.toISOString(),
  payment: o.directPayment && { reference: o.directPayment.reference, note: o.directPayment.note, recordedAt: o.directPayment.createdAt.toISOString() },
});

function requireRead(staff: StaffIdentity) {
  if (!can(staff.role, "payments.read")) throw new DomainError("FORBIDDEN", "Your role does not include payments and refunds.");
}

/** For the Finance page: the oldest that still have to be paid. */
export async function listUnpaidDirectRefunds(staff: StaffIdentity, limit: number): Promise<DirectRefundView[]> {
  requireRead(staff);
  return (await db().refundObligation.findMany({ where: UNPAID_DIRECT_REFUND, include, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: limit })).map(viewOf);
}

export const countUnpaidDirectRefunds = (): Promise<number> => db().refundObligation.count({ where: UNPAID_DIRECT_REFUND });

/** For the order page: paid and unpaid. */
export async function listOrderDirectRefunds(staff: StaffIdentity, orderId: string): Promise<DirectRefundView[]> {
  requireRead(staff);
  return (await db().refundObligation.findMany({ where: { orderId, source: "SHORTFALL_PLATFORM" }, include, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map(viewOf);
}

/** POST /staff/refund-obligations/{obligationId}/payment. */
export async function recordDirectRefund(
  staff: StaffIdentity, obligationId: string, input: { reference: string; note: string }, idempotencyKey: string, requestId: string | null,
): Promise<DirectRefundView> {
  if (!can(staff.role, "refunds.approve")) throw new DomainError("FORBIDDEN", "Only Finance or an administrator can record a direct refund.");
  if (!z.uuid().safeParse(obligationId).success) throw notFound();
  const note = input.note.trim();
  if (!input.reference.trim() || !note) throw new DomainError("VALIDATION_ERROR", "Give the transfer reference and a note.");
  const reference = cleanReference(input.reference);
  assertSafeStaffReason(note);
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:direct-refund:${obligationId}`, key: idempotencyKey, requestHash: requestHash("recordDirectRefund", { obligationId, reference, note }),
    });
    const read = () => tx.refundObligation.findFirst({ where: { id: obligationId, source: "SHORTFALL_PLATFORM" }, include });
    const obligation = await read();
    if (!obligation) throw notFound();
    if (claim.kind === "REPLAY") return viewOf(obligation);
    // The unique index decides between two people who record it at the same moment.
    const { count } = await tx.directRefundPayment.createMany({
      data: [{ obligationId, amountRwf: obligation.amountRwf, reference, note, recordedByStaffId: staff.staffId, createdAt: now() }], skipDuplicates: true,
    });
    if (count === 0) throw new DomainError("ACTION_NOT_ALLOWED", "This payment is already recorded. Reload to see it, and do not pay it again.");
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "refund_obligation", entityId: obligationId, action: "DIRECT_REFUND_RECORDED",
      after: { orderId: obligation.orderId, amountRwf: toRwf(obligation.amountRwf), reference }, reason: note, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "refund_obligation", resourceId: obligationId, responseStatus: 200 });
    return viewOf((await read())!);
  });
}
