import "server-only";
import type { DeliveryState, Order, SettingsVersion, VendorOrderState } from "@/generated/prisma/client";
import type { Tx } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { SYSTEM_ACTOR, audit } from "@/modules/audit/audit";
import { currentSettings } from "@/modules/settings/settings";
import { commissionFor } from "@/modules/shared/money-split";

// Vendor Order slices (Phase 2 M2a, spec §4.2 M2 and §4.3.D). Each order snapshot revision
// is split into one slice per seller in commerce.vendor_orders. A new revision marks the
// earlier revisions' slices superseded and never rewrites them. While marketplaceEnabled is
// false every slice is the shop's own (FIRST_PARTY). M3b-1 (DR-184): a bag quoted with one
// delivery leg per seller may hold several sellers' slices (allowMultiSeller).

/**
 * The audit action written when a shop's part of a paid order is put on hold because the shop had stopped
 * taking orders when the payment was confirmed (orders/stopped-shops.ts, DR-219).
 */
export const VENDOR_ORDER_HELD_SHOP_STOPPED = "VENDOR_ORDER_HELD_SHOP_STOPPED";

/** Whether any of these slices was put on hold for a shop that had stopped taking orders (DR-219). */
export async function anyHeldForStoppedShop(tx: Tx, vendorOrderIds: readonly string[]): Promise<boolean> {
  if (vendorOrderIds.length === 0) return false;
  const held = await tx.auditEvent.count({ where: { entityType: "vendor_order", entityId: { in: [...vendorOrderIds] }, action: VENDOR_ORDER_HELD_SHOP_STOPPED } });
  return held > 0;
}

/** The audit action written when a shop's open part of an order ends because the whole order was cancelled. */
export const VENDOR_ORDER_ENDED_WITH_ORDER = "VENDOR_ORDER_ENDED_WITH_ORDER";
/**
 * Stored on a shop's part that ended with its order, where the shop and staff read it. A fixed sentence:
 * the reason staff type when they cancel an order can name the shopper, and the shop must not read that.
 */
export const ORDER_CANCELLED_REASON = "BeautyBOX cancelled the whole order.";

// The states in which a marketplace shop can see a part and nothing of it is with a rider yet.
const ENDS_WITH_ORDER: readonly VendorOrderState[] = ["PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP", "ON_HOLD"];

/**
 * Ends every marketplace shop's open part of an order that is cancelled as a whole, in the transaction
 * that cancels it (cancelOrder, which holds the order). Only the part's own row changes, with one audit
 * event per part: the cancellation has already given back the order's stock, cancelled the pickup stops
 * and owes the whole payment, so no stock moves and no refund is recorded here. Without this the shop
 * would go on seeing the part as waiting or open, with buttons the server refuses.
 *
 * A part that is still AWAITING_PAYMENT stays as it is: a shop never sees an unpaid part, and ending it
 * would put an order nobody paid for in the shop's list. A part with a rider cannot be here, because
 * cancelOrder refuses once anything was collected. BeautyBOX's own parts follow the order through
 * syncFirstPartySlices.
 */
export async function endShopSlicesWithOrder(tx: Tx, order: { id: string; snapshotRevision: number }, actor: Parameters<typeof audit>[1]["actor"]): Promise<number> {
  const open = await tx.vendorOrder.findMany({
    where: { orderId: order.id, snapshotRevision: order.snapshotRevision, supersededAt: null, sellerType: "THIRD_PARTY", state: { in: [...ENDS_WITH_ORDER] } },
    orderBy: { id: "asc" },
    select: { id: true, state: true },
  });
  const at = now();
  for (const slice of open) {
    await tx.vendorOrder.update({
      where: { id: slice.id },
      data: { state: "CANCELLED_BEFORE_PICKUP", cancelledAt: at, cancellationReason: ORDER_CANCELLED_REASON, version: { increment: 1 }, updatedAt: at },
    });
    await audit(tx, {
      actor,
      entityType: "vendor_order",
      entityId: slice.id,
      action: VENDOR_ORDER_ENDED_WITH_ORDER,
      before: { orderId: order.id, state: slice.state },
      after: { orderId: order.id, state: "CANCELLED_BEFORE_PICKUP", orderState: "CANCELLED" },
      reason: ORDER_CANCELLED_REASON,
    });
  }
  return open.length;
}

