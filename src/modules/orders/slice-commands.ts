import "server-only";
import { randomUUID } from "node:crypto";
import type { Order, OrderState, SettingsVersion, VendorOrder, VendorOrderState } from "@/generated/prisma/client";
import { transaction, type Tx } from "@/server/db";
import { audit, type Actor } from "@/modules/audit/audit";
import { cancelOrder } from "@/modules/fulfillment/commands";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { ensureStopsForOrder } from "@/modules/fulfillment/stops";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { lockReservationForAttempt, reallocateAndCommit } from "@/modules/inventory/reservations";
import { applyLotDelta } from "@/modules/inventory/stock";
import { queueAlerts } from "@/modules/notifications/push";
import { closeCaseIfDone, openRefundCase } from "@/modules/refunds/cases";
import { addObligationWithShortfall } from "@/modules/refunds/obligations";
import { currentSettings, kigaliToday } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockFulfillmentsAndStops, lockOrderAggregate, lockReceipt, lockRefundCase, setCommandTimeouts } from "@/modules/shared/locks";
import { remainingDeliveryRwf, settingRwf } from "@/modules/shared/money-split";
import { toRwf } from "@/modules/shared/money";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { openShopperChoiceIfNeeded } from "./choice";
import { startVendorOrderSla } from "./sla";
import { canMoveSlice, syncFirstPartySlices } from "./vendor-orders";

// Cancelling one shop's slice of an order before pickup, and resolving a stock hold by cancelling
// the slices that cannot be supplied (Phase 2 M3a, spec §3.3 and §5.1; M3b-1 adds the pickup stops,
// the shopper's choice, waking a shop after a stock hold and the suspended-shop cancel).
//
// A slice cancel, in one transaction and in DR-011 lock order:
// 0. Refused while the payment is unfinished (the order AWAITING_PAYMENT, or any attempt CREATED
//    or PENDING; ruling R10): an ACTIVE reservation commits every line or none, so a slice of it
//    cannot be cancelled on its own. The whole order can still be cancelled.
// 1. Stock: the slice's committed allocations are UNCOMMITted and RELEASED (their supplier
//    obligations voided).
// 2. Delivery: the remaining fee over the active slices' legs (spec §5.1). The fee never rises, so
//    the drop is never negative. orders.delivery_rwf, products_rwf and total_rwf never change; only
//    effective_delivery_rwf does, set explicitly so the M3a fill trigger keeps it.
// 3. Pickup: the slice's rider pickup stop is CANCELLED and its pickup code cleared (DR-185).
// 4. Refund: with an applied receipt, a PARTIAL_CANCEL obligation for the slice subtotal plus the
//    delivery drop, on the receipt's refund case, and the slice's own platform shortfall when
//    goodwill already used (or holds) the headroom (rulings R11, R14).
// 5. Last slice: the order is cancelled through cancelOrder, which adds the full-cancel residual.
// 6. Shopper choice (F1, DR-149): opened by openShopperChoiceIfNeeded (choice.ts), once per command.
//
// choice.ts and sla.ts import this module and it imports them. That is safe because each uses the
// others' exports only inside functions, never while the module is being loaded.

export type SliceCancelResult = {
  state: VendorOrderState;
  deliveryDropRwf: number;
  obligationRwf: number;
  orderCancelled: boolean;
  needsShopperChoice: boolean;
};

export type CancelledSlice = SliceCancelResult & { vendorOrderId: string };

type StockHoldResult = {
  state: OrderState;
  allocated: boolean;
  orderCancelled: boolean;
  /** F1 (DR-149), evaluated once after every named slice is cancelled. */
  needsShopperChoice: boolean;
  cancelled: CancelledSlice[];
};

