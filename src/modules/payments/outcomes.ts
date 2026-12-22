import "server-only";
import { queueAlerts } from "@/modules/notifications/push";
import { transaction, type Tx } from "@/server/db";
import { addSeconds, now } from "@/modules/shared/clock";
import { audit, type Actor } from "@/modules/audit/audit";
import { kigaliToday, currentSettings } from "@/modules/settings/settings";
import { commitReservation, lockReservationForAttempt, reallocateAndCommit, releaseReservation } from "@/modules/inventory/reservations";
import { openRefundCase } from "@/modules/refunds/cases";
import { createNotificationIntent } from "@/modules/notifications/intents";
import {
  VENDOR_ORDER_SLA_ALERT_MINUTES,
  VENDOR_ORDER_SLA_KEY,
  lockVendorOrders,
  openThirdPartySlices,
  syncFirstPartySlices,
} from "@/modules/orders/vendor-orders";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { ensureStopsForOrder } from "@/modules/fulfillment/stops";
import { enqueueJob } from "@/modules/jobs/outbox";
import { lockFulfillmentsAndStops, setCommandTimeouts } from "@/modules/shared/locks";
import { noticeAddress } from "@/modules/staff/vendors";
import { enqueueVendorNotification, type VENDOR_EMAIL_TEMPLATES } from "@/modules/vendors/notifications";

// Application of VERIFIED provider outcomes (handoff Data-and-State-Model "Apply
// verified success" and "Expiry and uncertain outcomes"). Callers must have verified
// the result through the authoritative provider status lookup; browser redirects,
// timers, screenshots and unverified callbacks never reach this module.

export type VerifiedSuccess = {
  amountRwf: number | null;
  currency: string;
  providerTransactionId: string | null;
  providerStatus: string;
  evidenceRef: string;
};

export type SuccessResult =
  | "APPLIED"
  | "ON_HOLD"
  | "DUPLICATE"
  | "OVERPAYMENT"
  | "AFTER_CANCELLATION"
  | "MISMATCH"
  | "REVIEW";

const PROVIDER_ACTOR: Actor = { type: "PROVIDER", id: null };

/** The seller notice for a paid shop slice (VendorNotification.eventType), one per slice. */
export const VENDOR_ORDER_PAID_EVENT = "VENDOR_ORDER_PAID";
const VENDOR_ORDER_PAID_DEDUPE = (vendorOrderId: string) => `vendor-order-paid:${vendorOrderId}`;

/**
 * Lock order (DR-011): checkout -> order -> vendor_orders (-> fulfillments -> fulfillment_stops)
 * -> attempt (-> reservation -> lots), as in start-payment.
 * Every branch below that writes the order row, including the payment-state-only writes, then
 * calls syncFirstPartySlices under these locks, so a slice the M1 build left behind during a
 * rollback is repaired by the next verified outcome (DR-156).
 *
 * `withStops` also locks the order's rider trips and pickup stops, in their DR-011 place before
 * the attempt: a verified payment for an order with a marketplace shop's slice plans its stops.
 */
async function lockPaymentAggregate(tx: Tx, attemptId: string, options: { withStops?: boolean } = {}) {
  const ref = await tx.paymentAttempt.findUniqueOrThrow({
    where: { id: attemptId },
    select: { orderId: true, order: { select: { checkoutId: true } } },
  });
  await tx.$queryRaw`SELECT id FROM commerce.checkouts WHERE id = ${ref.order.checkoutId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM commerce.orders WHERE id = ${ref.orderId}::uuid FOR UPDATE`;
  await lockVendorOrders(tx, ref.orderId);
  if (options.withStops) await lockFulfillmentsAndStops(tx, ref.orderId);
  await tx.$queryRaw`SELECT id FROM commerce.payment_attempts WHERE id = ${attemptId}::uuid FOR UPDATE`;
  const attempt = await tx.paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  const order = await tx.order.findUniqueOrThrow({ where: { id: ref.orderId } });
  const checkout = await tx.checkout.findUniqueOrThrow({ where: { id: ref.order.checkoutId } });
  return { attempt, order, checkout };
}

