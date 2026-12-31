import "server-only";
import { queueAlerts } from "@/modules/notifications/push";
import { transaction, type Tx } from "@/server/db";
import type { Allocation, Fulfillment, FulfillmentStopState, Order, OrderLine, SellerType, VendorOrderState } from "@/generated/prisma/client";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { audit, type Actor } from "@/modules/audit/audit";
import { applyLotDelta } from "@/modules/inventory/stock";
import { lockReservationForAttempt, releaseReservation } from "@/modules/inventory/reservations";
import { openRefundCase } from "@/modules/refunds/cases";
import { OPEN_RETURN_REQUEST_STATES } from "@/modules/returns/policy";
import { addResidualOrShortfall } from "@/modules/refunds/obligations";
import { createNotificationIntent } from "@/modules/notifications/intents";
import { endShopSlicesWithOrder, syncFirstPartySlices } from "@/modules/orders/vendor-orders";
import { lockFulfillmentsAndStops, lockOrderAggregate, lockReceipt, setCommandTimeouts } from "@/modules/shared/locks";
import { postDeliveryEarnings } from "@/modules/ledger/earnings";
import { can } from "@/modules/staff/capabilities";
import { validateRecipient } from "@/modules/checkout/checkout";
import { resolveOperations } from "@/modules/operations/operations";
import type { StaffIdentity } from "@/modules/staff/identity";
import { PRIMARY_FULFILLMENT_SEQUENCE, ensurePrimaryFulfillment } from "./primary";

// Guarded order commands (A02/A03, DEL-08, POL-01, contract OrderCommand). Every command
// locks the order row, checks expectedVersion, re-validates payment/allocation/cancellation
// state and changes stock atomically with the state. CANCEL and HAND_OVER lock the SAME
// order row, so exactly one wins; the loser gets VERSION_CONFLICT (T09).
//
// Rider trips (Phase 2 M3b-1, DR-185). An order has one rider trip (commerce.fulfillments,
// sequence 1) unless Operations split it (SPLIT_OVERRIDE). ASSIGN_RIDER, HAND_OVER,
// CONFIRM_DELIVERY and RECORD_FAILED_ATTEMPT act on one trip: the one named by fulfillmentId, else
// the first trip, which is what every Phase 1 caller means. Each trip leaves, fails and is
// delivered on its own: its handover ships only its own goods, its delivery earns only for its own
// shops, and the order is DELIVERED once every trip that carries goods is.

export type OrderCommand =
  | { action: "START_PREPARATION"; expectedVersion: number; reason: string }
  | { action: "ASSIGN_RIDER"; expectedVersion: number; reason: string; riderReference: string; fulfillmentId?: string }
  | { action: "HAND_OVER"; expectedVersion: number; reason: string; riderReference: string; occurredAt: string; fulfillmentId?: string }
  | { action: "CONFIRM_DELIVERY"; expectedVersion: number; reason: string; occurredAt: string; confirmationReference: string; fulfillmentId?: string }
  | { action: "RECORD_FAILED_ATTEMPT"; expectedVersion: number; reason: string; occurredAt: string; custody: "RIDER" | "BEAUTYBOX" | "RECIPIENT"; fulfillmentId?: string }
  | { action: "CANCEL"; expectedVersion: number; reason: string }
  | { action: "HOLD"; expectedVersion: number; reason: string }
  | { action: "DELETE_ORDER" | "RESTORE_ORDER"; expectedVersion: number; reason: string }
  | { action: "EDIT_RECIPIENT"; expectedVersion: number; reason: string; name: string; phone: string; email: string; landmark: string; instructions: string }
  | { action: "OVERRIDE_DELIVERY_FEE"; expectedVersion: number; reason: string; deliveryRwf: number };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notAllowed = (message: string) => new DomainError("ACTION_NOT_ALLOWED", message);
const noTrip = () => notAllowed("No rider trip is planned for this order yet.");
const notOut = () => notAllowed("This trip is not out for delivery.");

/**
 * Commands that lock rider trips, stock, receipts or sellers set the 5s lock and 15s statement
 * timeouts at the start of their transaction (DR-011), so a stuck lock fails fast instead of queueing.
 */
const TIMED_ACTIONS: ReadonlySet<OrderCommand["action"]> = new Set(["ASSIGN_RIDER", "HAND_OVER", "CONFIRM_DELIVERY", "RECORD_FAILED_ATTEMPT", "CANCEL"]);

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

