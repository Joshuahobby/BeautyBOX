import "server-only";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { closeCancellationRequest, LEFT_BY_SHOPPER, type LeftByShopper } from "@/modules/operations/operations";
import { orderAccess, type OrderViewer } from "@/modules/orders/access";
import { normalizeOrderReference, phoneMatchesOrder } from "@/modules/orders/private-links";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { hashToken } from "@/server/crypto";
import { db, transaction, type Tx } from "@/server/db";
import { consumeCode, issueCode, issueSilentCode, proofRejected, verifyCode } from "./codes";
import { lockCustomer, sessionEnded, type CustomerContext } from "./identity";

// Order claims (Phase 2 M4a, DR-200): how an order joins an account. Only an explicit proof does it: live
// access in this browser, a code e-mailed to the order's own address, or placing the order while signed in.
// An account address that equals an order's address proves nothing here. One active claim per order; a
// support reissue ends it (revokeOrderAccess).
//
// Every claim is written while the order row is locked, so a claim and a reissue, or two claims, take turns.
// Lock order: order, customer_codes, customer_profile, order_claims (shared/locks.ts).

export type ClaimProof = "GUEST_SESSION" | "ORDER_SESSION" | "EMAIL_CODE" | "CHECKOUT";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const alreadySaved = () => new DomainError("CONFLICT", "This order is already saved to another account.");

async function lockOrder(tx: Tx, orderId: string): Promise<{ recipientEmail: string | null } | null> {
  const [row] = await tx.$queryRaw<{ recipientEmail: string | null }[]>`
    SELECT recipient_email AS "recipientEmail" FROM commerce.orders WHERE id = ${orderId}::uuid FOR UPDATE`;
  return row ?? null;
}

/** Saves an order whose row is locked. ACCOUNT_GONE when the account was deleted meanwhile. */
async function saveClaim(
  tx: Tx, orderId: string, customerId: string, proof: ClaimProof, requestId: string | null,
): Promise<"SAVED" | "ALREADY_MINE" | "TAKEN" | "ACCOUNT_GONE"> {
  if (!(await lockCustomer(tx, customerId))) return "ACCOUNT_GONE";
  const active = await tx.orderClaim.findFirst({ where: { orderId, revokedAt: null }, select: { customerId: true } });
  if (active) return active.customerId === customerId ? "ALREADY_MINE" : "TAKEN";
  await tx.orderClaim.create({ data: { orderId, customerId, proof } });
  await audit(tx, {
    actor: { type: "CUSTOMER", id: customerId }, entityType: "order", entityId: orderId,
    action: "ORDER_CLAIMED", after: { proof }, requestId,
  });
  return "SAVED";
}

/**
 * POST /orders/{orderId}/claim: saves an order this browser can open by itself. An order it cannot open gets
 * the answer of an order that does not exist, also when it is saved to somebody else.
 */
export async function claimOrder(
  customer: CustomerContext, orderId: string, viewer: OrderViewer, key: string, requestId: string | null = null,
): Promise<{ orderId: string }> {
  if (!UUID.test(orderId)) throw notFound();
  const { customerId } = customer;
  return transaction(async (tx) => {
    const record = await claimIdempotencyKey(tx, {
      scope: `customer:${customerId}:claim-order:${orderId}`, key, requestHash: requestHash("claimOrder", { orderId }),
    });
    if (!(await lockOrder(tx, orderId))) throw notFound();
    const mine = await tx.orderClaim.findFirst({ where: { orderId, customerId, revokedAt: null }, select: { id: true } });
    // A claim that ended since the first answer is not brought back by repeating the request.
    if (!mine && record.kind === "REPLAY") throw notFound();
    if (!mine) {
      const access = await orderAccess(orderId, { ...viewer, customer: null }, tx);
      if (!access) throw notFound();
      const result = await saveClaim(tx, orderId, customerId, access.via === "GUEST" ? "GUEST_SESSION" : "ORDER_SESSION", requestId);
      if (result === "TAKEN") throw alreadySaved();
      if (result === "ACCOUNT_GONE") throw sessionEnded();
    }
    if (record.kind === "NEW") {
      await completeIdempotencyKey(tx, record.recordId, { resourceType: "order", resourceId: orderId, responseStatus: 200 });
    }
    return { orderId };
  });
}

/**
 * An order belongs to whoever pays it now, whose details it carries. The payment transaction has locked its
 * row. The payer's own claim stays through payment retries; a claim from an earlier try by somebody else on
 * the same phone ends, also when nobody is signed in now. Nothing here may stop a payment: an account
 * deleted meanwhile just leaves a guest order. Returns whose claim it found.
 *
 * Without an active claim the order may still be a deleted shopper's: a deletion leaves their request and alerts
 * while a payment has no certain outcome (deletion.ts). The first payment after it is somebody else's, or the same
 * person's as a guest. Later ones are that payer's retries, so what they set going themselves stays.
 */