type SuspendedSliceResult = CancelledSlice & {
  /** The order after the cancel: unchanged unless this was its last slice. */
  orderState: OrderState;
  /** The slices that still go to the shopper, in id order. */
  remainingVendorOrderIds: string[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notAllowed = (message: string) => new DomainError("ACTION_NOT_ALLOWED", message);
const versionConflict = () => new DomainError("VERSION_CONFLICT", "This order changed since you opened it. Reload to see its current state.");
const forbidden = (message: string) => new DomainError("FORBIDDEN", message);
const ROLE_REFUSAL = "Your role does not allow this action.";
const PAYMENT_UNFINISHED = "This order's payment is not finished yet. Cancel the whole order, or try again once the payment is confirmed.";

export const VENDOR_ORDER_CANCELLED = "VENDOR_ORDER_CANCELLED";
export const PARTIAL_CANCEL_NEEDS_CHOICE = "PARTIAL_CANCEL_NEEDS_CHOICE";
export const STOCK_HOLD_RESOLVED = "ORDER_STOCK_HOLD_RESOLVED";
export const SUSPENDED_SLICE_CANCELLED = "VENDOR_SUSPENDED_SLICE_CANCELLED";
const DELIVERY_OVERRIDDEN = "ORDER_OVERRIDE_DELIVERY_FEE";

function requireReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) throw new DomainError("VALIDATION_ERROR", "Give a reason.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  return trimmed;
}

/** The slices of the order's current revision (never a superseded one). */
function currentSlices(tx: Tx, order: Order) {
  return tx.vendorOrder.findMany({
    where: { orderId: order.id, snapshotRevision: order.snapshotRevision, supersededAt: null },
    orderBy: { id: "asc" },
  });
}

/** The current revision's lines of one seller's slice. */
function sliceLines(tx: Tx, order: Order, slice: VendorOrder) {
  return tx.orderLine.findMany({
    where: { orderId: order.id, snapshotRevision: order.snapshotRevision, variant: { product: { sellerId: slice.sellerId } } },
    orderBy: { id: "asc" },
  });
}

/**
 * Refuses a slice that is not this order's, one the actor may not cancel, and one that is not
 * current, already cancelled, or past pickup. `actor` is null when the caller has already decided
 * who may cancel (the shopper's own choice, or its deadline).
 */
async function cancellableSlice(tx: Tx, order: Order, vendorOrderId: string, actor: Actor | null): Promise<VendorOrder> {
  const slice = await tx.vendorOrder.findUnique({ where: { id: vendorOrderId } });
  if (!slice || slice.orderId !== order.id) throw notFound();
  if (actor) await authorizeSliceCancel(tx, actor, slice);
  if (slice.supersededAt || slice.snapshotRevision !== order.snapshotRevision) throw notAllowed("These items belong to an earlier version of the order.");
  if (slice.state === "CANCELLED_BEFORE_PICKUP") throw notAllowed("This shop's items are already cancelled.");
  if (order.state === "CANCELLED") throw notAllowed("This order was cancelled.");
  if (order.state === "DISPATCHED" || order.state === "DELIVERED" || !canMoveSlice(slice.state, "CANCELLED_BEFORE_PICKUP")) {
    throw notAllowed("These items have already been collected. Handle them through the returns process.");
  }
  return slice;
}

/**
 * Who may cancel a slice: a SYSTEM job; staff with orders.cancel (an active staff member); a vendor
 * actor only for its own shop's slice (an active membership of the slice's seller).
 */
async function authorizeSliceCancel(tx: Tx, actor: Actor, slice: { sellerId: string }): Promise<void> {
  if (actor.type === "SYSTEM") return;
  if (actor.type === "STAFF" && actor.id) {
    const staff = await tx.staffMember.findUnique({ where: { id: actor.id }, select: { isActive: true, role: true } });
    if (staff?.isActive && can(staff.role, "orders.cancel")) return;
    throw forbidden(ROLE_REFUSAL);
  }
  if (actor.type === "VENDOR" && actor.id) {
    const member = await tx.sellerMembership.findUnique({ where: { id: actor.id }, select: { isActive: true, sellerId: true } });
    if (member?.isActive && member.sellerId === slice.sellerId) return;
  }
  throw forbidden("You can cancel only your own shop's items.");
}

/**
 * Locks the order's rider trips and their pickup stops, then every payment attempt and its
 * reservation (DR-011: orders -> vendor_orders -> fulfillments -> fulfillment_stops ->
 * payment_attempts -> reservation, before allocations and lots), then refuses while the payment is
 * unfinished (ruling R10). Changes nothing, so a refusal leaves the order exactly as it was.
 */
async function lockPaymentSide(tx: Tx, order: Order): Promise<void> {
  await lockFulfillmentsAndStops(tx, order.id);
  const attempts = await tx.paymentAttempt.findMany({ where: { orderId: order.id }, orderBy: { id: "asc" }, select: { id: true } });
  for (const attempt of attempts) {
    await tx.$queryRaw`SELECT id FROM commerce.payment_attempts WHERE id = ${attempt.id}::uuid FOR UPDATE`;
    await lockReservationForAttempt(tx, attempt.id);
  }
  const unfinished = await tx.paymentAttempt.count({ where: { orderId: order.id, state: { in: ["CREATED", "PENDING"] } } });
  if (order.state === "AWAITING_PAYMENT" || unfinished > 0) throw notAllowed(PAYMENT_UNFINISHED);
}

/** The committed allocations of a slice's lines, in lot order. */
async function committedAllocations(tx: Tx, order: Order, slice: VendorOrder) {
  const lineIds = (await sliceLines(tx, order, slice)).map((l) => l.id);
  return tx.allocation.findMany({ where: { orderLineId: { in: lineIds }, state: "COMMITTED" }, orderBy: [{ lotId: "asc" }, { id: "asc" }] });
}

/** Locks the given lots in one ascending pass (DR-011), so later per-lot moves never wait out of order. */
async function lockLots(tx: Tx, lotIds: string[]): Promise<void> {
  const ids = [...new Set(lotIds)].sort();
  if (ids.length > 0) await tx.$queryRaw`SELECT id FROM commerce.inventory_lots WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
}

/** UNCOMMITs and RELEASEs the slice's committed stock, voiding its supplier obligations. */
async function uncommitSliceStock(tx: Tx, order: Order, slice: VendorOrder, actor: Actor): Promise<void> {
  for (const allocation of await committedAllocations(tx, order, slice)) {
    await applyLotDelta(tx, allocation.lotId, { onHand: 0, reserved: 0, committed: -allocation.quantity }, {
      type: "UNCOMMIT",
      reason: "A shop's items were cancelled before pickup",
      actor,
      orderId: order.id,
    });
    await tx.allocation.update({ where: { id: allocation.id }, data: { state: "RELEASED" } });
    // Nothing was sold: the consignment amount for these units is no longer owed.
    await tx.supplierObligation.updateMany({
      where: { allocationId: allocation.id, settlementState: { in: ["OPEN", "UNVALUED"] } },
      data: { settlementState: "VOID", version: { increment: 1 } },
    });
  }
}

/**
 * Cancels the slice's stock, state, pickup stop and delivery share. A null leg (a single
 * first-party slice) counts as the order's whole delivery fee. A staff-overridden fee stays until
 * no slice is left. The caller holds the order's trips and stops locked (lockPaymentSide).
 */
async function cancelSliceState(
  tx: Tx,
  order: Order,
  slice: VendorOrder,
  reason: string,
  actor: Actor,
  settings: SettingsVersion,
): Promise<{ order: Order; dropRwf: bigint; active: VendorOrder[] }> {
  await uncommitSliceStock(tx, order, slice, actor);
  const active = (await currentSlices(tx, order)).filter((s) => s.id !== slice.id && s.state !== "CANCELLED_BEFORE_PICKUP");
  // The order's own flag says the fee was overridden (M3b-1). An order placed before the flag and
  // multi-origin columns existed (primaryDeliveryRwf === null) falls back to the override audit so a
  // fresh non-overridden multi-origin quote never stays overridden because of an older audit row.
  const overridden =
    order.isDeliveryOverridden ||
    (order.primaryDeliveryRwf === null &&
      (await tx.auditEvent.count({ where: { entityType: "order", entityId: order.id, action: DELIVERY_OVERRIDDEN } })) > 0);
  const currentEffective = order.effectiveDeliveryRwf ?? order.deliveryRwf;
  const remaining = remainingDeliveryRwf({
    activeLegs: active.map((s) => s.legDeliveryRwf ?? order.deliveryRwf),
    // The rate the shopper was quoted, snapshotted on the order, so a later change in Staff ->
    // Settings never changes what an existing order refunds. An order placed before the snapshot
    // existed (null) reads the current setting, as M3a did.
    extraStopRateRwf: order.extraStopRateRwfSnapshot ?? settingRwf(settings.extraStopDeliveryRwf),
    overridden,
    currentEffectiveRwf: currentEffective,
  });
  const nextEffective = remaining < currentEffective ? remaining : currentEffective;
  const at = now();
  await tx.vendorOrder.update({
    where: { id: slice.id },
    data: { state: "CANCELLED_BEFORE_PICKUP", cancelledAt: at, cancellationReason: reason, version: { increment: 1 }, updatedAt: at },
  });
  // The rider no longer calls at this shop: its stop is closed and its pickup code can never be used.
  await tx.fulfillmentStop.updateMany({
    where: { orderId: order.id, vendorOrderId: slice.id, state: { not: "CANCELLED" } },
    data: { state: "CANCELLED", pickupCodeHash: null, pickupCodeEncrypted: null, version: { increment: 1 }, updatedAt: at },
  });
  // effective_delivery_rwf is set explicitly and delivery_rwf left alone, so the fill trigger keeps it.
  const updated = await tx.order.update({ where: { id: order.id }, data: { effectiveDeliveryRwf: nextEffective, version: { increment: 1 } } });
  return { order: updated, dropRwf: currentEffective - nextEffective, active };
}

/**
 * Records what the cancelled slice owes the shopper: its subtotal plus the delivery drop, on the
 * receipt's refund case. The obligation is mandatory, so the case opens even when goodwill used the
 * whole receipt (evenWhenExhausted). addObligationWithShortfall records the PARTIAL_CANCEL in full
 * and, when the receipt can no longer pay all it owes, this slice's own SHORTFALL_PLATFORM (at most
 * its amount, platform-funded; R14). An in-flight goodwill refund counts as if it will succeed, so
 * nothing is deferred. No pawaPay refund is requested here: staff refund the payable part from the
 * case. When nothing is payable the case may already be done, so it is closed if so.
 */
async function recordSliceObligation(tx: Tx, order: Order, slice: VendorOrder, amountRwf: bigint, reason: string): Promise<bigint> {
  if (amountRwf <= 0n) return 0n;
  const receipt = await tx.paymentReceipt.findFirst({ where: { orderId: order.id, disposition: "APPLIED" }, orderBy: [{ verifiedAt: "asc" }, { id: "asc" }] });
  if (!receipt) return 0n;
  await lockReceipt(tx, receipt.id);
  const caseId = await openRefundCase(
    tx,
    { orderId: order.id, receiptId: receipt.id, source: "PARTIAL_CANCEL", reason: `A shop's items were cancelled before pickup: ${reason}`.slice(0, 500) },
    { evenWhenExhausted: true },
  );
  if (!caseId) throw new Error("A refund case must open for a cancelled slice.");
  await lockRefundCase(tx, caseId);
  const owed = await addObligationWithShortfall(tx, {
    caseId,
    orderId: order.id,
    receiptId: receipt.id,
    source: "PARTIAL_CANCEL",
    amountRwf,
    vendorOrderId: slice.id,
    dedupeKey: `partial-cancel:${slice.id}:${slice.snapshotRevision}`,
  });
  if (owed.payableRwf === 0n) await closeCaseIfDone(tx, caseId);
  return amountRwf;
}

