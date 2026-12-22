import "server-only";
import type { Tx } from "@/server/db";
import { SYSTEM_ACTOR, audit } from "@/modules/audit/audit";
import type { VendorOrderState } from "@/generated/prisma/client";
import { currentSettings } from "@/modules/settings/settings";
import { lockSellers } from "@/modules/shared/locks";
import { holdHoursFor, postLedgerEntry } from "./ledger";

const HOUR_MS = 3_600_000;

/** The slice states in which the goods are with the rider: the only ones that earn at delivery. */
const WITH_RIDER: readonly VendorOrderState[] = ["PICKED_UP", "IN_TRANSIT"];

/**
 * Delivery confirmed (spec §4.3.E): every current, live THIRD_PARTY slice of the order that is
 * with the rider (PICKED_UP or IN_TRANSIT) is marked DELIVERED with the server confirmation
 * time and its payout hold, and its seller net is posted as a held EARNING
 * (`earning:{sliceId}`), available at `confirmedAt + hold`. Any other live slice is left
 * unchanged, earns nothing and is audited as VENDOR_ORDER_EARNING_SKIPPED.
 * `confirmedAt` is the server clock, never the staff-entered occurredAt.
 *
 * `vendorOrderIds` limits all of this to the slices that rode the delivered rider trip (a split
 * order, SPLIT_OVERRIDE): a slice outside the list is on another trip, so it is neither marked
 * delivered, nor earned, nor audited as skipped; its own trip's confirmation handles it. Leave it
 * out when one trip carried the whole order.
 *
 * Call it inside the confirming transaction, with the order and its slices locked
 * (lockOrderAggregate). It locks the sellers itself, in ascending id (DR-011: sellers come
 * after orders and slices). A slice already confirmed is left as it is, so a replay writes
 * no earning and no second skip audit. Returns the number of earnings posted.
 */
export async function postDeliveryEarnings(
  tx: Tx,
  orderId: string,
  confirmedAt: Date,
  options: { vendorOrderIds?: readonly string[] } = {},
): Promise<number> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { snapshotRevision: true } });
  const slices = await tx.vendorOrder.findMany({
    where: {
      orderId,
      ...(options.vendorOrderIds ? { id: { in: [...options.vendorOrderIds] } } : {}),
      snapshotRevision: order.snapshotRevision,
      supersededAt: null,
      cancelledAt: null,
      sellerType: "THIRD_PARTY",
      state: { not: "CANCELLED_BEFORE_PICKUP" },
      deliveredConfirmedAt: null,
    },
    orderBy: { id: "asc" },
  });
  // A seller earns only for goods it handed to a rider. A slice still with the seller (or on
  // hold, DR-175) is left as it is and earns nothing; the skip is audited for Ops. The rest of
  // the bag is still delivered.
  const withRider = slices.filter((slice) => WITH_RIDER.includes(slice.state));
  for (const slice of slices) {
    if (WITH_RIDER.includes(slice.state)) continue;
    // The skip is marked on the slice itself, so the operations summary can count it and raise
    // VENDOR_EARNINGS_SKIPPED (ops/summary.ts). Set once: a replay keeps the first delivery's time.
    if (slice.earningsSkippedAt === null) {
      await tx.vendorOrder.update({ where: { id: slice.id }, data: { earningsSkippedAt: confirmedAt } });
    }
    // Once per slice: a replay finds the slice still unconfirmed, but its skip is already recorded.
    if ((await tx.auditEvent.count({ where: { entityType: "vendor_order", entityId: slice.id, action: "VENDOR_ORDER_EARNING_SKIPPED" } })) > 0) continue;
    await audit(tx, {
      actor: SYSTEM_ACTOR,
      entityType: "vendor_order",
      entityId: slice.id,
      action: "VENDOR_ORDER_EARNING_SKIPPED",
      before: { orderId, sliceId: slice.id, state: slice.state },
      after: { orderId, sliceId: slice.id, state: slice.state },
      reason: "The order was delivered but this shop's slice was not with the rider, so no earning was posted.",
    });
  }
  if (withRider.length === 0) return 0;

  const sellers = await lockSellers(tx, withRider.map((slice) => slice.sellerId));
  const settings = await currentSettings(tx);
  // One hold per seller: a seller losing "Faster payout" is audited once, whatever its slice count.
  const holds = new Map<string, number>();
  for (const seller of sellers) holds.set(seller.id, await holdHoursFor(tx, seller, settings, confirmedAt));

  let posted = 0;
  for (const slice of withRider) {
    if (slice.vendorNetRwf === null) throw new Error(`Vendor order ${slice.id} has no commission snapshot.`);
    const hold = holds.get(slice.sellerId)!;
    await tx.vendorOrder.update({
      where: { id: slice.id },
      data: { state: "DELIVERED", deliveredConfirmedAt: confirmedAt, payoutHoldHoursSnapshot: hold, version: { increment: 1 }, updatedAt: confirmedAt },
    });
    const { created } = await postLedgerEntry(tx, {
      sellerId: slice.sellerId,
      type: "EARNING",
      amountRwf: slice.vendorNetRwf,
      availableAt: new Date(confirmedAt.getTime() + hold * HOUR_MS),
      dedupeKey: `earning:${slice.id}`,
      vendorOrderId: slice.id,
    });
    if (created) posted += 1;
  }
  return posted;
}
