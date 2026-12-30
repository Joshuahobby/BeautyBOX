import "server-only";
import { queueAlerts } from "@/modules/notifications/push";
import { transaction, type Tx } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { audit, type Actor } from "@/modules/audit/audit";
import { kigaliToday, currentSettings } from "@/modules/settings/settings";
import { commitReservation, lockReservationForAttempt, reallocateAndCommit, releaseReservation } from "@/modules/inventory/reservations";
import { WITHOUT_PERSONAL_DETAILS } from "@/modules/checkout/invalidation";
import { openRefundCase } from "@/modules/refunds/cases";
import { createNotificationIntent } from "@/modules/notifications/intents";
import { startVendorOrderSla } from "@/modules/orders/sla";
import { holdStoppedShopSlices } from "@/modules/orders/stopped-shops";
import { lockVendorOrders, openThirdPartySlices, syncFirstPartySlices } from "@/modules/orders/vendor-orders";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { ensureStopsForOrder } from "@/modules/fulfillment/stops";
import { lockFulfillmentsAndStops, setCommandTimeouts } from "@/modules/shared/locks";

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

/**
 * Lock order (DR-011): checkout -> order -> vendor_orders (-> fulfillments -> fulfillment_stops)
 * -> attempt (-> reservation -> lots), as in start-payment. A payment that is applied to an order
 * with a marketplace shop's slice ends with the shops of those slices, shared (settleShopSlices).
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
 *   PAID_PENDING_ACCEPT and its acceptance clock starts at `paidAt` (openThirdPartySlices with
 *   startVendorOrderSla, DR-175): the slice gets its cancel deadline, twice
 *   settings.vendorAcceptSlaMinutes in the shop's open minutes, its first SLA check
 *   (VENDOR_ORDER_SLA_CHECK, entity = the slice, due at the reminder, half the acceptance time in
 *   open minutes) and its "new paid order" seller notice (VENDOR_ORDER_PAID) with its send jobs;
 * - the order gets its primary rider trip and one pickup stop per live slice, a shop's stop with
 *   its rider pickup code (ensureStopsForOrder).
 * The check and the notice are queued by startVendorOrderSla only, never here as well. Every write
 * is keyed on the slice, so running it again adds nothing. Returns the opened slice ids.
 *
 * The caller must have set the command timeouts (setCommandTimeouts) and hold the order, its
 * slices, its trips and its stops, locked in DR-011 order before any later lock.
 *
 * It does not look at the shops. A verified payment goes through settleShopSlices, which first
 * takes out the slices of shops that stopped taking orders.
 */
export async function openPaidShopSlices(tx: Tx, orderId: string, paidAt: Date): Promise<string[]> {
  const opened = await openThirdPartySlices(tx, orderId, paidAt, startVendorOrderSla);
  if (opened.length === 0) return [];
  const fulfillment = await ensurePrimaryFulfillment(tx, orderId);
  await ensureStopsForOrder(tx, orderId, fulfillment.id);
  return opened.map((slice) => slice.id);
}

/**
 * The marketplace shops' slices of an order whose payment has just been applied and whose stock is
 * fully allocated (DR-219). A shop that was closed, suspended or paused before this payment was
 * confirmed does not get its slice: it is put on hold and cancelled at once by a job
 * (holdStoppedShopSlices), so its stock goes back and its refund is owed. Every other shop's slice
 * opens as before (openPaidShopSlices).
 *
 * The shops are read under a shared seller lock, the last lock of DR-011: call this after every
 * other lock of the payment (the receipt, the checkout, the cart and the guest session). A shop
 * changes its standing under the same lock, so this either sees the change or the change waits
 * until the payment has committed and then finds a paid order in flight.
 *
 * `nothingLeft`: every item of the order is on hold with a shop that stopped, so the whole order is
 * about to be cancelled and the shopper is not told it is confirmed.
 */
async function settleShopSlices(tx: Tx, orderId: string, paidAt: Date): Promise<{ held: string[]; nothingLeft: boolean }> {
  const held = await holdStoppedShopSlices(tx, orderId, paidAt);
  await openPaidShopSlices(tx, orderId, paidAt);
  if (held.length === 0) return { held, nothingLeft: false };
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { snapshotRevision: true } });
  const going = await tx.vendorOrder.count({
    where: { orderId, snapshotRevision: order.snapshotRevision, supersededAt: null, id: { notIn: held }, state: { not: "CANCELLED_BEFORE_PICKUP" } },
  });
  return { held, nothingLeft: going === 0 };
}

export async function applyVerifiedSuccess(attemptId: string, outcome: VerifiedSuccess): Promise<SuccessResult> {
  return transaction(async (tx) => {
    // An order with a marketplace shop's slice plans rider stops below, which needs the command
    // timeouts and the trip and stop locks. A plain read decides it: slices never change seller,
    // and an order of BeautyBOX's own goods only keeps the Phase 1 locks and no timeouts. Only the
    // slices still in force count: an order retried with BeautyBOX's own goods alone has only
    // superseded shop slices left, which are never opened and need no stops.
    const shopSlices = await tx.vendorOrder.count({
      where: { sellerType: "THIRD_PARTY", supersededAt: null, order: { attempts: { some: { id: attemptId } } } },
    });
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
    // The shops' slices open only when every unit is allocated. On a stock hold they stay
    // AWAITING_PAYMENT, with no deadline, stop, SLA check or notice, until the hold is resolved.
    // Either way a shop that had stopped taking orders does not keep its slice: it is held and
    // cancelled (DR-219), so resolving a stock hold never opens it.
    // Here, after every other lock of the payment: this step locks the shops (DR-011, DR-219).
    // What follows only adds rows of this order.
    const shops = shopSlices === 0
      ? { held: [], nothingLeft: false }
      : allocated
        ? await settleShopSlices(tx, order.id, at)
        : { held: await holdStoppedShopSlices(tx, order.id, at), nothingLeft: false };
    // An order whose every item is with a shop that stopped is about to be cancelled: the shopper
    // hears that the payment arrived and that we will be in touch, not that the order is confirmed.
    const confirmed = allocated && !shops.nothingLeft;
    if (confirmed) await queueAlerts(tx, order.id, "PAYMENT", "CONFIRMED");
    else await queueAlerts(tx, order.id, "PAYMENT");
    await createNotificationIntent(tx, { orderId: order.id, event: confirmed ? "ORDER_CONFIRMED" : "ORDER_ON_HOLD" });
    await audit(tx, {
      actor: PROVIDER_ACTOR,
      entityType: "order",
      entityId: order.id,
      action: allocated ? "PAYMENT_VERIFIED_ALLOCATED" : "PAYMENT_VERIFIED_ON_HOLD",
      after: { receiptId: receipt.id, attemptId: attempt.id, amountRwf: expected, ...(shops.held.length > 0 ? { heldVendorOrderIds: shops.held } : {}) },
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
    // Whoever started the payment may have left their account in that browser since: the checkout then opens
    // without their details, for the next person. The order keeps them.
    if (checkout.state === "PAYMENT_PENDING") {
      await tx.checkout.update({
        where: { id: checkout.id },
        data: order.guestAccessRevokedAt ? WITHOUT_PERSONAL_DETAILS : { state: "EDITING", currentQuoteId: null },
      });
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
