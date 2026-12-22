import "server-only";
import { queueAlerts } from "@/modules/notifications/push";
import { transaction, type Tx } from "@/server/db";
import type { Order } from "@/generated/prisma/client";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { audit, type Actor } from "@/modules/audit/audit";
import { applyLotDelta } from "@/modules/inventory/stock";
import { lockReservationForAttempt, releaseReservation } from "@/modules/inventory/reservations";
import { openRefundCase } from "@/modules/refunds/cases";
import { addResidualOrShortfall } from "@/modules/refunds/obligations";
import { createNotificationIntent } from "@/modules/notifications/intents";
import { syncFirstPartySlices } from "@/modules/orders/vendor-orders";
import { lockFulfillmentsAndStops, lockOrderAggregate, lockReceipt, setCommandTimeouts } from "@/modules/shared/locks";
import { postDeliveryEarnings } from "@/modules/ledger/earnings";
import { can } from "@/modules/staff/capabilities";
import { validateRecipient } from "@/modules/checkout/checkout";
import { resolveOperations } from "@/modules/operations/operations";
import type { StaffIdentity } from "@/modules/staff/identity";
import {
  PRIMARY_FULFILLMENT_SEQUENCE,
  ensurePrimaryFulfillment,
  findPrimaryFulfillment,
  updatePrimaryFulfillment,
} from "./primary";

// Guarded order commands (A02/A03, DEL-08, POL-01, contract OrderCommand). Every command
// locks the order row, checks expectedVersion, re-validates payment/allocation/cancellation
// state and changes stock atomically with the state. CANCEL and HAND_OVER lock the SAME
// order row, so exactly one wins; the loser gets VERSION_CONFLICT (T09).

export type OrderCommand =
  | { action: "START_PREPARATION"; expectedVersion: number; reason: string }
  | { action: "ASSIGN_RIDER"; expectedVersion: number; reason: string; riderReference: string }
  | { action: "HAND_OVER"; expectedVersion: number; reason: string; riderReference: string; occurredAt: string }
  | { action: "CONFIRM_DELIVERY"; expectedVersion: number; reason: string; occurredAt: string; confirmationReference: string }
  | { action: "RECORD_FAILED_ATTEMPT"; expectedVersion: number; reason: string; occurredAt: string; custody: "RIDER" | "BEAUTYBOX" | "RECIPIENT" }
  | { action: "CANCEL"; expectedVersion: number; reason: string }
  | { action: "HOLD"; expectedVersion: number; reason: string }
  | { action: "DELETE_ORDER" | "RESTORE_ORDER"; expectedVersion: number; reason: string }
  | { action: "EDIT_RECIPIENT"; expectedVersion: number; reason: string; name: string; phone: string; email: string; landmark: string; instructions: string }
  | { action: "OVERRIDE_DELIVERY_FEE"; expectedVersion: number; reason: string; deliveryRwf: number };

const notAllowed = (message: string) => new DomainError("ACTION_NOT_ALLOWED", message);

function occurred(iso: string): Date {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) throw new DomainError("VALIDATION_ERROR", "Enter a valid date and time.", { fieldErrors: [{ field: "occurredAt", message: "Invalid time." }] });
  if (at.getTime() > now().getTime() + 5 * 60 * 1000) throw new DomainError("VALIDATION_ERROR", "The time cannot be in the future.", { fieldErrors: [{ field: "occurredAt", message: "Future time." }] });
  return at;
}

// Same lock order as payments (DR-011): checkout -> order -> vendor_orders (-> attempts in cancelOrder).
const lockOrder = lockOrderAggregate;

async function currentAllocations(tx: Tx, order: Order) {
  return tx.allocation.findMany({
    where: { orderLine: { orderId: order.id, snapshotRevision: order.snapshotRevision } },
    orderBy: { lotId: "asc" },
  });
}

/**
 * After a failed attempt with the goods back at BeautyBOX, the order is redelivered:
 * assign a rider again and record a new handover (no stock moves; it already left).
 */