/**
 * Opens the marketplace shops' slices of a paid order whose stock is fully allocated (M3b-1):
 * - each THIRD_PARTY slice of the current revision still AWAITING_PAYMENT moves to
 *   PAID_PENDING_ACCEPT with its SLA deadline (openThirdPartySlices);
 * - the order gets its primary rider trip and one pickup stop per live slice, a shop's stop with
 *   its rider pickup code (ensureStopsForOrder);
 * - per opened slice, one SLA check (VENDOR_ORDER_SLA_CHECK, entity = the slice, first due at the
 *   15-minute alert) and one seller notice with its send job (VENDOR_NOTIFICATION_SEND).
 * Every write is keyed on the slice, so running it again adds nothing. Returns the opened slice ids.
 *
 * The caller must have set the command timeouts (setCommandTimeouts) and hold the order, its
 * slices, its trips and its stops, locked in DR-011 order before any later lock.
 */
export async function openPaidShopSlices(tx: Tx, orderId: string, paidAt: Date): Promise<string[]> {
  const opened = await openThirdPartySlices(tx, orderId, paidAt);
  if (opened.length === 0) return [];
  const fulfillment = await ensurePrimaryFulfillment(tx, orderId);
  await ensureStopsForOrder(tx, orderId, fulfillment.id);
  const alertAt = addSeconds(paidAt, VENDOR_ORDER_SLA_ALERT_MINUTES * 60);
  const sellers = await tx.seller.findMany({ where: { id: { in: opened.map((slice) => slice.sellerId) } }, select: { id: true, contactEmail: true } });
  for (const slice of opened) {
    await enqueueJob(tx, { type: "VENDOR_ORDER_SLA_CHECK", uniqueIntentKey: VENDOR_ORDER_SLA_KEY(slice.id), entityId: slice.id, dueAt: alertAt });
    const recipientEmail = await noticeAddress(tx, sellers.find((seller) => seller.id === slice.sellerId)!);
    if (!recipientEmail) continue;
    await enqueueVendorNotification(tx, {
      sellerId: slice.sellerId,
      recipientEmail,
      // The seller e-mail catalogue (vendors/notifications.ts) has no wording for this event yet: that
      // copy needs the founder's review. Until it is added, the send job settles this notice as FAILED
      // (MESSAGE_UNAVAILABLE) and no e-mail leaves; the notice and its job still record the intent once.
      eventType: VENDOR_ORDER_PAID_EVENT as string as keyof typeof VENDOR_EMAIL_TEMPLATES,
      dedupeKey: VENDOR_ORDER_PAID_DEDUPE(slice.id),
    });
  }
  return opened.map((slice) => slice.id);
}