export type SliceLine = { sellerId: string; lineTotalRwf: bigint };
export type PlannedSlice = { sellerId: string; sliceIndex: number; subtotalRwf: bigint; lineCount: number };

const NOT_SOLD_HERE = "Some items in your basket can't be bought here yet. Remove them to continue.";

/**
 * Groups a revision's lines by seller. The order's own seller is slice 1; other sellers
 * follow in ascending seller id, so the same lines always get the same slice numbers.
 *
 * Another seller's line is refused unless the caller passes `allowMultiSeller` (M3b-1): only
 * startPayment does, for a bag whose quote has a delivery leg for every seller.
 */
export function planSlices(lines: readonly SliceLine[], orderSellerId: string, options: { allowMultiSeller?: boolean } = {}): PlannedSlice[] {
  // M2a: third-party goods must never reach checkout while slices are first-party only.
  if (options.allowMultiSeller !== true && lines.some((line) => line.sellerId !== orderSellerId)) {
    throw new DomainError("ACTION_NOT_ALLOWED", NOT_SOLD_HERE);
  }
  const totals = new Map<string, { subtotalRwf: bigint; lineCount: number }>();
  for (const line of lines) {
    const total = totals.get(line.sellerId) ?? { subtotalRwf: 0n, lineCount: 0 };
    total.subtotalRwf += line.lineTotalRwf;
    total.lineCount += 1;
    totals.set(line.sellerId, total);
  }
  const others = [...totals.keys()].filter((id) => id !== orderSellerId).sort();
  const sellers = totals.has(orderSellerId) ? [orderSellerId, ...others] : others;
  return sellers.map((sellerId, i) => ({ sellerId, sliceIndex: i + 1, ...totals.get(sellerId)! }));
}

/** Commission rounding rule "LR1": `(subtotal * bps + 5000) / 10000`, checked by vendor_orders_commission_formula. */
const COMMISSION_RULE = "LR1";

/** `BB-XXXX-XXXX-R{revision}-{sliceIndex}`, matching the vendor_orders_reference_format CHECK. */
export function vendorOrderReference(orderReference: string, snapshotRevision: number, sliceIndex: number): string {
  if (!Number.isInteger(snapshotRevision) || snapshotRevision < 1) throw new RangeError("snapshotRevision must be a positive integer");
  if (!Number.isInteger(sliceIndex) || sliceIndex < 1) throw new RangeError("sliceIndex must be a positive integer");
  return `${orderReference}-R${snapshotRevision}-${sliceIndex}`;
}

/**
 * Writes the slices of one order revision from its order_lines (seller read through
 * variants → products), after marking the slices of earlier revisions superseded. Call it
 * inside the transaction that wrote the revision, with the order row already locked.
 *
 * `allowMultiSeller` (M3b-1) lets the revision hold other sellers' lines. Even then a shop's
 * line is refused while the marketplace is off, and so is a line of a BeautyBOX seller other
 * than the order's own. `legDeliveryRwf` is each seller's own delivery leg fee from the quote
 * (DeliveryQuoteLeg.legBandFeeRwf); when it is given, every slice must have one.
 */