async function awaitingRedelivery(tx: Tx, order: Order): Promise<boolean> {
  if (order.state !== "DISPATCHED") return false;
  const fulfillment = await findPrimaryFulfillment(tx, order.id);
  if (!fulfillment || (fulfillment.state !== "FAILED_ATTEMPT" && fulfillment.state !== "ASSIGNED")) return false;
  const last = await tx.deliveryAttempt.findFirst({ where: { orderId: order.id }, orderBy: { occurredAt: "desc" } });
  return last?.outcome === "FAILED" && last.goodsCustody === "BEAUTYBOX";
}

async function assertDispatchable(tx: Tx, order: Order) {
  // Only a verified-paid, fully allocated, uncancelled order may move toward the rider.
  // Callers check the order state they need; this re-checks money and stock.
  if (order.state === "CANCELLED") throw notAllowed("This order was cancelled. It cannot be prepared or handed over.");
  if (order.paymentState !== "PAID" && order.paymentState !== "PARTIALLY_REFUNDED") throw notAllowed("Payment is not verified for this order.");
  // A shop slice cancelled before pickup released its stock: its lines are not dispatched, so they
  // do not block the other shops' items (cancelVendorOrder, resolveStockHold).
  const cancelledSellers = (
    await tx.vendorOrder.findMany({
      where: { orderId: order.id, snapshotRevision: order.snapshotRevision, supersededAt: null, state: "CANCELLED_BEFORE_PICKUP" },
      select: { sellerId: true },
    })
  ).map((s) => s.sellerId);
  const lines = await tx.orderLine.findMany({
    where: {
      orderId: order.id,
      snapshotRevision: order.snapshotRevision,
      ...(cancelledSellers.length > 0 ? { variant: { product: { sellerId: { notIn: cancelledSellers } } } } : {}),
    },
  });
  const allocations = await currentAllocations(tx, order);
  for (const line of lines) {
    const allocated = allocations.filter((a) => a.orderLineId === line.id && a.state === "COMMITTED").reduce((n, a) => n + a.quantity, 0);
    if (allocated !== line.quantity) throw notAllowed("Stock is not fully allocated to this order.");
  }
}

export const capabilityFor = (action: OrderCommand["action"]): "orders.cancel" | "orders.delete" | "fulfillment.write" | "delivery.override" =>
  action === "DELETE_ORDER" || action === "RESTORE_ORDER" ? "orders.delete" : action === "CANCEL" ? "orders.cancel" : action === "OVERRIDE_DELIVERY_FEE" ? "delivery.override" : "fulfillment.write";