export async function applyVerifiedSuccess(attemptId: string, outcome: VerifiedSuccess): Promise<SuccessResult> {
  return transaction(async (tx) => {
    // An order with a marketplace shop's slice plans rider stops below, which needs the command
    // timeouts and the trip and stop locks. A plain read decides it: slices never change seller,
    // and an order of BeautyBOX's own goods only keeps the Phase 1 locks and no timeouts.
    const shopSlices = await tx.vendorOrder.count({ where: { sellerType: "THIRD_PARTY", order: { attempts: { some: { id: attemptId } } } } });
    if (shopSlices > 0) await setCommandTimeouts(tx);
    const { attempt, order, checkout } = await lockPaymentAggregate(tx, attemptId, { withStops: shopSlices > 0 });
    const at = now();

    // One receipt per deposit: a repeated or replayed success is a no-op (T05).
    const prior = await tx.paymentReceipt.findUnique({ where: { attemptId } });
    if (prior) return "DUPLICATE";

    const expected = Number(attempt.amountRwf);
    const amountMatches = outcome.amountRwf === expected && outcome.currency === "RWF";

    if (!amountMatches) {
      // Collected, but not what was agreed: finance exception, never fulfillable (PAY-03, T06).
      await tx.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          state: "SUCCEEDED",
          verificationFlag: "MISMATCH",
          providerStatus: outcome.providerStatus,
          resolvedAt: at,
          checkedAt: at,
        },
      });
      if (outcome.amountRwf !== null && outcome.amountRwf > 0) {
        const receipt = await tx.paymentReceipt.create({
          data: {
            attemptId: attempt.id,
            orderId: order.id,
            providerTransactionId: outcome.providerTransactionId,
            verifiedAmountRwf: BigInt(outcome.amountRwf),
            currency: outcome.currency,
            disposition: "REVIEW",
            evidenceRef: outcome.evidenceRef,
            verifiedAt: at,
          },
        });
        await openRefundCase(tx, { orderId: order.id, receiptId: receipt.id, source: "PAYMENT_REVIEW", reason: "Collected amount or currency differs from the agreed total" });
      }
      await releaseIfActive(tx, attempt.id, order.id, "Payment amount mismatch under finance review");
      if (order.state === "AWAITING_PAYMENT") {
        await tx.order.update({
          where: { id: order.id },
          data: { state: "ON_HOLD", holdReason: "PAYMENT_REVIEW", paymentState: "EXCEPTION", version: { increment: 1 } },
        });
      } else {
        await tx.order.update({ where: { id: order.id }, data: { paymentState: "EXCEPTION", version: { increment: 1 } } });
      }
      await syncFirstPartySlices(tx, order.id);
      if (checkout.state === "PAYMENT_PENDING") await tx.checkout.update({ where: { id: checkout.id }, data: { state: "CONVERTED" } });
      await audit(tx, {
        actor: PROVIDER_ACTOR,
        entityType: "payment_attempt",
        entityId: attempt.id,
        action: "PAYMENT_AMOUNT_MISMATCH",
        after: { expectedRwf: expected, reportedRwf: outcome.amountRwf, currency: outcome.currency },
      });
      return "MISMATCH";
    }

    const appliedReceipts = await tx.paymentReceipt.count({ where: { orderId: order.id, disposition: "APPLIED" } });
    const disposition =
      order.state === "CANCELLED"
        ? "AFTER_CANCELLATION"
        : appliedReceipts > 0
          ? "OVERPAYMENT"
          : attempt.orderSnapshotRevision !== order.snapshotRevision
            ? "REVIEW"
            : "APPLIED";

    const receipt = await tx.paymentReceipt.create({
      data: {
        attemptId: attempt.id,
        orderId: order.id,
        providerTransactionId: outcome.providerTransactionId,
        verifiedAmountRwf: BigInt(expected),
        currency: "RWF",
        disposition,
        evidenceRef: outcome.evidenceRef,
        verifiedAt: at,
      },
    });
    await tx.paymentAttempt.update({
      where: { id: attempt.id },
      data: {
        state: "SUCCEEDED",
        // A success after a recorded failure is a conflicting terminal result: keep it visible.
        verificationFlag: attempt.state === "FAILED" || disposition === "REVIEW" ? "NEEDS_REVIEW" : null,
        providerStatus: outcome.providerStatus,
        resolvedAt: at,
        checkedAt: at,
      },
    });

    if (disposition === "AFTER_CANCELLATION") {
      // Never revive fulfillment for a cancelled order; the money goes back (T10, AT11).
      await releaseIfActive(tx, attempt.id, order.id, "Order cancelled before payment was verified");
      await openRefundCase(tx, { orderId: order.id, receiptId: receipt.id, source: "CANCELLATION", reason: "Payment verified after the order was cancelled" });
      await tx.order.update({ where: { id: order.id }, data: { paymentState: "PAID", version: { increment: 1 } } });
      // Repairs a slice the M1 build left behind when it cancelled the order (review I1).
      await syncFirstPartySlices(tx, order.id);
      await closeCheckout(tx, checkout.id, checkout.state);
      await audit(tx, { actor: PROVIDER_ACTOR, entityType: "order", entityId: order.id, action: "PAYMENT_AFTER_CANCELLATION", after: { receiptId: receipt.id } });
      return "AFTER_CANCELLATION";
    }

    if (disposition === "OVERPAYMENT") {
      // Fulfil once; the extra collection is held for refund (FSD section 8).
      await releaseIfActive(tx, attempt.id, order.id, "Extra collection for an already paid order");
      await openRefundCase(tx, { orderId: order.id, receiptId: receipt.id, source: "OVERPAYMENT", reason: "Additional successful collection for an already paid order" });
      await audit(tx, { actor: PROVIDER_ACTOR, entityType: "order", entityId: order.id, action: "PAYMENT_OVERPAYMENT", after: { receiptId: receipt.id } });
      return "OVERPAYMENT";
    }

    if (disposition === "REVIEW") {
      await releaseIfActive(tx, attempt.id, order.id, "Superseded payment intent succeeded");
      await openRefundCase(tx, { orderId: order.id, receiptId: receipt.id, source: "PAYMENT_REVIEW", reason: "A superseded payment intent was collected" });
      await audit(tx, { actor: PROVIDER_ACTOR, entityType: "order", entityId: order.id, action: "PAYMENT_NEEDS_REVIEW", after: { receiptId: receipt.id } });
      return "REVIEW";
    }

    // APPLIED: commit the reservation, or reallocate the whole basket after a release (T07/T08).
    const reservation = await lockReservationForAttempt(tx, attempt.id);
    let allocated: boolean;
    if (reservation && reservation.state === "ACTIVE") {
      await commitReservation(tx, reservation.id, order.id, PROVIDER_ACTOR);
      allocated = true;
    } else {
      const settings = await currentSettings(tx);
      const lines = await tx.orderLine.findMany({ where: { orderId: order.id, snapshotRevision: order.snapshotRevision } });
      allocated = await reallocateAndCommit(tx, {
        orderId: order.id,
        lines: lines.map((l) => ({ orderLineId: l.id, variantId: l.variantId, quantity: l.quantity })),
        scope: { locationId: settings.activeLocationId, todayKigali: kigaliToday(at) },
        actor: PROVIDER_ACTOR,
      });
    }

    await tx.order.update({
      where: { id: order.id },
      data: allocated
        ? { state: "PAID", paymentState: "PAID", paidAt: at, holdReason: null, version: { increment: 1 } }
        : { state: "ON_HOLD", holdReason: "STOCK_UNAVAILABLE", paymentState: "PAID", paidAt: at, version: { increment: 1 } },
    });
    await syncFirstPartySlices(tx, order.id);
    // The shops' slices open only when every unit is allocated. On a stock hold they stay
    // AWAITING_PAYMENT, with no deadline, stop, SLA check or notice, until the hold is resolved.
    if (allocated && shopSlices > 0) await openPaidShopSlices(tx, order.id, at);
    if (!allocated) {
      await openRefundCase(tx, {
        orderId: order.id,
        receiptId: receipt.id,
        source: "STOCK_HOLD",
        reason: "Paid order could not be fully allocated; resolve stock or refund",
      });
    }
    await closeCheckout(tx, checkout.id, checkout.state);
    await convertCartAndOpenFresh(tx, checkout.cartId);
    if (allocated) await queueAlerts(tx, order.id, "PAYMENT", "CONFIRMED");
    else await queueAlerts(tx, order.id, "PAYMENT");
    await createNotificationIntent(tx, { orderId: order.id, event: allocated ? "ORDER_CONFIRMED" : "ORDER_ON_HOLD" });
    await audit(tx, {
      actor: PROVIDER_ACTOR,
      entityType: "order",
      entityId: order.id,
      action: allocated ? "PAYMENT_VERIFIED_ALLOCATED" : "PAYMENT_VERIFIED_ON_HOLD",
      after: { receiptId: receipt.id, attemptId: attempt.id, amountRwf: expected },
    });
    return allocated ? "APPLIED" : "ON_HOLD";
  });
}