/**
 * The refund and last-slice steps of a slice already cancelled by cancelSliceState. Runs after
 * every stock move of the command (DR-011: the receipt and case are locked after lots).
 * needsShopperChoice is the command's single F1 evaluation (openShopperChoiceIfNeeded).
 */
async function finishSliceCancel(
  tx: Tx,
  input: { orderId: string; slice: VendorOrder; dropRwf: bigint; lastSlice: boolean; needsShopperChoice: boolean; reason: string; actor: Actor; requestId: string | null },
): Promise<SliceCancelResult> {
  let order = await tx.order.findUniqueOrThrow({ where: { id: input.orderId } });
  const obligationRwf = await recordSliceObligation(tx, order, input.slice, input.slice.subtotalRwf + input.dropRwf, input.reason);
  if (input.lastSlice) {
    order = await tx.order.findUniqueOrThrow({ where: { id: input.orderId } });
    await cancelOrder(tx, order, input.reason, input.actor);
    await syncFirstPartySlices(tx, order.id);
  }
  const needsShopperChoice = input.needsShopperChoice;
  const result: SliceCancelResult = {
    state: "CANCELLED_BEFORE_PICKUP",
    deliveryDropRwf: toRwf(input.dropRwf),
    obligationRwf: toRwf(obligationRwf),
    orderCancelled: input.lastSlice,
    needsShopperChoice,
  };
  await audit(tx, {
    actor: input.actor,
    entityType: "vendor_order",
    entityId: input.slice.id,
    action: VENDOR_ORDER_CANCELLED,
    before: { orderId: input.orderId, state: input.slice.state },
    after: { orderId: input.orderId, ...result },
    reason: input.reason,
    requestId: input.requestId,
  });
  return result;
}

