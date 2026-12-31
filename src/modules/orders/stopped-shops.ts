import "server-only";
import type { Seller } from "@/generated/prisma/client";
import { db, transaction, type Tx } from "@/server/db";
import { SYSTEM_ACTOR, audit } from "@/modules/audit/audit";
import { enqueueJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import { now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { lockOrderAggregate, lockSellersShared, setCommandTimeouts } from "@/modules/shared/locks";
import { takesNewOrders } from "@/modules/vendors/standing";
import { paymentUnfinished } from "./sla";
import { cancelVendorOrder } from "./slice-commands";
import { VENDOR_ORDER_HELD_SHOP_STOPPED } from "./vendor-orders";

// A payment and a shop that stops taking orders (DR-219). A shop is closed, suspended or paused under
// its seller lock. A payment takes the same lock, shared, as its last lock, and reads the shop under it:
//
// - when the payment starts (payments/start-payment.ts): a shop of the bag that no longer takes orders
//   refuses the payment before any money is asked for, as a basket whose stock changed is refused;
// - when the payment is confirmed (payments/outcomes.ts): the money is collected by then, so the order is
//   paid, but a shop that stopped in between does not get its slice. The slice is put on hold here, with
//   no acceptance clock, rider stop or "new paid order" notice, and a job cancels it at once as the system:
//   its stock goes back, its refund is owed, and the rest of the order goes on (or the order is cancelled
//   with its last slice), exactly as when a shop does not accept in time. The same is done when the paid
//   order cannot be given its stock and waits for staff (a stock hold): the hold is resolved without the
//   shop that had stopped (resolveStockHold never opens a part held here).
//
// The shop is not asked to do anything with a held part, but it can see it among its orders, on hold and
// then cancelled with the reason below.
//
// Whichever of the two commits first is what the other one sees. A shop that stops after the payment was
// confirmed is not this module's business: its slice is open, and the spec's rules for paid orders in
// flight apply (a closing is refused, a paused shop finishes its paid orders, Operations cancels a
// suspended shop's items).

export { VENDOR_ORDER_HELD_SHOP_STOPPED };
export const VENDOR_ORDER_HELD_ENDED_WITH_ORDER = "VENDOR_ORDER_HELD_ENDED_WITH_ORDER";
export const SHOP_STOPPED_CANCEL_REFUSED = "SHOP_STOPPED_CANCEL_REFUSED";
/** Stored on the cancelled slice, where the shop and staff read it. */
export const SHOP_STOPPED_REASON = "The shop was not taking orders when the payment was confirmed.";

/** The job that cancels a held slice. It runs as a VENDOR_ORDER_SLA_CHECK, told apart by this key (jobs/worker.ts). */
export const shopStoppedCancelKey = (vendorOrderId: string) => `vendor-order-shop-stopped:${vendorOrderId}`;
export const isShopStoppedCancel = (job: Pick<ClaimedJob, "uniqueIntentKey" | "entityId">) => job.uniqueIntentKey === shopStoppedCancelKey(job.entityId);

/**
 * Holds the given shops as they are until the transaction ends (a shared seller lock, the last lock of
 * DR-011) and returns those that no longer take new orders. Call it after every other lock of the command.
 */
export async function shopsNotTakingOrders(tx: Tx, sellerIds: string[]): Promise<Seller[]> {
  return (await lockSellersShared(tx, sellerIds)).filter((shop) => !takesNewOrders(shop));
}

/**
 * For an order whose payment has just been applied, whether its stock was allocated or it waits on a stock
 * hold: puts on hold every marketplace shop's slice that is still AWAITING_PAYMENT and whose shop stopped
 * taking orders before this payment was confirmed, and queues its cancellation. Call it before
 * openThirdPartySlices, which then opens only the other shops' slices, with the order and its slices locked
 * and after every other lock of the command (it locks the sellers). Returns the held slice ids, in id
 * order. Running it again holds nothing more.
 */
export async function holdStoppedShopSlices(tx: Tx, orderId: string, at: Date): Promise<string[]> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { snapshotRevision: true } });
  const slices = await tx.vendorOrder.findMany({
    where: { orderId, snapshotRevision: order.snapshotRevision, supersededAt: null, sellerType: "THIRD_PARTY", state: "AWAITING_PAYMENT" },
    orderBy: { id: "asc" },
    select: { id: true, sellerId: true, state: true },
  });
  if (slices.length === 0) return [];
  const stopped = new Map((await shopsNotTakingOrders(tx, slices.map((slice) => slice.sellerId))).map((shop) => [shop.id, shop]));
  const held: string[] = [];
  for (const slice of slices) {
    const shop = stopped.get(slice.sellerId);
    if (!shop) continue;
    await tx.vendorOrder.update({ where: { id: slice.id }, data: { state: "ON_HOLD", version: { increment: 1 }, updatedAt: at } });
    await audit(tx, {
      actor: SYSTEM_ACTOR,
      entityType: "vendor_order",
      entityId: slice.id,
      action: VENDOR_ORDER_HELD_SHOP_STOPPED,
      before: { orderId, state: slice.state },
      after: { orderId, state: "ON_HOLD", shopStatus: shop.status, shopActive: shop.isActive, shopPaused: shop.isPaused, pausedByOwner: shop.ownerPausedAt !== null },
      reason: SHOP_STOPPED_REASON,
    });
    await enqueueJob(tx, { type: "VENDOR_ORDER_SLA_CHECK", uniqueIntentKey: shopStoppedCancelKey(slice.id), entityId: slice.id, dueAt: at });
    held.push(slice.id);
  }
  return held;
}