export async function claimAtCheckout(
  tx: Tx, orderId: string, customer: CustomerContext | null, requestId: string | null,
): Promise<"NOBODY" | "PAYER" | "SOMEBODY_ELSE"> {
  // The active claim, or else the one that ended last.
  const latest = await tx.orderClaim.findFirst({
    where: { orderId }, orderBy: { revokedAt: { sort: "desc", nulls: "first" } }, select: { id: true, customerId: true, revokedAt: true, revokedReason: true },
  });
  const earlier = latest?.revokedAt === null ? latest : null;
  if (earlier && earlier.customerId === customer?.customerId) return "PAYER";
  // Locked before the earlier claim is touched (lockCustomer); saveClaim locks it again at no cost.
  if (customer) await lockCustomer(tx, customer.customerId);
  if (earlier) {
    await tx.orderClaim.updateMany({ where: { id: earlier.id, revokedAt: null }, data: { revokedAt: now(), revokedReason: "CHECKOUT_RETRIED" } });
    await audit(tx, {
      actor: { type: "CUSTOMER", id: customer?.customerId ?? null }, entityType: "order", entityId: orderId,
      action: "ORDER_CLAIM_ENDED", after: { reason: "CHECKOUT_RETRIED" }, requestId,
    });
  }
  if (customer) await saveClaim(tx, orderId, customer.customerId, "CHECKOUT", requestId);
  if (earlier) return "SOMEBODY_ELSE";
  if (!latest?.revokedAt || latest.revokedReason !== "ACCOUNT_DELETED") return "NOBODY";
  const paidSince = await tx.paymentAttempt.findFirst({ where: { orderId, createdAt: { gt: latest.revokedAt } }, select: { id: true } });
  return paidSince ? "NOBODY" : "SOMEBODY_ELSE";
}

/**
 * An unpaid order goes on without the shopper it was, because somebody else pays it now or their account is
 * deleted. What they set going on it ends: their request to cancel it, and the order's alerts, as after a support
 * reissue (revokeOrderAccess). The next payer can start their own. The caller holds the order, which both need to
 * be made, and calls this after its other locks, because these two come late in the lock order (shared/locks.ts).
 */
export async function endRequestAndAlerts(
  tx: Tx, orderId: string, why: LeftByShopper, customerId: string | null, requestId: string | null,
): Promise<void> {
  const event = { actor: { type: "CUSTOMER" as const, id: customerId }, entityType: "order", entityId: orderId, reason: LEFT_BY_SHOPPER[why], requestId };
  const devices = (await tx.pushEnrollment.updateMany({ where: { orderId, subscription: { not: null } }, data: { subscription: null } })).count;
  const requests = await closeCancellationRequest(tx, orderId, why);
  if (devices > 0) await audit(tx, { ...event, action: "ORDER_ALERTS_ENDED", after: { reason: why, devices } });
  if (requests > 0) await audit(tx, { ...event, action: "CANCELLATION_REQUEST_CLOSED", after: { reason: why, requests } });
}

/**
 * POST /account/claim-codes. The number and phone only choose where a code goes: to the address on the order,
 * never one from the request, and only once a payment was verified, so nobody can have e-mail sent to a
 * stranger by typing that address into a checkout. Matched or not, the answer, the limits and the work
 * before the answer are the same, so the caller learns nothing about the order.
 */
export async function requestClaimCode(
  customer: CustomerContext, input: { reference: string; phone: string }, browserToken: string,
): Promise<{ codeId: string; expiresAt: string; resendAfterSeconds: number }> {
  const reference = normalizeOrderReference(input.reference);
  const [order] = await db().$queryRaw<{ id: string; recipientPhone: string; recipientEmail: string | null; payerPhonesEncrypted: string[]; paid: boolean }[]>`
    SELECT o.id, o.recipient_phone AS "recipientPhone", o.recipient_email AS "recipientEmail",
           ARRAY(SELECT a.payer_phone_encrypted FROM commerce.payment_attempts a WHERE a.order_id = o.id) AS "payerPhonesEncrypted",
           (o.paid_at IS NOT NULL OR EXISTS (SELECT 1 FROM commerce.payment_receipts r WHERE r.order_id = o.id)) AS paid
      FROM commerce.orders o WHERE o.reference = ${reference}`;
  const email = order && phoneMatchesOrder(input.phone, order) && order.paid ? order.recipientEmail?.trim() : null;
  const code = { purpose: "CLAIM_ORDER" as const, browserToken, customerId: customer.customerId, sessionId: customer.sessionId };
  const issued = order && email
    ? await issueCode({ ...code, email, orderId: order.id })
    // Made from what was typed only, so the row says nothing about an order either.
    : await issueSilentCode({ ...code, email: `${hashToken(`claim-reference|${reference}`).slice(0, 32)}@claim.invalid` });
  return { codeId: issued.codeId, expiresAt: issued.expiresAt.toISOString(), resendAfterSeconds: issued.resendAfterSeconds };
}

/**
 * POST /account/claim-codes/{codeId}/verify. A right code counts only for the account that asked for it and
 * while the order still has the address it was sent to. That the order is taken is said only after that.
 */
export async function claimWithCode(
  customer: CustomerContext, input: { codeId: string; code: string }, browserToken: string, requestId: string | null = null,
): Promise<{ orderId: string }> {
  const proof = await verifyCode({ ...input, purpose: "CLAIM_ORDER", browserToken, sessionId: customer.sessionId });
  const { orderId, result } = await transaction(async (tx) => {
    // The order a code is for never changes, so it is read first and locked before the code.
    const code = await tx.customerCode.findUnique({ where: { id: input.codeId }, select: { customerId: true, orderId: true } });
    if (!code?.orderId || code.customerId !== customer.customerId) throw proofRejected();
    const order = await lockOrder(tx, code.orderId);
    const spent = await consumeCode(tx, proof);
    if (!order || spent.customerId !== customer.customerId || spent.orderId !== code.orderId
      || order.recipientEmail?.trim().toLowerCase() !== spent.email) throw proofRejected();
    return { orderId: code.orderId, result: await saveClaim(tx, code.orderId, customer.customerId, "EMAIL_CODE", requestId) };
  });
  // After the commit: a right code is spent whatever became of it.
  if (result === "TAKEN") throw alreadySaved();
  if (result === "ACCOUNT_GONE") throw sessionEnded();
  return { orderId };
}
