import "server-only";
import type { FulfillmentStopState, VendorOrder, VendorOrderState } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { MAX_PICKUP_CODE_ATTEMPTS } from "@/modules/fulfillment/pickup-code";
import { notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import type { VendorContext } from "@/modules/vendors/identity";

// What a shop sees of its own orders (Phase 2 M3b-1, contract CC-54).
//
// A shop's order is its slice of a shopper's order (commerce.vendor_orders). Every read here is
// scoped by the signed-in shop's seller id, and a slice that is another shop's, superseded by a
// later order revision, not yet paid for, or missing is answered the same way: NOT_FOUND.
//
// Zero leak. Nothing here reads or returns the shopper's order beyond its version number (the shop
// needs it to send commands): never the order's totals or delivery fee, never another shop's slice
// or lines, never the recipient's name, phone, e-mail, landmark, instructions or map point, and
// never a pickup code in any form. The order id itself is not returned either: the vendor routes
// find it on the server from the slice.

type Seller = Pick<VendorContext, "sellerId">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/** A shop is shown a slice only once the shopper has paid: an unpaid basket is not an order yet. */
const HIDDEN_STATE: VendorOrderState = "AWAITING_PAYMENT";

export type VendorOrderSummary = {
  vendorOrderId: string;
  reference: string;
  state: VendorOrderState;
  subtotalRwf: number;
  commissionRwf: number | null;
  vendorNetRwf: number | null;
  lineCount: number;
  slaDeadlineAt: string | null;
  acceptedAt: string | null;
  readyForPickupAt: string | null;
  pickedUpAt: string | null;
  deliveredConfirmedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  /** The version to send as expectedOrderVersion with the shop's next command. */
  orderVersion: number;
};

export type VendorOrderPage = { items: VendorOrderSummary[]; nextCursor: string | null };

export type VendorOrderLineView = {
  title: string;
  sku: string;
  attributes: Record<string, string>;
  quantity: number;
  unitPriceRwf: number;
  lineTotalRwf: number;
};

export type VendorOrderStopView = {
  state: FulfillmentStopState;
  sequence: number;
  pickupCodeAttempts: number;
  /** Too many wrong codes: only Operations can confirm this pickup now. */
  pickupCodeLocked: boolean;
};

export type VendorOrderDetail = VendorOrderSummary & {
  commissionBps: number | null;
  cancellationReason: string | null;
  lines: VendorOrderLineView[];
  /** The rider's pickup at this shop; null until a rider trip is planned. */
  stop: VendorOrderStopView | null;
};

/** What a shop's command answers: where its own slice stands now. */
export type VendorOrderActionResult = {
  vendorOrderId: string;
  state: VendorOrderState;
  stopState: FulfillmentStopState | null;
  orderVersion: number;
};

const iso = (value: Date | null) => (value ? value.toISOString() : null);
const rwf = (value: bigint | null) => (value === null ? null : toRwf(value));

function summaryOf(slice: VendorOrder, orderVersion: number): VendorOrderSummary {
  return {
    vendorOrderId: slice.id,
    reference: slice.reference,
    state: slice.state,
    subtotalRwf: toRwf(slice.subtotalRwf),
    commissionRwf: rwf(slice.commissionRwf),
    vendorNetRwf: rwf(slice.vendorNetRwf),
    lineCount: slice.lineCount,
    slaDeadlineAt: iso(slice.slaDeadlineAt),
    acceptedAt: iso(slice.acceptedAt),
    readyForPickupAt: iso(slice.readyForPickupAt),
    pickedUpAt: iso(slice.pickedUpAt),
    deliveredConfirmedAt: iso(slice.deliveredConfirmedAt),
    cancelledAt: iso(slice.cancelledAt),
    createdAt: slice.createdAt.toISOString(),
    orderVersion,
  };
}

/** The shop's own current, paid-for slices only. Every query in this file starts from this filter. */
const ownSlices = (seller: Seller) => ({ sellerId: seller.sellerId, supersededAt: null, state: { not: HIDDEN_STATE } }) as const;

/** The shop's own slice, or NOT_FOUND: the same answer for another shop's slice and for none. */
async function ownSlice(seller: Seller, vendorOrderId: string) {
  if (!UUID.test(vendorOrderId)) throw notFound();
  const slice = await db().vendorOrder.findFirst({
    where: { id: vendorOrderId, ...ownSlices(seller) },
    include: { order: { select: { version: true } } },
  });
  if (!slice) throw notFound();
  return slice;
}

/** The slice's pickup: the live stop if there is one, else the latest cancelled one. Never its code. */
async function stopOf(orderId: string, vendorOrderId: string): Promise<VendorOrderStopView | null> {
  const stops = await db().fulfillmentStop.findMany({
    // Scoped by orderId so PostgreSQL reads fulfillment_stops_order_id_id_idx instead of scanning the table.
    where: { orderId, vendorOrderId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 20,
    // The code's hash and its encrypted copy are never selected.
    select: { state: true, sequence: true, pickupCodeAttempts: true, pickupCodeLockedAt: true },
  });
  const stop = stops.find((s) => s.state !== "CANCELLED") ?? stops[0];
  if (!stop) return null;
  // Locked by its timestamp or by the count alone, the rule the pickup command and the dispatch brief use.
  const pickupCodeLocked = stop.pickupCodeLockedAt !== null || stop.pickupCodeAttempts >= MAX_PICKUP_CODE_ATTEMPTS;
  return { state: stop.state, sequence: stop.sequence, pickupCodeAttempts: stop.pickupCodeAttempts, pickupCodeLocked };
}

function attributesOf(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** The shop's orders, newest first. */
export async function listVendorOrders(
  seller: Seller,
  query: { state?: VendorOrderState; cursor?: string | null; limit?: number } = {},
): Promise<VendorOrderPage> {
  if (query.state === HIDDEN_STATE) return { items: [], nextCursor: null };
  const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const cursor = query.cursor ?? null;
  if (cursor && !UUID.test(cursor)) throw notFound();
  // The cursor must be one of the shop's own slices: another shop's id is no place in this list.
  const anchor = cursor ? await db().vendorOrder.findFirst({ where: { id: cursor, ...ownSlices(seller) }, select: { createdAt: true } }) : null;
  if (cursor && !anchor) throw notFound();
  const rows = await db().vendorOrder.findMany({
    where: {
      ...ownSlices(seller),
      ...(query.state ? { state: query.state } : {}),
      ...(anchor && cursor ? { OR: [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: cursor } }] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    include: { order: { select: { version: true } } },
  });
  const items = rows.slice(0, limit).map((row) => summaryOf(row, row.order.version));
  return { items, nextCursor: rows.length > limit ? items[limit - 1]!.vendorOrderId : null };
}

/** One of the shop's orders, with its own lines and its pickup. */
export async function getVendorOrder(seller: Seller, vendorOrderId: string): Promise<VendorOrderDetail> {
  const slice = await ownSlice(seller, vendorOrderId);
  const [lines, stop] = await Promise.all([
    // Only this shop's lines of the slice's own order revision.
    db().orderLine.findMany({
      where: { orderId: slice.orderId, snapshotRevision: slice.snapshotRevision, variant: { product: { sellerId: seller.sellerId } } },
      orderBy: { id: "asc" },
      select: { title: true, sku: true, attributes: true, quantity: true, unitPriceRwf: true, lineTotalRwf: true },
    }),
    stopOf(slice.orderId, slice.id),
  ]);
  return {
    ...summaryOf(slice, slice.order.version),
    commissionBps: slice.commissionBps,
    cancellationReason: slice.cancellationReason,
    lines: lines.map((line) => ({
      title: line.title,
      sku: line.sku,
      attributes: attributesOf(line.attributes),
      quantity: line.quantity,
      unitPriceRwf: toRwf(line.unitPriceRwf),
      lineTotalRwf: toRwf(line.lineTotalRwf),
    })),
    stop,
  };
}

/**
 * The order a shop's command acts on, found from the shop's own slice. A vendor route calls this
 * before the command, so another shop's slice is NOT_FOUND before anything else is checked.
 */
export async function vendorSliceOrderId(seller: Seller, vendorOrderId: string): Promise<string> {
  return (await ownSlice(seller, vendorOrderId)).orderId;
}

/**
 * Where the shop's slice stands after its command. Still scoped by the shop, but not by the list's
 * filter: a command that just succeeded is answered even if the order moved on in the meantime.
 */
export async function vendorOrderActionResult(seller: Seller, vendorOrderId: string): Promise<VendorOrderActionResult> {
  if (!UUID.test(vendorOrderId)) throw notFound();
  const slice = await db().vendorOrder.findFirst({
    where: { id: vendorOrderId, sellerId: seller.sellerId },
    // orderId stays internal for the indexed stop lookup and is never returned.
    select: { id: true, orderId: true, state: true, order: { select: { version: true } } },
  });
  if (!slice) throw notFound();
  return { vendorOrderId: slice.id, state: slice.state, stopState: (await stopOf(slice.orderId, slice.id))?.state ?? null, orderVersion: slice.order.version };
}
