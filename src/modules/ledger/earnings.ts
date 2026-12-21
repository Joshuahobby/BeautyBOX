import "server-only";
import type { Tx } from "@/server/db";
import { SYSTEM_ACTOR, audit } from "@/modules/audit/audit";
import { canMoveSlice } from "@/modules/orders/vendor-orders";
import { currentSettings } from "@/modules/settings/settings";
import { lockSellers } from "@/modules/shared/locks";
import { holdHoursFor, postLedgerEntry } from "./ledger";

const HOUR_MS = 3_600_000;

/**
 * Delivery confirmed (spec §4.3.E): every current, live THIRD_PARTY slice of the order is
 * marked DELIVERED with the server confirmation time and its payout hold, and its seller net
 * is posted as a held EARNING (`earning:{sliceId}`), available at `confirmedAt + hold`.
 * `confirmedAt` is the server clock, never the staff-entered occurredAt.
 *
 * Call it inside the confirming transaction, with the order and its slices locked
 * (lockOrderAggregate). It locks the sellers itself, in ascending id (DR-011: sellers come
 * after orders and slices). A slice already confirmed is left as it is, so a replay writes
 * nothing. Returns the number of earnings posted.
 */
export async function postDeliveryEarnings(tx: Tx, orderId: string, confirmedAt: Date): Promise<number> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { snapshotRevision: true } });
  const slices = await tx.vendorOrder.findMany({
    where: {
      orderId,
      snapshotRevision: order.snapshotRevision,
      supersededAt: null,
      cancelledAt: null,
      sellerType: "THIRD_PARTY",
      state: { not: "CANCELLED_BEFORE_PICKUP" },
      deliveredConfirmedAt: null,
    },
    orderBy: { id: "asc" },
  });
  if (slices.length === 0) return 0;

  const sellers = await lockSellers(tx, slices.map((slice) => slice.sellerId));
  const settings = await currentSettings(tx);
  // One hold per seller: a seller losing "Faster payout" is audited once, whatever its slice count.
  const holds = new Map<string, number>();
  for (const seller of sellers) holds.set(seller.id, await holdHoursFor(tx, seller, settings, confirmedAt));

  let posted = 0;
  for (const slice of slices) {
    if (slice.vendorNetRwf === null) throw new Error(`Vendor order ${slice.id} has no commission snapshot.`);
    const hold = holds.get(slice.sellerId)!;
    await tx.vendorOrder.update({
      where: { id: slice.id },
      data: { state: "DELIVERED", deliveredConfirmedAt: confirmedAt, payoutHoldHoursSnapshot: hold, version: { increment: 1 }, updatedAt: confirmedAt },
    });
    if (slice.state !== "DELIVERED" && !canMoveSlice(slice.state, "DELIVERED")) {
      // The order was delivered as a whole; a slice that lagged behind is brought along and recorded.
      await audit(tx, {
        actor: SYSTEM_ACTOR,
        entityType: "vendor_order",
        entityId: slice.id,
        action: "VENDOR_ORDER_SLICE_RECONCILED",
        before: { orderId, sliceId: slice.id, state: slice.state },
        after: { orderId, sliceId: slice.id, state: "DELIVERED" },
        reason: "The third-party slice was not in transit when its order was delivered and was set to match it.",
      });
    }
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
