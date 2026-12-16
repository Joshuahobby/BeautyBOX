import "server-only";
import type { Order, VendorOrderState } from "@/generated/prisma/client";
import type { Tx } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";

// Vendor Order slices (Phase 2 M2a, spec §4.2 M2 and §4.3.D). Each order snapshot revision
// is split into one slice per seller in commerce.vendor_orders. A new revision marks the
// earlier revisions' slices superseded and never rewrites them. While marketplaceEnabled is
// false every slice is the shop's own (FIRST_PARTY); M3b lifts the one-seller guard below.

export type SliceLine = { sellerId: string; lineTotalRwf: bigint };
export type PlannedSlice = { sellerId: string; sliceIndex: number; subtotalRwf: bigint; lineCount: number };

/**
 * Groups a revision's lines by seller. The order's own seller is slice 1; other sellers
 * follow in ascending seller id, so the same lines always get the same slice numbers.
 */
export function planSlices(lines: readonly SliceLine[], orderSellerId: string): PlannedSlice[] {
  // M2a: third-party goods must never reach checkout while slices are first-party only.
  if (lines.some((line) => line.sellerId !== orderSellerId)) {
    throw new DomainError("ACTION_NOT_ALLOWED", "Some items in your basket can't be bought here yet. Remove them to continue.");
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
 */
export async function writeRevisionSlices(
  tx: Tx,
  input: { orderId: string; orderReference: string; snapshotRevision: number; orderSellerId: string },
): Promise<void> {
  const lines = await tx.$queryRaw<{ seller_id: string; line_total_rwf: bigint }[]>`
    SELECT p.seller_id, ol.line_total_rwf
      FROM commerce.order_lines ol
      JOIN commerce.variants v ON v.id = ol.variant_id
      JOIN commerce.products p ON p.id = v.product_id
     WHERE ol.order_id = ${input.orderId}::uuid AND ol.snapshot_revision = ${input.snapshotRevision}`;
  if (lines.length === 0) throw new Error("An order revision without lines cannot be sliced.");
  const plan = planSlices(lines.map((l) => ({ sellerId: l.seller_id, lineTotalRwf: l.line_total_rwf })), input.orderSellerId);
  const sellers = await tx.seller.findMany({ where: { id: { in: plan.map((s) => s.sellerId) } }, select: { id: true, type: true } });
  const sellerType = new Map(sellers.map((s) => [s.id, s.type]));

  const at = now();
  await tx.vendorOrder.updateMany({
    where: { orderId: input.orderId, snapshotRevision: { lt: input.snapshotRevision }, supersededAt: null },
    data: { supersededAt: at, version: { increment: 1 } },
  });
  await tx.vendorOrder.createMany({
    data: plan.map((slice) => ({
      orderId: input.orderId,
      snapshotRevision: input.snapshotRevision,
      sellerId: slice.sellerId,
      sellerType: sellerType.get(slice.sellerId)!,
      sliceIndex: slice.sliceIndex,
      reference: vendorOrderReference(input.orderReference, input.snapshotRevision, slice.sliceIndex),
      subtotalRwf: slice.subtotalRwf,
      lineCount: slice.lineCount,
      createdAt: at,
      updatedAt: at,
    })),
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
 * DR-011 position of vendor_orders: after the order row, before payment attempts. Locks
 * every slice of the order, in id order, so concurrent writers queue the same way.
 */
export async function lockVendorOrders(tx: Tx, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM commerce.vendor_orders WHERE order_id = ${orderId}::uuid ORDER BY id FOR UPDATE`;
}

/**
 * Brings the current revision's FIRST_PARTY slices to firstPartySliceState(order). Call it
 * after every write of order.state, in the same transaction, with the order and its slices
 * locked (lockVendorOrders). Superseded slices are never touched. Idempotent: a slice
 * already in the mapped state is left as it is, so a later backfill can reuse it.
 */
export async function syncFirstPartySlices(tx: Tx, orderId: string): Promise<void> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { state: true } });
  const target = firstPartySliceState(order);
  const stale = await tx.vendorOrder.findMany({
    where: { orderId, supersededAt: null, sellerType: "FIRST_PARTY", state: { not: target } },
    orderBy: { id: "asc" },
  });
  if (stale.length === 0) return;
  if (stale.some((slice) => !canMoveSlice(slice.state, target))) {
    throw new DomainError("ACTION_NOT_ALLOWED", "This order's shop record has already moved on and cannot change back. Reload to see its current state.");
  }
  const at = now();
  for (const slice of stale) {
    await tx.vendorOrder.update({
      where: { id: slice.id },
      data: {
        state: target,
        ...(target === "ACCEPTED" && slice.acceptedAt === null ? { acceptedAt: at } : {}),
        version: { increment: 1 },
        updatedAt: at,
      },
    });
  }
}