const paymentVerified = (order: Order) => order.paymentState === "PAID" || order.paymentState === "PARTIALLY_REFUNDED";

type LiveSlice = { id: string; sellerId: string; sellerType: SellerType; state: VendorOrderState };
type TripStop = { id: string; fulfillmentId: string; vendorOrderId: string; state: FulfillmentStopState; slice: LiveSlice };

/** The rider trip a command acts on, with what the order's trips carry. Read after the trips and stops are locked. */
type TripPlan = {
  /** The named trip, else the first trip. Null only when no trip was named and the order has none yet. */
  trip: Fulfillment | null;
  /** The live slices of the order's current revision (not cancelled before pickup). */
  slices: LiveSlice[];
  /** The pickup stops still to be served: not cancelled, on a live slice. */
  stops: TripStop[];
  /** Those of them on the trip. */
  onTrip: TripStop[];
  /** The trips that carry goods: each trip with a stop to serve, and the first trip for goods without a stop. */
  activeTrips: Fulfillment[];
  /** Whether the trip is one of them. */
  carries: boolean;
  /** More than one fulfillment row exists on the order (even if a split trip later emptied). */
  multiTrip: boolean;
  /** More than one trip carries goods (SPLIT_OVERRIDE): each then leaves and is delivered on its own. */
  split: boolean;
  /** An order without pickup stops, acted on through its first trip: exactly the Phase 1 rules. */
  legacy: boolean;
  /**
   * The slices that ride the trip. Undefined when the order has no pickup stops: every slice then
   * rides its one trip, as in Phase 1. With stops, a live slice that has none rides the first trip.
   */
  sliceIds: string[] | undefined;
};

/**
 * Finds the trip a command names and works out what each trip of the order carries. A fulfillmentId
 * that is not a trip of this order answers NOT_FOUND, so nothing is revealed about other orders.
 * Call it after lockFulfillmentsAndStops.
 */
async function planTrip(tx: Tx, order: Order, fulfillmentId: string | undefined): Promise<TripPlan> {
  if (fulfillmentId !== undefined && !UUID.test(fulfillmentId)) throw notFound();
  const trips = await tx.fulfillment.findMany({ where: { orderId: order.id }, orderBy: { sequence: "asc" } });
  const primary = trips.find((t) => t.sequence === PRIMARY_FULFILLMENT_SEQUENCE) ?? null;
  const trip = fulfillmentId === undefined ? primary : (trips.find((t) => t.id === fulfillmentId) ?? null);
  if (fulfillmentId !== undefined && !trip) throw notFound();

  const slices: LiveSlice[] = await tx.vendorOrder.findMany({
    where: { orderId: order.id, snapshotRevision: order.snapshotRevision, supersededAt: null, state: { not: "CANCELLED_BEFORE_PICKUP" } },
    orderBy: { id: "asc" },
    select: { id: true, sellerId: true, sellerType: true, state: true },
  });
  const live = new Map(slices.map((slice) => [slice.id, slice]));
  const stops: TripStop[] = (
    await tx.fulfillmentStop.findMany({
      where: { orderId: order.id, state: { not: "CANCELLED" } },
      orderBy: { id: "asc" },
      select: { id: true, fulfillmentId: true, vendorOrderId: true, state: true },
    })
  ).flatMap((stop) => {
    const slice = live.get(stop.vendorOrderId);
    return slice ? [{ ...stop, slice }] : [];
  });
  const planned = new Set(stops.map((stop) => stop.vendorOrderId));
  const unplanned = slices.filter((slice) => !planned.has(slice.id));
  const carrying = new Set(stops.map((stop) => stop.fulfillmentId));
  if (primary && (stops.length === 0 || unplanned.length > 0)) carrying.add(primary.id);
  const activeTrips = trips.filter((t) => carrying.has(t.id));
  const onTrip = trip ? stops.filter((stop) => stop.fulfillmentId === trip.id) : [];
  return {
    trip,
    slices,
    stops,
    onTrip,
    activeTrips,
    carries: trip !== null && carrying.has(trip.id),
    multiTrip: trips.length > 1,
    split: activeTrips.length > 1,
    legacy: stops.length === 0 && (trip === null || trip.sequence === PRIMARY_FULFILLMENT_SEQUENCE),
    sliceIds:
      stops.length === 0
        ? undefined
        : [...onTrip.map((stop) => stop.vendorOrderId), ...(trip?.sequence === PRIMARY_FULFILLMENT_SEQUENCE ? unplanned.map((slice) => slice.id) : [])],
  };
}