export async function writeRevisionSlices(
  tx: Tx,
  input: {
    orderId: string;
    orderReference: string;
    snapshotRevision: number;
    orderSellerId: string;
    allowMultiSeller?: boolean;
    legDeliveryRwf?: ReadonlyMap<string, bigint>;
  },
): Promise<void> {
  const lines = await tx.$queryRaw<{ seller_id: string; line_total_rwf: bigint }[]>`
    SELECT p.seller_id, ol.line_total_rwf
      FROM commerce.order_lines ol
      JOIN commerce.variants v ON v.id = ol.variant_id
      JOIN commerce.products p ON p.id = v.product_id
     WHERE ol.order_id = ${input.orderId}::uuid AND ol.snapshot_revision = ${input.snapshotRevision}`;
  if (lines.length === 0) throw new Error("An order revision without lines cannot be sliced.");
  const plan = planSlices(lines.map((l) => ({ sellerId: l.seller_id, lineTotalRwf: l.line_total_rwf })), input.orderSellerId, {
    allowMultiSeller: input.allowMultiSeller,
  });
  const sellers = await tx.seller.findMany({
    where: { id: { in: plan.map((s) => s.sellerId) } },
    select: { id: true, type: true, commissionBpsOverride: true },
  });
  const sellerById = new Map(sellers.map((s) => [s.id, s]));
  // M3a: the commission snapshot is written explicitly (the fill trigger only covers M2c
  // inserts). BeautyBOX's own slices take 0 bps; a third-party slice takes its shop's
  // override, else the settings default, read only when such a slice exists.
  const settings = sellers.some((s) => s.type === "THIRD_PARTY") ? await currentSettings(tx) : null;
  const defaultBps = settings?.defaultCommissionBps ?? 0;
  if (input.allowMultiSeller === true) {
    // Read in this transaction: a marketplace switched off since the quote sells no shop's goods.
    const refused = sellers.some((s) => (s.type === "THIRD_PARTY" ? settings?.marketplaceEnabled !== true : s.id !== input.orderSellerId));
    if (refused) throw new DomainError("ACTION_NOT_ALLOWED", NOT_SOLD_HERE);
  }
  if (input.legDeliveryRwf && plan.some((slice) => !input.legDeliveryRwf!.has(slice.sellerId))) {
    throw new Error("Every slice of a multi-origin order needs its seller's delivery leg.");
  }

  const at = now();
  await tx.vendorOrder.updateMany({
    where: { orderId: input.orderId, snapshotRevision: { lt: input.snapshotRevision }, supersededAt: null },
    data: { supersededAt: at, version: { increment: 1 } },
  });
  await tx.vendorOrder.createMany({
    data: plan.map((slice) => {
      const seller = sellerById.get(slice.sellerId)!;
      const commissionBps = seller.type === "FIRST_PARTY" ? 0 : (seller.commissionBpsOverride ?? defaultBps);
      const commissionRwf = commissionFor(slice.subtotalRwf, commissionBps);
      return {
        orderId: input.orderId,
        snapshotRevision: input.snapshotRevision,
        sellerId: slice.sellerId,
        sellerType: seller.type,
        sliceIndex: slice.sliceIndex,
        reference: vendorOrderReference(input.orderReference, input.snapshotRevision, slice.sliceIndex),
        subtotalRwf: slice.subtotalRwf,
        lineCount: slice.lineCount,
        commissionBps,
        commissionRwf,
        vendorNetRwf: slice.subtotalRwf - commissionRwf,
        commissionRule: COMMISSION_RULE,
        legDeliveryRwf: input.legDeliveryRwf?.get(slice.sellerId) ?? null,
        createdAt: at,
        updatedAt: at,
      };
    }),
  });
}

/**
 * DR-156: the state a FIRST_PARTY slice takes for its order's state. BeautyBOX accepts its
 * own paid orders at once (managed in /staff/orders), so a first-party slice never waits in
 * PAID_PENDING_ACCEPT, and a rider hand-over goes straight to IN_TRANSIT.
 */
export function firstPartySliceState(order: Pick<Order, "state">): VendorOrderState {
  switch (order.state) {
    case "AWAITING_PAYMENT":
      return "AWAITING_PAYMENT";
    case "PAID":
    case "PREPARING":
      return "ACCEPTED";
    case "ON_HOLD":
      return "ON_HOLD";
    case "DISPATCHED":
      return "IN_TRANSIT";
    case "DELIVERED":
      return "DELIVERED";
    case "CANCELLED":
      return "CANCELLED_BEFORE_PICKUP";
  }
}

