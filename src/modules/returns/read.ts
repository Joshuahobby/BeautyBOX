import "server-only";
import type { OrderState, ReturnDisposition, ReturnReason, SellerType } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { canReturn, RETURN_WINDOW_HOURS } from "./policy";
import { isCancelledSlice, openRequestUnits, orderReturnWindowStart, waitingUnits } from "./returns";

// What the staff "Record a return" dialog needs (Phase 2 M3a Task 10, CC-53 part 2): the units of
// each line that can still be returned, the returns already recorded, the delivery fee that
// pre-fills the collection fee, and whether this person may record a return now. A read only:
// acceptReturn re-checks every rule when a return is recorded.

export type ReturnableLineView = {
  orderLineId: string;
  title: string;
  sku: string;
  attributes: Record<string, string>;
  quantity: number;
  unitPriceRwf: number;
  lineTotalRwf: number;
  sellerType: SellerType;
  returnedQuantity: number;
  /** Without the units an open return request waits for. 0 for a line whose shop's slice was cancelled before delivery. */
  returnableQuantity: number;
};

export type RecordedReturnView = {
  id: string;
  createdAt: string;
  reason: ReturnReason;
  disposition: ReturnDisposition;
  sealed: boolean;
  netRwf: number;
  collectionFeeRwf: number;
  deliveryRefundRwf: number;
  refundRwf: number;
  /** The part of refundRwf that BeautyBOX pays directly, outside pawaPay: the receipt could not pay it. */
  shortfallRwf: number;
  outsideWindowReason: string | null;
  lines: { orderLineId: string; quantity: number }[];
};

export type OrderReturnsView = {
  orderId: string;
  state: OrderState;
  currency: "RWF";
  /**
   * When the return window started: the server-confirmed delivery time or, for an order delivered
   * before 15 December 2026 without one, the recorded delivery time (ruling R19).
   */
  deliveredConfirmedAt: string | null;
  windowHours: number;
  /** True while the 7-day window is open (a faulty item, so the sealed rule is not in play). */
  withinWindow: boolean;
  /** The order's delivery fee, the most a collection fee can be. */
  deliveryRwf: number;
  /** What the shopper paid for delivery after any slice cancellation: the collection fee's default. */
  effectiveDeliveryRwf: number;
  /**
   * Whether this person may record a return on this order now: a delivered order, the right
   * capabilities and, after the window, an ADMIN.
   */
  canRecord: boolean;
  lines: ReturnableLineView[];
  returns: RecordedReturnView[];
};

export async function getOrderReturns(staff: StaffIdentity, orderId: string): Promise<OrderReturnsView> {
  const order = await db().order.findUnique({
    where: { id: orderId },
    include: {
      lines: { include: { variant: { select: { product: { select: { sellerId: true } } } } }, orderBy: { id: "asc" } },
      vendorOrders: true,
      returnRecords: { include: { lines: { orderBy: [{ orderLineId: "asc" }, { firstUnit: "asc" }] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
    },
  });
  if (!order) throw notFound();
  const shortfalls = await db().refundObligation.findMany({
    where: { dedupeKey: { in: order.returnRecords.map((r) => `return:${r.id}:shortfall`) } },
    select: { dedupeKey: true, amountRwf: true },
  });
  const openRequests = await openRequestUnits(db(), order.id);
  const shortfallOf = new Map(shortfalls.map((o) => [o.dedupeKey, o.amountRwf]));

  const lines = order.lines.filter((l) => l.snapshotRevision === order.snapshotRevision);
  const slices = order.vendorOrders.filter((s) => s.snapshotRevision === order.snapshotRevision && s.supersededAt === null);
  const returnedBy = new Map<string, number>();
  for (const record of order.returnRecords) {
    for (const line of record.lines) returnedBy.set(line.orderLineId, (returnedBy.get(line.orderLineId) ?? 0) + line.quantity);
  }

  // The same window start as acceptReturn (ruling R19): the primary fulfillment (DR-037), or, on a
  // delivered split order whose first trip carried nothing, the first later trip that was delivered.
  const deliveredConfirmedAt = await orderReturnWindowStart(db(), order);
  const withinWindow = canReturn({ reason: "FAULTY", sealed: true, deliveredConfirmedAt, at: now() }).ok;
  const allowedRole = can(staff.role, "fulfillment.write") && can(staff.role, "refunds.request");

  return {
    orderId: order.id,
    state: order.state,
    currency: "RWF",
    deliveredConfirmedAt: deliveredConfirmedAt?.toISOString() ?? null,
    windowHours: RETURN_WINDOW_HOURS,
    withinWindow,
    deliveryRwf: toRwf(order.deliveryRwf),
    effectiveDeliveryRwf: toRwf(order.effectiveDeliveryRwf ?? order.deliveryRwf),
    canRecord: order.state === "DELIVERED" && deliveredConfirmedAt !== null && allowedRole && (withinWindow || staff.role === "ADMIN"),
    lines: lines.map((l) => {
      const slice = slices.find((s) => s.sellerId === l.variant.product.sellerId);
      const returnedQuantity = returnedBy.get(l.id) ?? 0;
      const cancelled = !slice || isCancelledSlice(slice);
      return {
        orderLineId: l.id,
        title: l.title,
        sku: l.sku,
        attributes: l.attributes as Record<string, string>,
        quantity: l.quantity,
        unitPriceRwf: toRwf(l.unitPriceRwf),
        lineTotalRwf: toRwf(l.lineTotalRwf),
        sellerType: slice?.sellerType ?? "FIRST_PARTY",
        returnedQuantity,
        returnableQuantity: cancelled ? 0 : l.quantity - returnedQuantity - waitingUnits(openRequests, l.id),
      };
    }),
    returns: order.returnRecords.map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      reason: r.reason,
      disposition: r.disposition,
      sealed: r.sealedAttested,
      netRwf: toRwf(r.lines.reduce((n, l) => n + l.netRwf, 0n)),
      collectionFeeRwf: toRwf(r.collectionFeeRwf),
      deliveryRefundRwf: toRwf(r.deliveryRefundRwf),
      refundRwf: toRwf(r.refundRwf),
      shortfallRwf: toRwf(shortfallOf.get(`return:${r.id}:shortfall`) ?? 0n),
      outsideWindowReason: r.outsideWindowReason,
      lines: r.lines.map((l) => ({ orderLineId: l.orderLineId, quantity: l.quantity })),
    })),
  };
}