async function cancelledResult(tx: Tx, vendorOrderId: string): Promise<SliceCancelResult> {
  const event = await tx.auditEvent.findFirstOrThrow({ where: { entityType: "vendor_order", entityId: vendorOrderId, action: VENDOR_ORDER_CANCELLED } });
  const { state, deliveryDropRwf, obligationRwf, orderCancelled, needsShopperChoice } = event.afterSummary as SliceCancelResult;
  return { state, deliveryDropRwf, obligationRwf, orderCancelled, needsShopperChoice };
}

/**
 * Cancels one shop's slice of an order before pickup. Refused once the slice is picked up (or the
 * order handed to the rider), when it is already cancelled, and while the payment is unfinished.
 * A vendor may cancel only its own shop's slice; staff need orders.cancel. A concurrent hand-over locks the
 * same order row, so exactly one wins and the other gets VERSION_CONFLICT. A replay with the same
 * key returns the first result.
 */
export async function cancelVendorOrder(
  actor: Actor,
  input: { orderId: string; vendorOrderId: string; expectedVersion: number; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<SliceCancelResult> {
  const reason = requireReason(input.reason);
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    // Who may cancel comes first (a plain read of the slice): before the idempotency key, so a
    // replay by someone who has since lost the right is refused, and before the lock and the
    // version check, so a refusal takes no lock and reveals nothing about the order.
    const target = await tx.vendorOrder.findUnique({ where: { id: input.vendorOrderId }, select: { orderId: true, sellerId: true } });
    if (!target || target.orderId !== input.orderId) throw notFound();
    await authorizeSliceCancel(tx, actor, target);
    const claim = await claimIdempotencyKey(tx, {
      scope: `${actor.type.toLowerCase()}:${actor.id ?? "system"}:vendor-order-cancel:${input.vendorOrderId}`,
      key: idempotencyKey,
      requestHash: requestHash("cancelVendorOrder", input),
    });
    if (claim.kind === "REPLAY") return cancelledResult(tx, claim.resourceId);
    const order = await lockOrderAggregate(tx, input.orderId);
    if (order.version !== input.expectedVersion) throw versionConflict();
    const slice = await cancellableSlice(tx, order, input.vendorOrderId, actor);
    const result = await cancelOneSlice(tx, order, slice, reason, actor, requestId);
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "vendor_order", resourceId: slice.id, responseStatus: 200 });
    return result;
  });
}