// Spec §4.3.D: AWAITING_PAYMENT -> PAID_PENDING_ACCEPT -> ACCEPTED -> READY_FOR_PICKUP ->
// PICKED_UP -> IN_TRANSIT -> DELIVERED, with CANCELLED_BEFORE_PICKUP and ON_HOLD off the
// path before pickup. First-party slices skip PAID_PENDING_ACCEPT and the pickup states.
// DELIVERED and CANCELLED_BEFORE_PICKUP are final.
const SLICE_MOVES: Record<VendorOrderState, readonly VendorOrderState[]> = {
  AWAITING_PAYMENT: ["PAID_PENDING_ACCEPT", "ACCEPTED", "ON_HOLD", "CANCELLED_BEFORE_PICKUP"],
  PAID_PENDING_ACCEPT: ["ACCEPTED", "ON_HOLD", "CANCELLED_BEFORE_PICKUP"],
  ACCEPTED: ["READY_FOR_PICKUP", "IN_TRANSIT", "ON_HOLD", "CANCELLED_BEFORE_PICKUP"],
  READY_FOR_PICKUP: ["PICKED_UP", "ON_HOLD", "CANCELLED_BEFORE_PICKUP"],
  PICKED_UP: ["IN_TRANSIT"],
  IN_TRANSIT: ["DELIVERED"],
  ON_HOLD: ["ACCEPTED", "CANCELLED_BEFORE_PICKUP"],
  DELIVERED: [],
  CANCELLED_BEFORE_PICKUP: [],
};

export function canMoveSlice(from: VendorOrderState, to: VendorOrderState): boolean {
  return SLICE_MOVES[from].includes(to);
}

/**
 * Starts a shop slice's acceptance clock and returns its cancel deadline: startVendorOrderSla in
 * orders/sla.ts. It is handed in, not imported: sla.ts already imports this module (through
 * shared/locks.ts and slice-commands.ts), and this module stays free of import cycles.
 */
export type StartSliceSla = (tx: Tx, slice: { id: string; sellerId: string }, startedAt: Date, settings: SettingsVersion) => Promise<Date>;

/**
 * Opens the shops' slices of a paid, fully allocated order: every THIRD_PARTY slice of the
 * order's current revision that is still AWAITING_PAYMENT moves to PAID_PENDING_ACCEPT and its
 * acceptance clock starts at `paidAt` (`startSla`, which is startVendorOrderSla): slaDeadlineAt is
 * the cancel deadline, twice settings.vendorAcceptSlaMinutes in the shop's open minutes, and the
 * slice's first SLA check and its seller notice are queued, each once per slice (DR-175).
 * Call it with the order and its slices locked (lockVendorOrders). Returns the slices it opened,
 * in id order; a slice that is already open, on hold or cancelled is left alone, so running it
 * again opens nothing.
 */
export async function openThirdPartySlices(tx: Tx, orderId: string, paidAt: Date, startSla: StartSliceSla): Promise<{ id: string; sellerId: string }[]> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { snapshotRevision: true } });
  const slices = await tx.vendorOrder.findMany({
    where: { orderId, snapshotRevision: order.snapshotRevision, supersededAt: null, sellerType: "THIRD_PARTY", state: "AWAITING_PAYMENT" },
    orderBy: { id: "asc" },
    select: { id: true, sellerId: true },
  });
  if (slices.length === 0) return [];
  const settings = await currentSettings(tx);
  for (const slice of slices) {
    // Each shop has its own opening hours, so each slice has its own deadline.
    const slaDeadlineAt = await startSla(tx, slice, paidAt, settings);
    await tx.vendorOrder.update({
      where: { id: slice.id },
      data: { state: "PAID_PENDING_ACCEPT", slaDeadlineAt, slaNudgeSentAt: null, slaAlertSentAt: null, version: { increment: 1 }, updatedAt: paidAt },
    });
  }
  return slices;
}

/**
 * DR-011 position of vendor_orders: after the order row, before payment attempts. Locks
 * every slice of the order, in id order, so concurrent writers queue the same way.
 */