/**
 * Whether every rider trip that still carries goods has been delivered, by the rule
 * CONFIRM_DELIVERY uses for the order. False when no trip carries anything. A slice cancelled on
 * an order whose other trips are already delivered asks this (orders/slice-commands.ts). Call it
 * with the order locked and its trips and stops locked (lockFulfillmentsAndStops).
 */
export async function everyActiveTripDelivered(tx: Tx, order: Order): Promise<boolean> {
  const { activeTrips } = await planTrip(tx, order, undefined);
  return activeTrips.length > 0 && activeTrips.every((trip) => trip.state === "DELIVERED");
}

/**
 * Who held the goods after the trip's latest failed attempt. A delivery attempt row carries no
 * trip, so on a split order this is read from the order's audit trail: RECORD_FAILED_ATTEMPT
 * writes the trip and the custody there. Null when the trip has no failed attempt on record.
 */
async function lastFailedCustody(tx: Tx, orderId: string, fulfillmentId: string): Promise<string | null> {
  const events = await tx.auditEvent.findMany({
    where: { entityType: "order", entityId: orderId, action: "ORDER_RECORD_FAILED_ATTEMPT" },
    orderBy: { occurredAt: "desc" },
    select: { afterSummary: true },
  });
  for (const event of events) {
    const after = event.afterSummary as { fulfillmentId?: unknown; custody?: unknown } | null;
    if (after?.fulfillmentId === fulfillmentId) return typeof after.custody === "string" ? after.custody : null;
  }
  return null;
}

/**
 * After a failed attempt with the goods back at BeautyBOX, the trip is redelivered: assign a rider
 * again and record a new handover (no stock moves; it already left).
 */
async function awaitingRedelivery(tx: Tx, order: Order, plan: TripPlan): Promise<boolean> {
  const trip = plan.trip;
  if (order.state !== "DISPATCHED" || !trip || !plan.carries || trip.collectedAt === null) return false;
  if (trip.state !== "FAILED_ATTEMPT" && trip.state !== "ASSIGNED") return false;
  if (!plan.multiTrip) {
    // One trip carries the whole order: its latest delivery attempt is the trip's.
    const last = await tx.deliveryAttempt.findFirst({ where: { orderId: order.id }, orderBy: { occurredAt: "desc" } });
    return last?.outcome === "FAILED" && last.goodsCustody === "BEAUTYBOX";
  }
  // A rider is assigned to a trip that already left only when its goods came back to BeautyBOX.
  if (trip.state === "ASSIGNED") return true;
  return (await lastFailedCustody(tx, order.id, trip.id)) === "BEAUTYBOX";
}

function assertPaidAndLive(order: Order): void {
  // Only a verified-paid, uncancelled order may move toward the rider.
  if (order.state === "CANCELLED") throw notAllowed("This order was cancelled. It cannot be prepared or handed over.");
  if (!paymentVerified(order)) throw notAllowed("Payment is not verified for this order.");
}

/**
 * The order lines that go to the rider. With `sellerIds` (a trip of an order with pickup stops):
 * the lines of exactly those shops. Without (an order with no stops): every line, except those of a
 * shop slice cancelled before pickup, whose stock was released and is not dispatched
 * (cancelVendorOrder, resolveStockHold).
 */
async function dispatchLines(tx: Tx, order: Order, sellerIds?: string[]): Promise<OrderLine[]> {
  if (sellerIds !== undefined) {
    if (sellerIds.length === 0) return [];
    return tx.orderLine.findMany({
      where: { orderId: order.id, snapshotRevision: order.snapshotRevision, variant: { product: { sellerId: { in: sellerIds } } } },
    });
  }
  const cancelledSellers = (
    await tx.vendorOrder.findMany({
      where: { orderId: order.id, snapshotRevision: order.snapshotRevision, supersededAt: null, state: "CANCELLED_BEFORE_PICKUP" },
      select: { sellerId: true },
    })
  ).map((s) => s.sellerId);
  return tx.orderLine.findMany({
    where: {
      orderId: order.id,
      snapshotRevision: order.snapshotRevision,
      ...(cancelledSellers.length > 0 ? { variant: { product: { sellerId: { notIn: cancelledSellers } } } } : {}),
    },
  });
}