/**
 * One checked slice of a locked order, cancelled end to end: the payment side locked and checked,
 * its lots locked, its stock, stop and delivery share cancelled, F1 evaluated, its refund owed.
 */
async function cancelOneSlice(tx: Tx, order: Order, slice: VendorOrder, reason: string, actor: Actor, requestId: string | null): Promise<SliceCancelResult> {
  await lockPaymentSide(tx, order);
  const settings = await currentSettings(tx);
  await lockLots(tx, (await committedAllocations(tx, order, slice)).map((a) => a.lotId));
  const { dropRwf, active } = await cancelSliceState(tx, order, slice, reason, actor, settings);
  const lastSlice = active.length === 0;
  const needsShopperChoice = lastSlice ? false : await openShopperChoiceIfNeeded(tx, order.id, [slice.id], actor, requestId);
  return finishSliceCancel(tx, { orderId: order.id, slice, dropRwf, lastSlice, needsShopperChoice, reason, actor, requestId });
}

/**
 * Cancels every slice the order still has, and with the last one the order itself: the shopper
 * chose "cancel the rest", or did not answer by the deadline (choice.ts). Runs inside the caller's
 * transaction, which holds the order locked (lockOrderAggregate) and has decided that `actor` may
 * do this. Slices go in ascending id; each gets its own PARTIAL_CANCEL obligation, so together with
 * the slices cancelled earlier the whole receipt is owed. Refused, with nothing changed, when a
 * slice is already with a rider or the payment is unfinished. Returns the cancelled slices.
 */