export async function applyOrderCommand(
  staff: StaffIdentity,
  orderId: string,
  command: OrderCommand,
  idempotencyKey: string,
  requestId: string | null,
): Promise<void> {
  if (!can(staff.role, capabilityFor(command.action))) throw new DomainError("FORBIDDEN", "Your role does not allow this action.");
  const reason = command.reason.trim();
  if (!reason) throw new DomainError("VALIDATION_ERROR", "Give a reason.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  const actor: Actor = { type: "STAFF", id: staff.staffId };

  await transaction(async (tx) => {
    // Delivery confirmation locks sellers for the earnings (R18): a stuck lock fails fast.
    if (command.action === "CONFIRM_DELIVERY") await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, { scope: `staff:${staff.staffId}:order-command:${orderId}`, key: idempotencyKey, requestHash: requestHash("orderCommand", command) });
    if (claim.kind === "REPLAY") return;
    const order = await lockOrder(tx, orderId);
    if (order.version !== command.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "This order changed since you opened it. Reload to see its current state.");
    }
    if (order.archivedAt && command.action !== "RESTORE_ORDER") throw notAllowed("Restore this order before making changes.");
    const at = now();
    const before = { state: order.state, paymentState: order.paymentState };
    let after: Record<string, unknown> = {};

    switch (command.action) {
      case "DELETE_ORDER": {
        if (!["DELIVERED", "CANCELLED"].includes(order.state)) throw notAllowed("Only delivered or cancelled orders can be removed from the queue.");
        const [attempts, cases, operations, refunds] = await Promise.all([
          tx.paymentAttempt.count({ where: { orderId: order.id, OR: [{ state: { in: ["CREATED", "PENDING"] } }, { verificationFlag: { not: null } }] } }),
          tx.refundCase.count({ where: { orderId: order.id, state: "OPEN" } }),
          tx.operation.count({ where: { orderId: order.id, state: "PENDING" } }),
          tx.refund.count({ where: { refundCase: { orderId: order.id }, OR: [{ state: { in: ["REQUESTED", "APPROVED", "QUEUED", "SUBMITTED", "PENDING"] } }, { verificationFlag: { not: null } }] } }),
        ]);
        if (attempts || cases || operations || refunds) throw notAllowed("Resolve outstanding payment, refund or customer requests before removing this order.");
        await tx.order.update({ where: { id: order.id }, data: { archivedAt: at, version: { increment: 1 } } });
        after = { archived: true };
        break;
      }
      case "RESTORE_ORDER": {
        if (!order.archivedAt) throw notAllowed("This order is not removed from the queue.");
        await tx.order.update({ where: { id: order.id }, data: { archivedAt: null, version: { increment: 1 } } });
        after = { archived: false };
        break;
      }
      case "EDIT_RECIPIENT": {
        if (!["AWAITING_PAYMENT", "PAID", "PREPARING", "ON_HOLD"].includes(order.state)) throw notAllowed("Recipient details cannot be changed after handover or cancellation.");
        const pending = await tx.paymentAttempt.count({ where: { orderId: order.id, state: { in: ["CREATED", "PENDING"] } } });
        if (pending) throw notAllowed("A payment is still being checked. Wait for its result before changing recipient details.");
        const recipient = validateRecipient(command);
        const checkout = await tx.checkout.findUniqueOrThrow({ where: { id: order.checkoutId } });
        if (checkout.state === "EDITING" || checkout.state === "REVIEWED") {
          await tx.deliveryQuote.updateMany({ where: { checkoutId: checkout.id, state: "VALID" }, data: { state: "SUPERSEDED" } });
          await tx.checkout.update({ where: { id: checkout.id }, data: { recipientName: recipient.name, recipientPhone: recipient.phone, recipientEmail: recipient.email, landmark: recipient.landmark, instructions: recipient.instructions, currentQuoteId: null, state: "EDITING", revision: { increment: 1 } } });
        }
        await tx.order.update({ where: { id: order.id }, data: { recipientName: recipient.name, recipientPhone: recipient.phone, recipientEmail: recipient.email, landmark: recipient.landmark, instructions: recipient.instructions, version: { increment: 1 } } });
        after = { recipientUpdated: true };
        break;
      }
      case "START_PREPARATION": {
        // Also resumes an order from hold once payment is verified and stock is fully
        // allocated again; a stock or payment hold stays blocked by assertDispatchable.
        if (order.state !== "PAID" && order.state !== "ON_HOLD") throw notAllowed("Only a paid order that is not yet in preparation can start preparation.");
        await assertDispatchable(tx, order);
        await tx.order.update({ where: { id: order.id }, data: { state: "PREPARING", holdReason: null, version: { increment: 1 } } });
        await ensurePrimaryFulfillment(tx, order.id);
        if (
          order.state === "ON_HOLD" &&
          order.holdReason === "STOCK_UNAVAILABLE"
        )
          await queueAlerts(tx, order.id, "CONFIRMED");
        after = { state: "PREPARING", resumedFromHold: order.state === "ON_HOLD" ? order.holdReason : undefined };
        break;
      }
      case "ASSIGN_RIDER": {
        if (order.state !== "PREPARING" && !(await awaitingRedelivery(tx, order))) throw notAllowed("Assign a rider once the order is in preparation.");
        const rider = command.riderReference.trim();
        if (!rider) throw new DomainError("VALIDATION_ERROR", "Enter the rider reference.");
        await updatePrimaryFulfillment(tx, order.id, { state: "ASSIGNED", riderReference: rider, assignedAt: at, version: { increment: 1 } });
        await tx.order.update({ where: { id: order.id }, data: { version: { increment: 1 } } });
        after = { riderReference: rider };
        break;
      }
      case "HAND_OVER": {
        // DR-011: trips and their pickup stops are locked before any stock (allocations, lots).
        await lockFulfillmentsAndStops(tx, order.id);
        const fulfillment = await findPrimaryFulfillment(tx, order.id);
        const rider = command.riderReference.trim();
        if (order.state === "DISPATCHED" && (await awaitingRedelivery(tx, order))) {
          // Redelivery after a failed attempt: same goods, already shipped from stock.
          if (order.paymentState !== "PAID" && order.paymentState !== "PARTIALLY_REFUNDED") throw notAllowed("Payment is not verified for this order (or it was refunded).");
          if (!fulfillment || fulfillment.state !== "ASSIGNED" || fulfillment.riderReference !== rider) throw notAllowed("Hand over only to the assigned rider.");
          await updatePrimaryFulfillment(tx, order.id, { state: "COLLECTED", collectedAt: occurred(command.occurredAt), version: { increment: 1 } });
          await tx.order.update({ where: { id: order.id }, data: { version: { increment: 1 } } });
          after = { redelivery: true, riderReference: rider };
          break;
        }
        if (order.state !== "PREPARING") throw notAllowed("Only an order in preparation can be handed to a rider.");
        await assertDispatchable(tx, order);
        if (!fulfillment || fulfillment.state !== "ASSIGNED" || fulfillment.riderReference !== rider) {
          throw notAllowed("Hand over only to the assigned rider.");
        }
        // DR-185: the rider must hold every shop's goods before the trip leaves. An order without
        // pickup stops (every Phase 1 order) has nothing to check here. A slice cancelled before
        // pickup is not dispatched, so its stop does not hold the trip back (see assertDispatchable).
        const stops = await tx.fulfillmentStop.findMany({
          where: { orderId: order.id, state: { not: "CANCELLED" }, vendorOrder: { state: { not: "CANCELLED_BEFORE_PICKUP" } } },
          select: { id: true, fulfillmentId: true, state: true, vendorOrder: { select: { id: true, sellerId: true, sellerType: true, state: true } } },
        });
        const onTrip = stops.filter((stop) => stop.fulfillmentId === fulfillment.id);
        if (onTrip.some((stop) => stop.vendorOrder.sellerType === "THIRD_PARTY" && stop.state !== "COLLECTED")) {
          throw notAllowed("The rider has not collected every shop's items yet. Confirm each pickup first.");
        }
        // Goods split onto another trip (SPLIT_OVERRIDE) are not in this bag: their stock stays committed.
        const elsewhere = stops.filter((stop) => stop.fulfillmentId !== fulfillment.id).map((stop) => stop.vendorOrder.sellerId);
        const notInBag = new Set(
          elsewhere.length === 0
            ? []
            : (
                await tx.orderLine.findMany({
                  where: { orderId: order.id, snapshotRevision: order.snapshotRevision, variant: { product: { sellerId: { in: elsewhere } } } },
                  select: { id: true },
                })
              ).map((line) => line.id),
        );
        const collectedAt = occurred(command.occurredAt);
        // Shipment reduces on-hand and committed together (CAT-06).
        for (const allocation of await currentAllocations(tx, order)) {
          if (allocation.state !== "COMMITTED" || notInBag.has(allocation.orderLineId)) continue;
          await applyLotDelta(tx, allocation.lotId, { onHand: -allocation.quantity, reserved: 0, committed: -allocation.quantity }, {
            type: "SHIP",
            reason: `Handed to rider ${rider}`,
            actor,
            orderId: order.id,
          });
          await tx.allocation.update({ where: { id: allocation.id }, data: { state: "SHIPPED" } });
        }
        // The shops' collected goods are now on their way; BeautyBOX's own goods are collected with
        // this handover (their slice follows the order, DR-156).
        const inTransit = onTrip.filter((stop) => stop.vendorOrder.sellerType === "THIRD_PARTY" && stop.vendorOrder.state === "PICKED_UP");
        if (inTransit.length > 0) {
          await tx.vendorOrder.updateMany({
            where: { id: { in: inTransit.map((stop) => stop.vendorOrder.id) } },
            data: { state: "IN_TRANSIT", version: { increment: 1 }, updatedAt: at },
          });
        }
        const ownStops = onTrip.filter((stop) => stop.vendorOrder.sellerType === "FIRST_PARTY" && stop.state !== "COLLECTED");
        if (ownStops.length > 0) {
          await tx.fulfillmentStop.updateMany({
            where: { id: { in: ownStops.map((stop) => stop.id) } },
            data: { state: "COLLECTED", collectedAt, collectedByActorType: "STAFF", collectedByActorId: staff.staffId, version: { increment: 1 }, updatedAt: at },
          });
        }
        await updatePrimaryFulfillment(tx, order.id, { state: "COLLECTED", collectedAt, version: { increment: 1 } });
        await tx.order.update({ where: { id: order.id }, data: { state: "DISPATCHED", version: { increment: 1 } } });
        await createNotificationIntent(tx, { orderId: order.id, event: "ORDER_DISPATCHED" });
        await queueAlerts(tx, order.id, "DISPATCHED");
        // Handover won: a customer cancellation request still waiting is declined and
        // support follows up under the returns policy (decisions addendum 5).
        const declined = await resolveOperations(tx, { orderId: order.id, type: "CANCELLATION_REQUEST" }, "FAILED", "The order had already been handed to our delivery partner. Support will contact you.");
        after = { state: "DISPATCHED", riderReference: rider, ...(declined ? { cancellationRequestDeclined: true } : {}) };
        break;
      }
      case "CONFIRM_DELIVERY": {
        if (order.state !== "DISPATCHED") throw notAllowed("Only a dispatched order can be marked delivered.");
        if (await awaitingRedelivery(tx, order)) {
          throw notAllowed("The goods are back at BeautyBOX after a failed attempt. Assign a rider and record a new handover first.");
        }
        // DR-011: trips and stops before the sellers that the earnings lock.
        await lockFulfillmentsAndStops(tx, order.id);
        const deliveredAt = occurred(command.occurredAt);
        // The server clock, never occurredAt: the payout hold runs from this moment.
        const confirmedAt = now();
        await tx.deliveryAttempt.create({ data: { orderId: order.id, outcome: "DELIVERED", reason: command.confirmationReference.trim() || null, recordedByStaffId: staff.staffId, occurredAt: deliveredAt } });
        // A delivered trip is no longer held at the hub (DR-174).
        await updatePrimaryFulfillment(tx, order.id, { state: "DELIVERED", deliveredAt, deliveredConfirmedAt: confirmedAt, heldAtHub: false, version: { increment: 1 } });
        await tx.order.update({ where: { id: order.id }, data: { state: "DELIVERED", version: { increment: 1 } } });
        await syncFirstPartySlices(tx, order.id);
        // Third-party slices with the rider (PICKED_UP or IN_TRANSIT) are marked DELIVERED and earn
        // their seller net once (`earning:{slice}`), held from confirmedAt (locks sellers, DR-011).
        const earnings = await postDeliveryEarnings(tx, order.id, confirmedAt);
        await queueAlerts(tx, order.id, "DELIVERED");
        after = { state: "DELIVERED", ...(earnings ? { sellerEarnings: earnings } : {}) };
        break;
      }
      case "RECORD_FAILED_ATTEMPT": {
        if (order.state !== "DISPATCHED") throw notAllowed("Record failed attempts for dispatched orders.");
        const when = occurred(command.occurredAt);
        const attempt = await tx.deliveryAttempt.create({ data: { orderId: order.id, outcome: "FAILED", reason, goodsCustody: command.custody, recordedByStaffId: staff.staffId, occurredAt: when } });
        await updatePrimaryFulfillment(tx, order.id, { state: "FAILED_ATTEMPT", version: { increment: 1 } });
        await tx.order.update({ where: { id: order.id }, data: { version: { increment: 1 } } });
        await createNotificationIntent(tx, { orderId: order.id, event: "DELIVERY_PROBLEM", intentKey: attempt.id });
        after = { delivery: "FAILED_ATTEMPT", custody: command.custody };
        break;
      }
      case "CANCEL": {
        after = await cancelOrder(tx, order, reason, actor);
        break;
      }
      case "HOLD": {
        if (order.state !== "PAID" && order.state !== "PREPARING") throw notAllowed("Only paid orders that are not yet dispatched can be put on hold.");
        await tx.order.update({ where: { id: order.id }, data: { state: "ON_HOLD", holdReason: "MANUAL", version: { increment: 1 } } });
        after = { state: "ON_HOLD", holdReason: "MANUAL" };
        break;
      }
      case "OVERRIDE_DELIVERY_FEE": {
        // A delivery-fee correction before any money is collected: operations
        // sets the fee for a staff-reviewed destination (beyond the 20 km band)
        // or fixes a quoted fee. The live quote is superseded so a later payment
        // starts from the same fee, and the order snapshot follows it.
        if (order.state !== "AWAITING_PAYMENT") {
          throw notAllowed("Only an order awaiting payment can have its delivery fee overridden.");
        }
        const attempts = await tx.paymentAttempt.findMany({ where: { orderId: order.id } });
        if (attempts.some((a) => a.state === "CREATED" || a.state === "PENDING")) {
          throw notAllowed("A payment for this order is still being checked. Do not change the fee.");
        }
        const receipts = await tx.paymentReceipt.count({ where: { orderId: order.id } });
        if (receipts > 0) throw notAllowed("This order already has a verified payment.");
        if (
          !Number.isSafeInteger(command.deliveryRwf) ||
          command.deliveryRwf < 1 ||
          command.deliveryRwf > 1_000_000
        ) {
          throw new DomainError(
            "VALIDATION_ERROR",
            "Enter a whole delivery fee in RWF (1 to 1,000,000).",
            { fieldErrors: [{ field: "deliveryRwf", message: "Enter a whole delivery fee in RWF (1 to 1,000,000)." }] },
          );
        }
        const nextDeliveryRwf = BigInt(command.deliveryRwf);
        const nextTotalRwf = order.productsRwf + nextDeliveryRwf;
        if (nextTotalRwf > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new RangeError("delivery fee exceeds safe integer range");
        }

        const checkout = await tx.checkout.findUnique({ where: { id: order.checkoutId } });
        if (!checkout) throw notFound();
        await tx.deliveryQuote.updateMany({
          where: { checkoutId: checkout.id, state: "VALID" },
          data: { state: "SUPERSEDED" },
        });
        const current = checkout.currentQuoteId
          ? await tx.deliveryQuote.findUnique({ where: { id: checkout.currentQuoteId } })
          : null;
        if (current) {
          const replacement = await tx.deliveryQuote.create({
            data: {
              checkoutId: current.checkoutId,
              checkoutRevision: current.checkoutRevision,
              basketFingerprint: current.basketFingerprint,
              originLocationId: current.originLocationId,
              originVersion: current.originVersion,
              originLat: current.originLat,
              originLng: current.originLng,
              destinationLat: current.destinationLat,
              destinationLng: current.destinationLng,
              distanceMetres: current.distanceMetres,
              amountRwf: nextDeliveryRwf,
              tariffId: current.tariffId,
              tariffVersion: current.tariffVersion,
              routeProvider: current.routeProvider,
              providerEvidenceRef: current.providerEvidenceRef,
              validUntil: current.validUntil,
              createdAt: now(),
            },
          });
          await tx.checkout.update({
            where: { id: checkout.id },
            data: { currentQuoteId: replacement.id },
          });
        }
        await tx.order.update({
          where: { id: order.id },
          data: { deliveryRwf: nextDeliveryRwf, totalRwf: nextTotalRwf, isDeliveryOverridden: true, version: { increment: 1 } },
        });
        after = { deliveryRwf: command.deliveryRwf, totalRwf: Number(nextTotalRwf) };
        break;
      }
    }

    // Every command that changed order.state (including cancelOrder) is mirrored here.
    await syncFirstPartySlices(tx, order.id);
    await audit(tx, { actor, entityType: "order", entityId: order.id, action: `ORDER_${command.action}`, before, after, reason, requestId });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "order", resourceId: order.id, responseStatus: 200 });
  });
}