function assertFullyCommitted(lines: OrderLine[], allocations: Allocation[]): void {
  for (const line of lines) {
    const allocated = allocations.filter((a) => a.orderLineId === line.id && a.state === "COMMITTED").reduce((n, a) => n + a.quantity, 0);
    if (allocated !== line.quantity) throw notAllowed("Stock is not fully allocated to this order.");
  }
}

async function assertDispatchable(tx: Tx, order: Order) {
  // Callers check the order state they need; this re-checks money and stock.
  assertPaidAndLive(order);
  assertFullyCommitted(await dispatchLines(tx, order), await currentAllocations(tx, order));
}

/**
 * Locks the COMMITTED allocations of the given order lines, then the stock lots they sit on, each
 * in ascending id (DR-011: allocations before inventory_lots), and returns the allocations as they
 * stand under the lock. Call it before the first stock move of a handover.
 */
async function lockCommittedStock(tx: Tx, orderLineIds: string[]): Promise<Allocation[]> {
  if (orderLineIds.length === 0) return [];
  const locked = await tx.$queryRaw<{ id: string; lot_id: string }[]>`
    SELECT id, lot_id FROM commerce.allocations
     WHERE order_line_id = ANY(${orderLineIds}::uuid[]) AND state = 'COMMITTED'
     ORDER BY id FOR UPDATE`;
  if (locked.length === 0) return [];
  const lotIds = [...new Set(locked.map((row) => row.lot_id))].sort();
  await tx.$queryRaw`SELECT id FROM commerce.inventory_lots WHERE id = ANY(${lotIds}::uuid[]) ORDER BY id FOR UPDATE`;
  return tx.allocation.findMany({ where: { id: { in: locked.map((row) => row.id) } }, orderBy: [{ lotId: "asc" }, { id: "asc" }] });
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
    // Before anything else in the transaction (DR-011): delivery confirmation locks sellers for the
    // earnings (R18), a handover locks stock and a cancellation locks receipts and refund cases.
    if (TIMED_ACTIONS.has(command.action)) await setCommandTimeouts(tx);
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
        const returnRequests = await tx.returnRequest.count({ where: { orderId: order.id, state: { in: OPEN_RETURN_REQUEST_STATES } } });
        if (returnRequests) throw notAllowed("This order has an open return request. Finish or close it before removing this order.");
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
        // DR-175: a marketplace order needs an e-mail address, so staff cannot clear it while a
        // shop's slice of the order is still live (current revision, not cancelled before pickup).
        if (recipient.email === null) {
          const shopSlices = await tx.vendorOrder.count({
            where: { orderId: order.id, snapshotRevision: order.snapshotRevision, supersededAt: null, sellerType: "THIRD_PARTY", state: { not: "CANCELLED_BEFORE_PICKUP" } },
          });
          if (shopSlices > 0) {
            const message = "An order with a marketplace shop's items needs an e-mail address.";
            throw new DomainError("VALIDATION_ERROR", message, { fieldErrors: [{ field: "recipient.email", message }] });
          }
        }
        const checkout = await tx.checkout.findUniqueOrThrow({ where: { id: order.checkoutId } });
        // Closed in its browser (the shopper left their account there): the checkout is the next person's.
        if (order.guestAccessRevokedAt === null && (checkout.state === "EDITING" || checkout.state === "REVIEWED")) {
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
        await lockFulfillmentsAndStops(tx, order.id);
        const plan = await planTrip(tx, order, command.fulfillmentId);
        const trip = plan.trip;
        if (!trip) throw noTrip();
        if (!plan.carries) throw notAllowed("No items are planned on this trip.");
        // A trip of a split order that has not left yet can still be given a rider after another
        // trip took the order to DISPATCHED.
        const waiting =
          !plan.legacy && order.state === "DISPATCHED" && trip.collectedAt === null &&
          (trip.state === "UNASSIGNED" || trip.state === "ASSIGNED");
        if (order.state !== "PREPARING" && !waiting && !(await awaitingRedelivery(tx, order, plan))) {
          throw notAllowed("Assign a rider once the order is in preparation.");
        }
        const rider = command.riderReference.trim();
        if (!rider) throw new DomainError("VALIDATION_ERROR", "Enter the rider reference.");
        await tx.fulfillment.update({ where: { id: trip.id }, data: { state: "ASSIGNED", riderReference: rider, assignedAt: at, version: { increment: 1 } } });
        await tx.order.update({ where: { id: order.id }, data: { version: { increment: 1 } } });
        after = { riderReference: rider, fulfillmentId: trip.id };
        break;
      }
      case "HAND_OVER": {
        // F1 (DR-149): a large part of the order was cancelled and the shopper has been asked
        // whether to deliver the rest or cancel it. Nothing leaves with a rider until they answer,
        // or the deadline cancels the rest (orders/choice.ts). Checked before any lock or change.
        if (order.shopperChoiceState === "PENDING") {
          throw notAllowed("The shopper has been asked whether to deliver the rest of this order or cancel it. Wait for their answer before handing it to a rider.");
        }
        // DR-011: trips and their pickup stops are locked before any stock (allocations, lots).
        await lockFulfillmentsAndStops(tx, order.id);
        const plan = await planTrip(tx, order, command.fulfillmentId);
        const trip = plan.trip;
        if (!plan.carries) throw notAllowed("No items are planned on this trip.");
        const rider = command.riderReference.trim();
        // DR-185, failing closed: every live shop slice needs a planned stop and every shop stop
        // on this trip must be COLLECTED before either initial handover or redelivery.
        const planned = new Set(plan.stops.map((stop) => stop.vendorOrderId));
        if (plan.slices.some((slice) => slice.sellerType === "THIRD_PARTY" && !planned.has(slice.id))) {
          throw notAllowed("A rider pickup is not planned for every shop on this order yet.");
        }
        if (plan.onTrip.some((stop) => stop.slice.sellerType === "THIRD_PARTY" && stop.state !== "COLLECTED")) {
          throw notAllowed("The rider has not collected every shop's items yet. Confirm each pickup first.");
        }
        if (await awaitingRedelivery(tx, order, plan)) {
          // Redelivery after a failed attempt: same goods, already shipped from stock.
          if (!paymentVerified(order)) throw notAllowed("Payment is not verified for this order (or it was refunded).");
          if (!trip || trip.state !== "ASSIGNED" || trip.riderReference !== rider) throw notAllowed("Hand over only to the assigned rider.");
          await tx.fulfillment.update({ where: { id: trip.id }, data: { state: "COLLECTED", collectedAt: occurred(command.occurredAt), version: { increment: 1 } } });
          await tx.order.update({ where: { id: order.id }, data: { version: { increment: 1 } } });
          after = { redelivery: true, riderReference: rider, fulfillmentId: trip.id };
          break;
        }
        // The first trip leaves an order in preparation. A later trip of a split order leaves an
        // order the first trip already took to DISPATCHED.
        const laterTrip = !plan.legacy && order.state === "DISPATCHED" && trip !== null && trip.collectedAt === null;
        if (order.state !== "PREPARING" && !laterTrip) throw notAllowed("Only an order in preparation can be handed to a rider.");
        assertPaidAndLive(order);
        if (!trip || trip.state !== "ASSIGNED" || trip.riderReference !== rider) {
          throw notAllowed("Hand over only to the assigned rider.");
        }
        const collectedAt = occurred(command.occurredAt);
        // Only this trip's goods are in the bag: with pickup stops, the lines of the shops whose
        // slices ride it. Goods on another trip (SPLIT_OVERRIDE) stay committed until theirs leaves.
        const riding = plan.sliceIds === undefined ? undefined : new Set(plan.sliceIds);
        const lines = await dispatchLines(tx, order, riding ? plan.slices.filter((slice) => riding.has(slice.id)).map((slice) => slice.sellerId) : undefined);
        // DR-011: this trip's committed allocations, then their lots, before any stock moves.
        const allocations = await lockCommittedStock(tx, lines.map((line) => line.id));
        assertFullyCommitted(lines, allocations);
        // Shipment reduces on-hand and committed together (CAT-06).
        for (const allocation of allocations) {
          await applyLotDelta(tx, allocation.lotId, { onHand: -allocation.quantity, reserved: 0, committed: -allocation.quantity }, {
            type: "SHIP",
            reason: `Handed to rider ${rider}`,
            actor,
            orderId: order.id,
          });
          await tx.allocation.update({ where: { id: allocation.id }, data: { state: "SHIPPED" } });
        }
        // The shops' collected goods are now on their way; BeautyBOX's own goods are collected with
        // this handover (their slice follows its trip, DR-156).
        const inTransit = plan.onTrip.filter((stop) => stop.slice.sellerType === "THIRD_PARTY" && stop.slice.state === "PICKED_UP");
        if (inTransit.length > 0) {
          await tx.vendorOrder.updateMany({
            where: { id: { in: inTransit.map((stop) => stop.slice.id) } },
            data: { state: "IN_TRANSIT", version: { increment: 1 }, updatedAt: at },
          });
        }
        const ownStops = plan.onTrip.filter((stop) => stop.slice.sellerType === "FIRST_PARTY" && stop.state !== "COLLECTED");
        if (ownStops.length > 0) {
          await tx.fulfillmentStop.updateMany({
            where: { id: { in: ownStops.map((stop) => stop.id) } },
            data: { state: "COLLECTED", collectedAt, collectedByActorType: "STAFF", collectedByActorId: staff.staffId, version: { increment: 1 }, updatedAt: at },
          });
        }
        await tx.fulfillment.update({ where: { id: trip.id }, data: { state: "COLLECTED", collectedAt, version: { increment: 1 } } });
        await tx.order.update({ where: { id: order.id }, data: { state: "DISPATCHED", version: { increment: 1 } } });
        if (order.state === "PREPARING") {
          // The customer hears once that the order is on its way: when its first trip leaves.
          await createNotificationIntent(tx, { orderId: order.id, event: "ORDER_DISPATCHED" });
          await queueAlerts(tx, order.id, "DISPATCHED");
        }
        // Handover won: a customer cancellation request still waiting is declined and
        // support follows up under the returns policy (decisions addendum 5).
        const declined = await resolveOperations(tx, { orderId: order.id, type: "CANCELLATION_REQUEST" }, "FAILED", "The order had already been handed to our delivery partner. Support will contact you.");
        after = { state: "DISPATCHED", riderReference: rider, fulfillmentId: trip.id, ...(declined ? { cancellationRequestDeclined: true } : {}) };
        break;
      }
      case "CONFIRM_DELIVERY": {
        if (order.state !== "DISPATCHED") throw notAllowed("Only a dispatched order can be marked delivered.");
        // DR-011: trips and stops before the sellers that the earnings lock.
        await lockFulfillmentsAndStops(tx, order.id);
        const plan = await planTrip(tx, order, command.fulfillmentId);
        const trip = plan.trip;
        if (!trip) throw noTrip();
        if (!plan.carries) throw notAllowed("No items are planned on this trip.");
        if (await awaitingRedelivery(tx, order, plan)) {
          throw notAllowed("The goods are back at BeautyBOX after a failed attempt. Assign a rider and record a new handover first.");
        }
        // With pickup stops the trip itself must be out with the rider: handed over, or still with
        // the rider after a failed attempt. An order without stops keeps the Phase 1 rule above.
        if (!plan.legacy && trip.state !== "COLLECTED" && trip.state !== "FAILED_ATTEMPT") throw notOut();
        const deliveredAt = occurred(command.occurredAt);
        // The server clock, never occurredAt: the payout hold runs from this moment.
        const confirmedAt = now();
        await tx.deliveryAttempt.create({ data: { orderId: order.id, outcome: "DELIVERED", reason: command.confirmationReference.trim() || null, recordedByStaffId: staff.staffId, occurredAt: deliveredAt } });
        // A delivered trip is no longer held at the hub (DR-174).
        await tx.fulfillment.update({ where: { id: trip.id }, data: { state: "DELIVERED", deliveredAt, deliveredConfirmedAt: confirmedAt, heldAtHub: false, version: { increment: 1 } } });
        // The order is delivered once every trip that carries goods is; until then it stays DISPATCHED.
        const allDelivered = plan.activeTrips.every((t) => t.id === trip.id || t.state === "DELIVERED");
        await tx.order.update({ where: { id: order.id }, data: { ...(allDelivered ? { state: "DELIVERED" as const } : {}), version: { increment: 1 } } });
        // Only the slices that rode this trip are delivered and earn. Third-party slices with the
        // rider (PICKED_UP or IN_TRANSIT) are marked DELIVERED and earn their seller net once
        // (`earning:{slice}`), held from confirmedAt (locks sellers, DR-011). A slice on another
        // trip keeps its state and its committed stock until that trip is delivered.
        await syncFirstPartySlices(tx, order.id, { vendorOrderIds: plan.sliceIds });
        const earnings = await postDeliveryEarnings(tx, order.id, confirmedAt, { vendorOrderIds: plan.sliceIds });
        if (allDelivered) await queueAlerts(tx, order.id, "DELIVERED");
        after = {
          state: allDelivered ? "DELIVERED" : "DISPATCHED",
          fulfillmentId: trip.id,
          ...(allDelivered ? {} : { tripDelivered: true }),
          ...(earnings ? { sellerEarnings: earnings } : {}),
        };
        break;
      }
      case "RECORD_FAILED_ATTEMPT": {
        if (order.state !== "DISPATCHED") throw notAllowed("Record failed attempts for dispatched orders.");
        await lockFulfillmentsAndStops(tx, order.id);
        const plan = await planTrip(tx, order, command.fulfillmentId);
        const trip = plan.trip;
        if (!trip) throw noTrip();
        if (!plan.carries) throw notAllowed("No items are planned on this trip.");
        if (!plan.legacy && trip.state !== "COLLECTED" && trip.state !== "FAILED_ATTEMPT") throw notOut();
        const when = occurred(command.occurredAt);
        const attempt = await tx.deliveryAttempt.create({ data: { orderId: order.id, outcome: "FAILED", reason, goodsCustody: command.custody, recordedByStaffId: staff.staffId, occurredAt: when } });
        await tx.fulfillment.update({ where: { id: trip.id }, data: { state: "FAILED_ATTEMPT", version: { increment: 1 } } });
        await tx.order.update({ where: { id: order.id }, data: { version: { increment: 1 } } });
        await createNotificationIntent(tx, { orderId: order.id, event: "DELIVERY_PROBLEM", intentKey: attempt.id });
        // The trip and the custody are read back by awaitingRedelivery on a split order.
        after = { delivery: "FAILED_ATTEMPT", custody: command.custody, fulfillmentId: trip.id };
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
        // A multi-origin quote keeps its legs on the replacement (same shops, same
        // dispatch points), so the order stays payable through startPayment, and
        // the staff-set fee becomes one whole fee with no extra-stop part.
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
        // Closed in its browser (the shopper left their account there): the checkout is the next person's.
        const checkoutIsTheirs = order.guestAccessRevokedAt === null;
        if (checkoutIsTheirs) {
          await tx.deliveryQuote.updateMany({ where: { checkoutId: checkout.id, state: "VALID" }, data: { state: "SUPERSEDED" } });
        }
        const current = checkoutIsTheirs && checkout.currentQuoteId
          ? await tx.deliveryQuote.findUnique({ where: { id: checkout.currentQuoteId } })
          : null;
        let replacementQuoteId: string | null = null;
        // An order that already carries the multi-origin fee parts keeps them in step with the
        // staff-set fee even when the checkout has no current quote left to copy legs from.
        let multiOrigin = current === null && order.primaryDeliveryRwf !== null;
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
          // The delivery_quote_legs_tenant_guard trigger checks each copied leg again: its
          // dispatch point must still belong to its seller. One leg per seller, as on the original.
          const legs = await tx.deliveryQuoteLeg.findMany({ where: { quoteId: current.id }, orderBy: { sellerId: "asc" } });
          if (legs.length > 0) {
            await tx.deliveryQuoteLeg.createMany({
              data: legs.map((leg) => ({
                quoteId: replacement.id,
                sellerId: leg.sellerId,
                originLocationId: leg.originLocationId,
                originVersion: leg.originVersion,
                originLat: leg.originLat,
                originLng: leg.originLng,
                distanceMetres: leg.distanceMetres,
                legBandFeeRwf: leg.legBandFeeRwf,
                createdAt: replacement.createdAt,
              })),
            });
          }
          await tx.checkout.update({
            where: { id: checkout.id },
            data: { currentQuoteId: replacement.id },
          });
          replacementQuoteId = replacement.id;
          multiOrigin = legs.length > 0;
        }
        await tx.order.update({
          where: { id: order.id },
          data: {
            deliveryRwf: nextDeliveryRwf,
            effectiveDeliveryRwf: nextDeliveryRwf,
            totalRwf: nextTotalRwf,
            isDeliveryOverridden: true,
            // The order points at the quote that carries the staff-set fee. startPayment keeps
            // the override only while that quote is still the one being paid.
            ...(replacementQuoteId ? { deliveryQuoteId: replacementQuoteId } : {}),
            ...(multiOrigin ? { primaryDeliveryRwf: nextDeliveryRwf, extraStopDeliveryRwf: 0n, extraStopRateRwfSnapshot: 0n } : {}),
            version: { increment: 1 },
          },
        });
        after = { deliveryRwf: command.deliveryRwf, totalRwf: Number(nextTotalRwf) };
        break;
      }
    }

    // Every command that changed order.state (including cancelOrder) is mirrored here. On a
    // dispatched order a first-party slice with a pickup stop follows its own trip.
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
 *
 * Goods a rider already collected from a shop cannot be cancelled away either (DR-185): while any
 * pickup stop is COLLECTED, or a shop slice is PICKED_UP or IN_TRANSIT, the cancellation is
 * refused and the goods go through the returns process. A permitted cancellation cancels every
 * pickup stop and clears its stored rider pickup code (the encrypted copy and the hash a rider's
 * code is checked against), so no brief or code outlives the order. Every trip that carries or
 * ever carried a stop loses its rider, as the first trip does. A shopper's choice still open
 * (F1, PENDING) is closed without an answer: the cancellation decided it.
 *
 * Locks: trips and stops first (DR-011: before payment attempts, receipts and refund cases). The
 * last-slice path of cancelVendorOrder calls this after its own stock and receipt locks; that is
 * safe because trips and stops are only ever locked by a transaction that already holds their
 * order's lock, as both callers do.
 */