export async function applyVerifiedFailure(
  attemptId: string,
  outcome: { failureCode: string; providerStatus: string },
): Promise<"FAILED" | "DUPLICATE" | "IGNORED_AFTER_SUCCESS"> {
  return transaction(async (tx) => {
    const { attempt, order, checkout } = await lockPaymentAggregate(tx, attemptId);
    if (attempt.state === "SUCCEEDED") {
      // Never downgrade a verified success because of an older or conflicting message (T05).
      await audit(tx, { actor: PROVIDER_ACTOR, entityType: "payment_attempt", entityId: attempt.id, action: "FAILURE_IGNORED_AFTER_SUCCESS" });
      return "IGNORED_AFTER_SUCCESS";
    }
    if (attempt.state === "FAILED") return "DUPLICATE";
    const at = now();
    await tx.paymentAttempt.update({
      where: { id: attempt.id },
      data: {
        state: "FAILED",
        failureCode: outcome.failureCode,
        providerStatus: outcome.providerStatus,
        verificationFlag: null,
        resolvedAt: at,
        checkedAt: at,
      },
    });
    await releaseIfActive(tx, attempt.id, order.id, "Verified payment failure");
    const receipts = await tx.paymentReceipt.count({ where: { orderId: order.id } });
    if (receipts === 0 && order.paymentState === "PENDING") {
      await tx.order.update({ where: { id: order.id }, data: { paymentState: "UNPAID", version: { increment: 1 } } });
      await syncFirstPartySlices(tx, order.id);
    }
    // Only a verified failure reopens the path to a new attempt, and only after a new review.
    if (checkout.state === "PAYMENT_PENDING") {
      await tx.checkout.update({ where: { id: checkout.id }, data: { state: "EDITING", currentQuoteId: null } });
    }
    await audit(tx, {
      actor: PROVIDER_ACTOR,
      entityType: "payment_attempt",
      entityId: attempt.id,
      action: "PAYMENT_FAILED",
      after: { failureCode: outcome.failureCode },
    });
    return "FAILED";
  });
}

