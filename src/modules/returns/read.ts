import "server-only";
import type { OrderState, ReturnDisposition, ReturnReason, SellerType } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { canReturn, isOpenReturnRequest, RETURN_WINDOW_HOURS, type ReturnRequestState } from "./policy";
import { collectionFeeLeft, isCancelledSlice, orderReturnWindowStart, unitsBack, waitingUnits } from "./returns";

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

/** A shopper's open request, as far as recording a return for it needs: never what they or we wrote. */
export type OpenReturnRequestView = {
  id: string;
  state: ReturnRequestState;
  reason: ReturnReason;
  sealed: boolean;
  createdAt: string;
  /**
   * Whether this person may record a return for it now. The shopper asked in time, so the window plays no part.
   * False too when it waits for nothing any more: then it can only be declined or closed.
   */
  canRecord: boolean;
  /** For a change of mind: what is left of the one collection fee of the request. */
  maxCollectionFeeRwf: number;
  /** The units still to be recorded for it. */
  lines: Pick<ReturnableLineView, "orderLineId" | "title" | "sku" | "attributes" | "quantity" | "sellerType">[];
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
   * Whether this person may record a return that answers no request on this order now: a delivered
   * order, the right capabilities and, after the window, an ADMIN.
   */
  canRecord: boolean;
  lines: ReturnableLineView[];
  returns: RecordedReturnView[];
  /** Oldest first. */
  openRequests: OpenReturnRequestView[];
};

export async function getOrderReturns(staff: StaffIdentity, orderId: string): Promise<OrderReturnsView> {
  const order = await db().order.findUnique({
    where: { id: orderId },
    include: {
      lines: { include: { variant: { select: { product: { select: { sellerId: true } } } } }, orderBy: { id: "asc" } },
      vendorOrders: true,
      returnRecords: { include: { lines: { orderBy: [{ orderLineId: "asc" }, { firstUnit: "asc" }] } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
      returnRequests: { include: { lines: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
    },
  });
  if (!order) throw notFound();
  const shortfalls = await db().refundObligation.findMany({
    where: { dedupeKey: { in: order.returnRecords.map((r) => `return:${r.id}:shortfall`) } },
    select: { dedupeKey: true, amountRwf: true },
  });
  const waiting = waitingUnits(order);
  const shortfallOf = new Map(shortfalls.map((o) => [o.dedupeKey, o.amountRwf]));

  const lines = order.lines.filter((l) => l.snapshotRevision === order.snapshotRevision);
  const slices = order.vendorOrders.filter((s) => s.snapshotRevision === order.snapshotRevision && s.supersededAt === null);
  const sliceOf = (line: (typeof lines)[number]) => slices.find((s) => s.sellerId === line.variant.product.sellerId);

  // The same window start as acceptReturn (ruling R19): the primary fulfillment (DR-037), or, on a
  // delivered split order whose first trip carried nothing, the first later trip that was delivered.
  const deliveredConfirmedAt = await orderReturnWindowStart(db(), order);
  const withinWindow = canReturn({ reason: "FAULTY", sealed: true, deliveredConfirmedAt, at: now() }).ok;
  const allowedRole = can(staff.role, "fulfillment.write") && can(staff.role, "refunds.request");
  const mayRecord = order.state === "DELIVERED" && deliveredConfirmedAt !== null && allowedRole;

  return {
    orderId: order.id,
    state: order.state,
    currency: "RWF",
    deliveredConfirmedAt: deliveredConfirmedAt?.toISOString() ?? null,
    windowHours: RETURN_WINDOW_HOURS,
    withinWindow,
    deliveryRwf: toRwf(order.deliveryRwf),
    effectiveDeliveryRwf: toRwf(order.effectiveDeliveryRwf ?? order.deliveryRwf),
    canRecord: mayRecord && (withinWindow || staff.role === "ADMIN"),
    lines: lines.map((l) => {
      const slice = sliceOf(l);
      const returnedQuantity = unitsBack(order.returnRecords, l.id);
      const awaited = [...waiting.values()].reduce((n, units) => n + (units.get(l.id) ?? 0), 0);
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
        returnableQuantity: cancelled ? 0 : l.quantity - returnedQuantity - awaited,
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
    openRequests: order.returnRequests.filter((r) => isOpenReturnRequest(r.state)).map((r) => {
      const units = waiting.get(r.id)!;
      return {
        id: r.id,
        state: r.state as ReturnRequestState,
        reason: r.reason,
        sealed: r.sealed,
        createdAt: r.createdAt.toISOString(),
        canRecord: mayRecord && units.size > 0,
        maxCollectionFeeRwf: toRwf(collectionFeeLeft(order, r.id)),
        lines: lines.filter((l) => units.has(l.id)).map((l) => ({
          orderLineId: l.id, title: l.title, sku: l.sku, attributes: l.attributes as Record<string, string>, quantity: units.get(l.id)!,
          sellerType: sliceOf(l)?.sellerType ?? "FIRST_PARTY",
        })),
      };
    }),
  };
}
