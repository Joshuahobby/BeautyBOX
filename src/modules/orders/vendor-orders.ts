import "server-only";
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