export async function cancelRemainingSlices(tx: Tx, locked: Order, reason: string, actor: Actor, requestId: string | null): Promise<CancelledSlice[]> {
  let order = locked;
  const remaining = (await currentSlices(tx, order)).filter((s) => s.state !== "CANCELLED_BEFORE_PICKUP");
  if (remaining.length === 0) throw notAllowed("This order has no items left to cancel.");
  // Every check before any change, then the locks in DR-011 order, as resolveStockHold does.
  const toCancel: VendorOrder[] = [];
  for (const slice of remaining) toCancel.push(await cancellableSlice(tx, order, slice.id, null));
  await lockPaymentSide(tx, order);
  const settings = await currentSettings(tx);
  const lotIds: string[] = [];
  for (const slice of toCancel) lotIds.push(...(await committedAllocations(tx, order, slice)).map((a) => a.lotId));
  await lockLots(tx, lotIds);

  const pending: { slice: VendorOrder; dropRwf: bigint }[] = [];
  for (const slice of toCancel) {
    const step = await cancelSliceState(tx, order, slice, reason, actor, settings);
    order = step.order;
    pending.push({ slice, dropRwf: step.dropRwf });
  }
  const cancelled: CancelledSlice[] = [];
  for (const [index, step] of pending.entries()) {
    const lastSlice = index === pending.length - 1;
    cancelled.push({ vendorOrderId: step.slice.id, ...(await finishSliceCancel(tx, { orderId: order.id, ...step, lastSlice, needsShopperChoice: false, reason, actor, requestId })) });
  }
  return cancelled;
}

/**
 * "Cancel suspended slice and dispatch the rest" (spec §4.3.A): Operations cancels the slice of a
 * shop that was suspended after the order was paid, so the other shops' items are not stranded.
 * Needs orders.cancel, and the slice's shop must be a marketplace shop that is SUSPENDED now. The
 * slice is cancelled exactly as cancelVendorOrder does (stock, pickup stop, delivery share, refund
 * obligation); the rest of the order is not touched and goes on, unless the cancel is large enough
 * to open the shopper's choice (needsShopperChoice), which pauses the handover until it is answered.
 * A replay with the same key returns the first result.
 */