/**
 * Reservation expiry while the payment is still unresolved: release the stock but
 * keep the payment unresolved (a timer never produces FAILED). Re-reads state under
 * locks so a concurrent success that already committed the reservation wins (T07).
 */
export async function releaseReservationStillUnresolved(attemptId: string): Promise<"RELEASED" | "NOOP"> {
  return transaction(async (tx) => {
    const { attempt, order } = await lockPaymentAggregate(tx, attemptId);
    const reservation = await lockReservationForAttempt(tx, attemptId);
    if (!reservation || reservation.state !== "ACTIVE") return "NOOP";
    if (attempt.state !== "CREATED" && attempt.state !== "PENDING") return "NOOP";
    await releaseReservation(tx, reservation.id, order.id, "EXPIRED", "Reservation expired while payment unresolved", { type: "SYSTEM", id: null });
    await tx.paymentAttempt.update({ where: { id: attempt.id }, data: { verificationFlag: "UNKNOWN" } });
    await audit(tx, { actor: { type: "SYSTEM", id: null }, entityType: "reservation", entityId: reservation.id, action: "RESERVATION_EXPIRED_PAYMENT_UNRESOLVED" });
    return "RELEASED";
  });
}

async function releaseIfActive(tx: Tx, attemptId: string, orderId: string, reason: string) {
  const reservation = await lockReservationForAttempt(tx, attemptId);
  if (reservation && reservation.state === "ACTIVE") {
    await releaseReservation(tx, reservation.id, orderId, "RELEASED", reason, PROVIDER_ACTOR);
  }
}

/**
 * The paid cart is converted and the same guest session immediately gets a cart back: the
 * lines Buy Now set aside (DR-099) when there are any, otherwise a new empty cart.
 */
async function convertCartAndOpenFresh(tx: Tx, cartId: string) {
  const cart = await tx.cart.findUniqueOrThrow({ where: { id: cartId }, include: { guestSession: true } });
  await tx.$queryRaw`SELECT id FROM commerce.guest_sessions WHERE id = ${cart.guestSessionId}::uuid FOR UPDATE`;
  if (cart.state === "ACTIVE") await tx.cart.update({ where: { id: cartId }, data: { state: "CONVERTED" } });
  const active = await tx.cart.findFirst({ where: { guestSessionId: cart.guestSessionId, state: "ACTIVE" } });
  if (active) return;
  const parked = await tx.cart.findFirst({ where: { guestSessionId: cart.guestSessionId, state: "PARKED" } });
  if (parked) {
    await tx.cart.update({ where: { id: parked.id }, data: { state: "ACTIVE", version: { increment: 1 } } });
    return;
  }
  await tx.cart.create({ data: { guestSessionId: cart.guestSessionId, expiresAt: cart.guestSession.expiresAt } });
}

async function closeCheckout(tx: Tx, checkoutId: string, state: string) {
  if (state !== "CONVERTED") await tx.checkout.update({ where: { id: checkoutId }, data: { state: "CONVERTED" } });
}