/**
 * Pre-handover cancellation (POL-01). Releases reserved or committed stock (not on-hand),
 * keeps every receipt, and opens a refund case for collected money. An unresolved payment
 * keeps reconciling; a later success follows the refund path (AT11). After handover the
 * order cannot be cancelled here: support reviews the case.
 */
export async function cancelOrder(tx: Tx, order: Order, reason: string, actor: Actor): Promise<Record<string, unknown>> {
  if (order.state === "CANCELLED") throw notAllowed("This order is already cancelled.");
  if (order.state === "DISPATCHED" || order.state === "DELIVERED") {
    throw notAllowed("This order has already been handed to the rider. Handle it through the returns process.");
  }
  // DR-011: fulfillments come before payment attempts, receipts and refund cases.
  await tx.fulfillment.updateMany({ where: { orderId: order.id, sequence: PRIMARY_FULFILLMENT_SEQUENCE }, data: { state: "UNASSIGNED", riderReference: null } });
  // Active reservation of an unresolved attempt: release it (the payment keeps reconciling).
  const attempts = await tx.paymentAttempt.findMany({ where: { orderId: order.id } });
  for (const attempt of attempts) {
    await tx.$queryRaw`SELECT id FROM commerce.payment_attempts WHERE id = ${attempt.id}::uuid FOR UPDATE`;
    const reservation = await lockReservationForAttempt(tx, attempt.id);
    if (reservation?.state === "ACTIVE") {
      await releaseReservation(tx, reservation.id, order.id, "RELEASED", "Order cancelled before payment was verified", actor);
    }
  }
  // Committed stock of a paid order returns to availability.
  for (const allocation of await currentAllocations(tx, order)) {
    if (allocation.state !== "COMMITTED") continue;
    await applyLotDelta(tx, allocation.lotId, { onHand: 0, reserved: 0, committed: -allocation.quantity }, {
      type: "UNCOMMIT",
      reason: "Order cancelled before handover",
      actor,
      orderId: order.id,
    });
    await tx.allocation.update({ where: { id: allocation.id }, data: { state: "RELEASED" } });
    // Nothing was sold: the consignment amount for these units is no longer owed. A
    // settled obligation cannot exist here (settlement requires a handover).
    await tx.supplierObligation.updateMany({
      where: { allocationId: allocation.id, settlementState: { in: ["OPEN", "UNVALUED"] } },
      data: { settlementState: "VOID", version: { increment: 1 } },
    });
  }
  const applied = await tx.paymentReceipt.findMany({ where: { orderId: order.id, disposition: "APPLIED" }, orderBy: [{ verifiedAt: "asc" }, { id: "asc" }] });
  const cases: { receiptId: string; caseId: string | null }[] = [];
  for (const receipt of applied) {
    // The receipt before its refund case (DR-011).
    await lockReceipt(tx, receipt.id);
    cases.push({ receiptId: receipt.id, caseId: await openRefundCase(tx, { orderId: order.id, receiptId: receipt.id, source: "CANCELLATION", reason: `Cancelled before dispatch: ${reason}` }) });
  }
  const unresolved = attempts.some((a) => a.state === "CREATED" || a.state === "PENDING");
  await tx.order.update({
    where: { id: order.id },
    data: { state: "CANCELLED", cancelledAt: now(), cancellationReason: reason, holdReason: null, version: { increment: 1 } },
  });
  await queueAlerts(tx, order.id, "CANCELLED");
  // The customer cannot pay this checkout any more; their cart stays editable.
  await tx.checkout.updateMany({ where: { id: order.checkoutId, state: { in: ["EDITING", "REVIEWED", "PAYMENT_PENDING"] } }, data: { state: "EXPIRED" } });
  // A receipt that already owes specific amounts (a cancelled slice, M3a) follows the obligation
  // rule, so the rest of the order must be owed too: record only the incremental residual
  // (FULL_CANCEL), or a platform shortfall when goodwill used the headroom. After the order is
  // CANCELLED and after the fulfillment row (DR-011: fulfillments before receipts and cases, so the
  // fulfillment is written first, above), in
  // this transaction: a residual deferred by an in-flight goodwill refund resumes
  // only for a cancelled order. A receipt without obligations keeps today's case rule. An order
  // has at most one APPLIED receipt (a later collection is an OVERPAYMENT), so the key is per order.
  for (const { receiptId, caseId } of cases) {
    if (!caseId || (await tx.refundObligation.count({ where: { receiptId } })) === 0) continue;
    await addResidualOrShortfall(tx, { caseId, orderId: order.id, receiptId, source: "FULL_CANCEL", dedupeKey: `full-cancel:${order.id}` });
  }
  await resolveOperations(tx, { orderId: order.id, type: "CANCELLATION_REQUEST" }, "SUCCEEDED", unresolved ? "Your order is cancelled. We are still checking the payment and will help with any refund needed." : applied.length > 0 ? "Your order is cancelled. A refund of your payment is being arranged." : "Your order is cancelled.");
  return { state: "CANCELLED", refundCases: applied.length, paymentStillReconciling: unresolved };
}