export async function lockVendorOrders(tx: Tx, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM commerce.vendor_orders WHERE order_id = ${orderId}::uuid ORDER BY id FOR UPDATE`;
}

/**
 * Brings the current revision's FIRST_PARTY slices to firstPartySliceState(order). Call it
 * after every write of the order row (a state change or a payment-state-only change), in the
 * same transaction, with the order and its slices locked (lockVendorOrders). Only slices of
 * the order's own snapshot revision that are not superseded are touched: the M1 build can
 * write a new revision without marking the older slices superseded. Idempotent, so a later backfill can reuse it.
 *
 * DR-156 (ruling R6): while marketplaceEnabled is false, first-party slices are shadow data
 * and never veto an order transition. A slice that lags behind (for example after an M1-build
 * hand-over during a rollback) is set straight to the mapped state, and a move that
 * canMoveSlice would refuse is recorded in the audit log instead of failing the command.
 *
 * Rider trips (M3b-1, DR-185): an order split over several trips is DISPATCHED from its first
 * handover until its last delivery, so while it is DISPATCHED a first-party slice with a pickup
 * stop follows the trip that stop is on, not the order: ACCEPTED until that trip is handed over,
 * IN_TRANSIT while it is out, DELIVERED once it is delivered. Whoever calls this for a dispatched
 * order holds the order lock, which every trip command takes first. A slice without a stop (every
 * Phase 1 order) follows the order as before.
 *
 * `vendorOrderIds` limits the sync to those slices: delivery confirmation passes the slices that
 * rode the delivered trip. Leave it out to bring every first-party slice of the order up to date.
 */
export async function syncFirstPartySlices(tx: Tx, orderId: string, options: { vendorOrderIds?: readonly string[] } = {}): Promise<void> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { state: true, snapshotRevision: true } });
  const slices = await tx.vendorOrder.findMany({
    where: {
      orderId,
      ...(options.vendorOrderIds ? { id: { in: [...options.vendorOrderIds] } } : {}),
      snapshotRevision: order.snapshotRevision,
      supersededAt: null,
      sellerType: "FIRST_PARTY",
    },
    orderBy: { id: "asc" },
  });
  if (slices.length === 0) return;
  const tripOf = new Map<string, { state: DeliveryState; collectedAt: Date | null }>();
  if (order.state === "DISPATCHED") {
    const stops = await tx.fulfillmentStop.findMany({
      where: { orderId, vendorOrderId: { in: slices.map((slice) => slice.id) }, state: { not: "CANCELLED" } },
      select: { vendorOrderId: true, fulfillment: { select: { state: true, collectedAt: true } } },
    });
    for (const stop of stops) tripOf.set(stop.vendorOrderId, stop.fulfillment);
  }
  const at = now();
  for (const slice of slices) {
    const trip = tripOf.get(slice.id);
    const target: VendorOrderState = !trip
      ? firstPartySliceState(order)
      : trip.state === "DELIVERED"
        ? "DELIVERED"
        : trip.collectedAt !== null
          ? "IN_TRANSIT"
          : "ACCEPTED";
    // A slice cancelled on its own (cancelVendorOrder, resolveStockHold) stays cancelled whatever
    // the order does next: its stock is released and its refund is owed.
    if (slice.state === "CANCELLED_BEFORE_PICKUP") continue;
    const missingAcceptedAt = target === "ACCEPTED" && slice.acceptedAt === null;
    if (slice.state === target && !missingAcceptedAt) continue;
    await tx.vendorOrder.update({
      where: { id: slice.id },
      data: { state: target, ...(missingAcceptedAt ? { acceptedAt: at } : {}), version: { increment: 1 }, updatedAt: at },
    });
    if (slice.state !== target && !canMoveSlice(slice.state, target)) {
      await audit(tx, {
        actor: SYSTEM_ACTOR,
        entityType: "vendor_order",
        entityId: slice.id,
        action: "VENDOR_ORDER_SLICE_RECONCILED",
        before: { orderId, sliceId: slice.id, state: slice.state },
        after: { orderId, sliceId: slice.id, state: target },
        reason: "The first-party slice did not match its order and was set to match it.",
      });
    }
  }
}