export async function cancelOrder(tx: Tx, order: Order, reason: string, actor: Actor): Promise<Record<string, unknown>> {
  if (order.state === "CANCELLED") throw notAllowed("This order is already cancelled.");
  if (order.state === "DISPATCHED" || order.state === "DELIVERED") {
    throw notAllowed("This order has already been handed to the rider. Handle it through the returns process.");
  }
  // DR-011: fulfillments and their stops come before payment attempts, receipts and refund cases.
  await lockFulfillmentsAndStops(tx, order.id);
  const collected = await tx.fulfillmentStop.count({ where: { orderId: order.id, state: "COLLECTED" } });
  const withRider = await tx.vendorOrder.count({
    where: { orderId: order.id, snapshotRevision: order.snapshotRevision, supersededAt: null, sellerType: "THIRD_PARTY", state: { in: ["PICKED_UP", "IN_TRANSIT"] } },
  });
  if (collected > 0 || withRider > 0) {
    throw notAllowed("A rider has already collected items for this order. Handle it through the returns process.");
  }
  // Every trip that has, or ever had, a pickup stop, cancelled stops included: when the last slice
  // is cancelled (cancelVendorOrder), its stop is already CANCELLED before this runs, and a second
  // trip of a split order would otherwise keep its rider. A trip that never had a stop and is not
  // the first one is left as it is.
  const stopFulfillmentIds = [
    ...new Set(
      (
        await tx.fulfillmentStop.findMany({
          where: { orderId: order.id },
          select: { fulfillmentId: true },
        })
      ).map((stop) => stop.fulfillmentId),
    ),
  ];
  await tx.fulfillment.updateMany({
    where: {
      orderId: order.id,
      OR: [
        { sequence: PRIMARY_FULFILLMENT_SEQUENCE },
        ...(stopFulfillmentIds.length > 0 ? [{ id: { in: stopFulfillmentIds } }] : []),
      ],
    },
    data: { state: "UNASSIGNED", riderReference: null },
  });
  const stoppedAt = now();
  await tx.fulfillmentStop.updateMany({
    where: { orderId: order.id, state: { not: "CANCELLED" } },
    data: { state: "CANCELLED", pickupCodeHash: null, pickupCodeEncrypted: null, version: { increment: 1 }, updatedAt: stoppedAt },
  });
  // Active reservation of an unresolved attempt: release it (the payment keeps reconciling).
  // In ascending id, like every other command that locks an order's attempts (DR-011).
  const attempts = await tx.paymentAttempt.findMany({ where: { orderId: order.id }, orderBy: { id: "asc" } });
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
  // A choice still open has nothing left to decide. Only PENDING is cleared: an answer already
  // stored stays, and when the shopper's CANCEL_REST or the deadline is what cancels the order
  // (orders/choice.ts), that command writes its own outcome and the deadline after this returns.
  const choiceStillOpen = order.shopperChoiceState === "PENDING";
  await tx.order.update({
    where: { id: order.id },
    data: {
      state: "CANCELLED",
      cancelledAt: now(),
      cancellationReason: reason,
      holdReason: null,
      ...(choiceStillOpen ? { shopperChoiceState: null, shopperChoiceDeadlineAt: null } : {}),
      version: { increment: 1 },
    },
  });
  // Each marketplace shop's open part ends with the order, so the shop stops seeing it as waiting or open.
  await endShopSlicesWithOrder(tx, order, actor);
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