const DONE: JobOutcome = { kind: "DONE" };

/**
 * The order is cancelled as a whole and this part is still on hold. A whole-order cancel now ends each
 * shop's open part itself (endShopSlicesWithOrder, DR-221), so this is reached only for an order that was
 * cancelled before that change, which left the part in the state it had. That cancel gave back the
 * order's stock and owes the whole payment, so the held part is only closed here: nothing of a cancelled
 * order stays on hold with a shop. Changes nothing when the order is not cancelled or the part is no
 * longer on hold.
 */
async function endHeldSliceOfCancelledOrder(orderId: string, vendorOrderId: string): Promise<void> {
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const order = await lockOrderAggregate(tx, orderId);
    const slice = await tx.vendorOrder.findUnique({ where: { id: vendorOrderId } });
    if (!slice || slice.orderId !== order.id || order.state !== "CANCELLED" || slice.state !== "ON_HOLD") return;
    const at = now();
    await tx.vendorOrder.update({
      where: { id: slice.id },
      data: { state: "CANCELLED_BEFORE_PICKUP", cancelledAt: at, cancellationReason: SHOP_STOPPED_REASON, version: { increment: 1 }, updatedAt: at },
    });
    await audit(tx, {
      actor: SYSTEM_ACTOR,
      entityType: "vendor_order",
      entityId: slice.id,
      action: VENDOR_ORDER_HELD_ENDED_WITH_ORDER,
      before: { orderId: order.id, state: slice.state },
      after: { orderId: order.id, state: "CANCELLED_BEFORE_PICKUP", orderState: order.state },
      reason: SHOP_STOPPED_REASON,
    });
  });
}

/**
 * Cancels a slice that holdStoppedShopSlices put on hold, through cancelVendorOrder as the system. The
 * order's version is read before the slice, so any change that lands in between makes the cancel fail
 * with VERSION_CONFLICT and the job looks again. A slice that is no longer on hold (cancelled already,
 * superseded, ended with its order by a whole-order cancel) needs nothing; one that an earlier
 * whole-order cancel left on hold is closed with it (endHeldSliceOfCancelledOrder). A cancel refused because another payment of the order is unfinished is
 * tried again; one refused for good goes to Operations at once (NEEDS_REVIEW), who can cancel the held
 * items from the order (cancelSuspendedSliceAndDispatch).
 */
export async function handleShopStoppedCancel(job: ClaimedJob): Promise<JobOutcome> {
  const ref = await db().vendorOrder.findUnique({ where: { id: job.entityId }, select: { orderId: true } });
  if (!ref) return DONE;
  // The order first, then the slice: see the note on the version above.
  const order = await db().order.findUnique({ where: { id: ref.orderId } });
  const slice = await db().vendorOrder.findUnique({ where: { id: job.entityId } });
  if (!order || !slice) return DONE;
  const held = slice.state === "ON_HOLD" && slice.supersededAt === null && slice.snapshotRevision === order.snapshotRevision;
  if (!held) return DONE;
  if (order.state === "CANCELLED") {
    await endHeldSliceOfCancelledOrder(order.id, slice.id);
    return DONE;
  }
  try {
    await cancelVendorOrder(
      SYSTEM_ACTOR,
      { orderId: order.id, vendorOrderId: slice.id, expectedVersion: order.version, reason: SHOP_STOPPED_REASON },
      `vendor-order-shop-stopped-cancel:${slice.id}`,
      null,
    );
    return DONE;
  } catch (error) {
    if (error instanceof DomainError && error.code === "VERSION_CONFLICT") return { kind: "RETRY", afterSeconds: 5, errorCode: "VERSION_CONFLICT" };
    if (error instanceof DomainError && error.code === "ACTION_NOT_ALLOWED") {
      return (await paymentUnfinished(order.id))
        ? { kind: "RETRY", afterSeconds: 300, errorCode: SHOP_STOPPED_CANCEL_REFUSED }
        : { kind: "NEEDS_REVIEW", errorCode: SHOP_STOPPED_CANCEL_REFUSED };
    }
    throw error;
  }
}