export async function cancelSuspendedSliceAndDispatch(
  staff: StaffIdentity,
  input: { orderId: string; vendorOrderId: string; expectedVersion: number; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<SuspendedSliceResult> {
  if (!can(staff.role, "orders.cancel")) throw forbidden(ROLE_REFUSAL);
  const reason = requireReason(input.reason);
  // Ids that are not UUIDs name nothing: answered as NOT_FOUND, never as a database cast error.
  if (!UUID.test(input.orderId) || !UUID.test(input.vendorOrderId)) throw notFound();
  const actor: Actor = { type: "STAFF", id: staff.staffId };
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:suspended-slice-cancel:${input.vendorOrderId}`,
      key: idempotencyKey,
      requestHash: requestHash("cancelSuspendedSliceAndDispatch", input),
    });
    if (claim.kind === "REPLAY") {
      const event = await tx.auditEvent.findFirstOrThrow({
        where: { entityType: "order", entityId: input.orderId, action: SUSPENDED_SLICE_CANCELLED, afterSummary: { path: ["vendorOrderId"], equals: claim.resourceId } },
      });
      const { vendorOrderId, state, deliveryDropRwf, obligationRwf, orderCancelled, needsShopperChoice, orderState, remainingVendorOrderIds } = event.afterSummary as SuspendedSliceResult;
      return { vendorOrderId, state, deliveryDropRwf, obligationRwf, orderCancelled, needsShopperChoice, orderState, remainingVendorOrderIds };
    }
    const order = await lockOrderAggregate(tx, input.orderId);
    if (order.version !== input.expectedVersion) throw versionConflict();
    const slice = await cancellableSlice(tx, order, input.vendorOrderId, actor);
    const seller = await tx.seller.findUniqueOrThrow({ where: { id: slice.sellerId }, select: { status: true } });
    if (slice.sellerType !== "THIRD_PARTY" || seller.status !== "SUSPENDED") {
      throw notAllowed("This shop is not suspended. Cancel its items from the order instead.");
    }
    const cancelled = await cancelOneSlice(tx, order, slice, reason, actor, requestId);
    const after = await tx.order.findUniqueOrThrow({ where: { id: order.id } });
    const remainingVendorOrderIds = (await currentSlices(tx, after)).filter((s) => s.state !== "CANCELLED_BEFORE_PICKUP").map((s) => s.id);
    const result: SuspendedSliceResult = { vendorOrderId: slice.id, ...cancelled, orderState: after.state, remainingVendorOrderIds };
    await audit(tx, {
      actor,
      entityType: "order",
      entityId: order.id,
      action: SUSPENDED_SLICE_CANCELLED,
      before: { state: order.state, vendorOrderId: slice.id, vendorOrderState: slice.state },
      after: result,
      reason,
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "vendor_order", resourceId: slice.id, responseStatus: 200 });
    return result;
  });
}

/** A shop slice a resolved stock hold has to open for its seller. */
const WAKEABLE: readonly VendorOrderState[] = ["AWAITING_PAYMENT", "ON_HOLD"];

/**
 * Opens the surviving marketplace shops' slices of an order whose stock hold has just cleared, as a
 * verified payment does for an order that allocates at once: PAID_PENDING_ACCEPT with its acceptance
 * deadline, the first rider trip and a pickup stop (with its code) for every live slice that has
 * none, the slice's first SLA check and the seller's "new paid order" notice. The clock starts now,
 * not at the payment: the shop could not have accepted while the order was held.
 *
 * ensurePrimaryFulfillment and ensureStopsForOrder run after the command's stock and refund steps.
 * Every existing row they lock (the order, its slices, trips and stops) is already held by this
 * transaction (lockOrderAggregate, lockPaymentSide), and the rows they add belong to this order,
 * which every other writer reaches only through the order row. So nothing here waits out of DR-011 order.
 */
async function wakeShopSlices(tx: Tx, orderId: string, slices: VendorOrder[], settings: SettingsVersion): Promise<void> {
  if (slices.length === 0) return;
  const at = now();
  for (const slice of slices) {
    const slaDeadlineAt = await startVendorOrderSla(tx, slice, at, settings);
    await tx.vendorOrder.update({
      where: { id: slice.id },
      data: { state: "PAID_PENDING_ACCEPT", slaDeadlineAt, slaNudgeSentAt: null, slaAlertSentAt: null, version: { increment: 1 }, updatedAt: at },
    });
  }
  const fulfillment = await ensurePrimaryFulfillment(tx, orderId);
  await ensureStopsForOrder(tx, orderId, fulfillment.id);
}

/**
 * Resolves a paid order held because its stock could not be allocated (ON_HOLD, STOCK_UNAVAILABLE):
 * cancels the named slices as cancelVendorOrder does, then tries to commit stock for every
 * surviving line. The hold clears (PAID) only when every surviving line allocates in full;
 * otherwise nothing is allocated and the order stays on hold. Cancelling every slice cancels the order.
 *
 * Several stock points (M3b-1). A surviving marketplace shop's lines are allocated from that shop's
 * own lots: the stock rule (inventory/eligibility.ts, sellableLotCondition) takes a shop's lot only
 * at a dispatch point the shop owns that is active and approved, whatever the order's own origin.
 * That rule does not look at the shop itself, so this command does: every surviving marketplace
 * shop (whatever state its slice is in, not only a slice about to be woken) that is SUSPENDED,
 * CLOSED or switched off (isActive false) is refused before anything changes, and its slice has to
 * be named for cancelling. A paused shop (isPaused) is allowed: a paid order in flight goes on (spec §4.3.A).
 * Whether the shop is still listed or its products still approved is not checked either: the
 * shopper has paid for these items, and only stock decides whether they can still be supplied.
 * When the hold clears, each surviving shop slice still AWAITING_PAYMENT or ON_HOLD is opened for
 * its seller (wakeShopSlices).
 */
export async function resolveStockHold(
  staff: StaffIdentity,
  input: { orderId: string; expectedVersion: number; cancelVendorOrderIds: string[]; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<StockHoldResult> {
  if (!can(staff.role, "orders.cancel")) throw forbidden(ROLE_REFUSAL);
  const reason = requireReason(input.reason);
  const actor: Actor = { type: "STAFF", id: staff.staffId };
  const sliceIds = [...new Set(input.cancelVendorOrderIds)].sort();
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:stock-hold:${input.orderId}`,
      key: idempotencyKey,
      requestHash: requestHash("resolveStockHold", input),
    });
    if (claim.kind === "REPLAY") {
      const event = await tx.auditEvent.findFirstOrThrow({ where: { entityType: "order", entityId: input.orderId, action: STOCK_HOLD_RESOLVED, afterSummary: { path: ["resultId"], equals: claim.resourceId } } });
      const { state, allocated, orderCancelled, needsShopperChoice, cancelled } = event.afterSummary as StockHoldResult;
      return { state, allocated, orderCancelled, needsShopperChoice, cancelled };
    }
    let order = await lockOrderAggregate(tx, input.orderId);
    if (order.version !== input.expectedVersion) throw versionConflict();
    if (order.state !== "ON_HOLD" || order.holdReason !== "STOCK_UNAVAILABLE") throw notAllowed("Only an order on hold for unavailable stock can be resolved here.");
    const before = { state: order.state, holdReason: order.holdReason };
    const settings = await currentSettings(tx);

    // Every check before any change: the named slices, then the payment side (fulfillments,
    // attempts, reservation). Then every lot the command can move, in one ascending pass: the
    // cancelled slices' committed lots and every lot of the survivors' variants.
    const toCancel: VendorOrder[] = [];
    for (const id of sliceIds) toCancel.push(await cancellableSlice(tx, order, id, actor));
    await lockPaymentSide(tx, order);
    const cancelIds = new Set(toCancel.map((s) => s.id));
    const survivors = (await currentSlices(tx, order)).filter((s) => !cancelIds.has(s.id) && s.state !== "CANCELLED_BEFORE_PICKUP");
    const shopSurvivors = survivors.filter((s) => s.sellerType === "THIRD_PARTY");
    const toWake = shopSurvivors.filter((s) => WAKEABLE.includes(s.state));
    if (shopSurvivors.length > 0) {
      const gone = await tx.seller.count({
        where: { id: { in: shopSurvivors.map((s) => s.sellerId) }, OR: [{ status: { in: ["SUSPENDED", "CLOSED"] } }, { isActive: false }] },
      });
      if (gone > 0) throw notAllowed("A shop on this order is suspended or closed. Cancel its items as part of resolving the hold.");
    }
    const lines = [];
    for (const survivor of survivors) lines.push(...(await sliceLines(tx, order, survivor)));
    const lotIds: string[] = [];
    for (const slice of toCancel) lotIds.push(...(await committedAllocations(tx, order, slice)).map((a) => a.lotId));
    const survivorVariants = [...new Set(lines.map((l) => l.variantId))];
    if (survivorVariants.length > 0) {
      lotIds.push(...(await tx.inventoryLot.findMany({ where: { variantId: { in: survivorVariants } }, select: { id: true } })).map((l) => l.id));
    }
    await lockLots(tx, lotIds);

    // Every stock move before the receipt and refund cases (DR-011).
    const pending: { slice: VendorOrder; dropRwf: bigint }[] = [];
    for (const slice of toCancel) {
      const step = await cancelSliceState(tx, order, slice, reason, actor, settings);
      order = step.order;
      pending.push({ slice, dropRwf: step.dropRwf });
    }

    let allocated = false;
    if (survivors.length > 0) {
      const committed = await tx.allocation.findMany({ where: { orderLineId: { in: lines.map((l) => l.id) }, state: "COMMITTED" } });
      const demand = lines
        .map((l) => ({ orderLineId: l.id, variantId: l.variantId, quantity: l.quantity - committed.filter((a) => a.orderLineId === l.id).reduce((n, a) => n + a.quantity, 0) }))
        .filter((d) => d.quantity > 0);
      allocated = await reallocateAndCommit(tx, {
        orderId: order.id,
        lines: demand,
        scope: { locationId: settings.activeLocationId, todayKigali: kigaliToday(now()) },
        actor,
      });
    }

    // F1 once, after the last named slice is cancelled (not when the order ends).
    const orderCancelled = survivors.length === 0;
    const needsShopperChoice = orderCancelled || pending.length === 0
      ? false
      : await openShopperChoiceIfNeeded(tx, order.id, pending.map((p) => p.slice.id), actor, requestId);
    const cancelled: StockHoldResult["cancelled"] = [];
    for (const [index, step] of pending.entries()) {
      const lastSlice = orderCancelled && index === pending.length - 1;
      cancelled.push({ vendorOrderId: step.slice.id, ...(await finishSliceCancel(tx, { orderId: order.id, ...step, lastSlice, needsShopperChoice, reason, actor, requestId })) });
    }
    if (allocated) {
      await tx.order.update({ where: { id: order.id }, data: { state: "PAID", holdReason: null, version: { increment: 1 } } });
      await syncFirstPartySlices(tx, order.id);
      await wakeShopSlices(tx, order.id, toWake, settings);
      await queueAlerts(tx, order.id, "CONFIRMED");
    }
    const state = (await tx.order.findUniqueOrThrow({ where: { id: order.id }, select: { state: true } })).state;
    const result: StockHoldResult = { state, allocated, orderCancelled, needsShopperChoice, cancelled };
    const resultId = randomUUID();
    await audit(tx, { actor, entityType: "order", entityId: order.id, action: STOCK_HOLD_RESOLVED, before, after: { resultId, ...result }, reason, requestId });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "stock_hold_resolution", resourceId: resultId, responseStatus: 200 });
    return result;
  });
}
