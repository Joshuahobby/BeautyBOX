import "server-only";
import { cache } from "react";
import type { Prisma, ReturnReason } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { lockCustomer } from "@/modules/customers/identity";
import { cleanText } from "@/modules/customers/text";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { createNotificationIntent } from "@/modules/notifications/intents";
import { canViewOrder, orderAccess, viewerKey, type OrderViewer } from "@/modules/orders/access";
import { shownRefunds } from "@/modules/orders/customer-views";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { commandTransaction, lockOrderAggregate, lockSellers } from "@/modules/shared/locks";
import { toRwf } from "@/modules/shared/money";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { hashToken } from "@/server/crypto";
import { db, type Tx } from "@/server/db";
import { canReturn, isOpenReturnRequest, OPEN_RETURN_REQUEST_STATES, returnDeadline, type ReturnRequestState } from "./policy";
import {
  checkReturnLines, collectionFeeLeft, deliveryRefundOf, isCancelledSlice, NOT_SEALED_MESSAGE, orderReturnWindowStart, refundOwed, returnedUnits, unitsBack,
  waitingUnits,
} from "./returns";

// Return requests (Phase 2 M4b, DR-203). Whoever can open a delivered order can ask to send items back within
// the 7 days, and Operations approves, declines or closes the request. A request moves no money: the goods are
// taken back and refunded only by acceptReturn (returns.ts), which completes the request. While it is open it
//
//  - keeps its units: requests and recorded returns together never exceed what was delivered;
//  - keeps the 7 days, which are measured when the shopper asks, not when the rider has been;
//  - holds back the matured earnings of the shops it names, from this order only (holds.ts).
//
// What the shopper writes, and the message to them, may be personal: they are shown on the order and to staff
// who may read contacts, and are never in a log, an audit record, an e-mail or an answer to a seller.
//
// Lock order (DR-011): order aggregate -> customer_profile (of the account the order is saved in, so that an
// account deletion sees the request or the request sees the deletion) -> sellers (ASC). Every change of a
// request holds its order. One that starts or ends a hold also holds the shops' rows, as a payout does, and
// takes its time after that, so the two always happen one after the other.

const MAX_DETAILS = 500;
const MAX_MESSAGE = 300;

/** However it ended, so that nobody can ask and cancel without end: each request writes an e-mail and locks the shops. */
export const MAX_REQUESTS = 5;

/**
 * While the switch is off nobody can ask, and each route answers 404 before it reads anything else. But whoever has
 * asked already is not left stranded: a route that says what it is for goes on once there has been such a request, also
 * after the last one is finished, so that whoever finished it can read it, or send the same again when no answer came.
 * On one order, only for somebody who may see that order: to anyone else every answer is the same 404, so that nobody
 * learns from another answer that there is a request.
 */
export async function assertReturnRequestsOn(asked?: "ANY" | { orderId: string; viewer: () => Promise<OrderViewer> }): Promise<void> {
  if ((await currentSettings()).returnRequestsEnabled) return;
  if (!asked) throw notFound();
  if (asked !== "ANY" && !(await canViewOrder(asked.orderId, await asked.viewer()))) throw notFound();
  if (!(await hasRequest(asked === "ANY" ? undefined : asked.orderId))) throw notFound();
}

const hasRequest = async (orderId?: string): Promise<boolean> =>
  (await db().returnRequest.findFirst({ where: orderId ? { orderId } : {}, select: { id: true } })) !== null;

/**
 * Whether a page shows returns: always while the switch is on. While it is off, the order page still shows what was asked
 * for that order, because our answer may be the last word on it, and the staff pages show returns once anybody has asked
 * for one: the open ones are still to be finished, and the closed ones can be looked up. The layout and the page of one request share the answer. Settings that cannot be read count as off.
 */
export const showsReturns = cache(async (orderId?: string): Promise<boolean> => {
  if ((await currentSettings().catch(() => null))?.returnRequestsEnabled) return true;
  return hasRequest(orderId);
});

export type ReturnEstimate = {
  /** The items' share of what was paid, exactly as acceptReturn splits it. */
  itemsRwf: number;
  /** The delivery fee, refunded once per order, when the reason is not a change of mind. */
  deliveryRefundRwf: number;
  /** For a change of mind the shopper pays the collection: at most this. Otherwise 0. */
  maxCollectionFeeRwf: number;
  minRefundRwf: number;
  maxRefundRwf: number;
};
export type ReturnRequestView = {
  id: string;
  orderId: string;
  reason: ReturnReason;
  sealed: boolean;
  details: string;
  state: ReturnRequestState;
  staffMessage: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  lines: { orderLineId: string; title: string; attributes: Record<string, string>; quantity: number; recordedQuantity: number }[];
  /** What the units still to be recorded would give back, for the reason the shopper gave. null once the request is closed. */
  estimate: ReturnEstimate | null;
};
/**
 * What the shopper may know about the refunds of what we received for a request: never an amount, because a recorded return
 * only asks Finance for the refund (RF-17). All false: there is no refund.
 */
export type RefundNews = {
  /** A refund is owed, and the order page shows none for it: it waits for Finance, or has to be made again. */
  checking: boolean;
  /** A refund is approved, so the order page shows it. */
  approved: boolean;
  /** BeautyBOX pays the shopper itself what the payment can no longer pay: no refund will ever show for it. */
  direct: boolean;
  /** Finance has recorded that all of it is paid (DR-208). */
  directPaid: boolean;
};
export type ReturnOptions = {
  orderId: string;
  currency: "RWF";
  canAsk: boolean;
  /** The last moment to ask. null before the delivery is confirmed. */
  askBy: string | null;
  /** What is added to the refund when the items are faulty, damaged, wrong or expired and asked for now. */
  deliveryRefundRwf: number;
  /** The most the collection can cost the shopper for a change of mind. */
  maxCollectionFeeRwf: number;
  lines: {
    orderLineId: string; title: string; attributes: Record<string, string>; quantity: number;
    /** 0 for every line when nothing can be asked any more. */
    requestableQuantity: number;
    /** The value of 1, 2, ... units back, up to requestableQuantity. */
    valueRwf: number[];
  }[];
  /** The newest first. */
  requests: ReturnRequestView[];
};
/** For staff only: the shopper is never told an amount that Finance has not approved (RF-17). */
export type StaffReturnRequest = ReturnRequestView & {
  orderReference: string;
  decidedByStaffId: string | null;
  /** Our messages reach the shopper by e-mail. Otherwise they read our answer only on the order page. */
  hasEmail: boolean;
  /** The refunds of the returns recorded for this request so far. */
  recordedRefundRwf: number;
};

const invalid = (message: string, field: string, detail = message) => new DomainError("VALIDATION_ERROR", message, { fieldErrors: [{ field, message: detail }] });
const notAllowed = (message: string) => new DomainError("ACTION_NOT_ALLOWED", message);

// ---- reading -----------------------------------------------------------------------------------

const ORDER = {
  lines: { include: { variant: { select: { product: { select: { sellerId: true } } } } }, orderBy: [{ title: "asc" }, { id: "asc" }] },
  vendorOrders: true,
  returnRecords: { include: { lines: true } },
  returnRequests: { include: { lines: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
} satisfies Prisma.OrderInclude;
type OrderWithReturns = Prisma.OrderGetPayload<{ include: typeof ORDER }>;
const readOrder = (client: Tx | ReturnType<typeof db>, orderId: string): Promise<OrderWithReturns> =>
  client.order.findUniqueOrThrow({ where: { id: orderId }, include: ORDER });

const sum = (values: bigint[]) => values.reduce((n, value) => n + value, 0n);

/**
 * The order's current lines, its requests and what each open one would refund, as if the open ones were recorded
 * in the order they were made: the units go from the highest number down, and the delivery fee comes back once.
 */
function describe(order: OrderWithReturns) {
  const lines = order.lines.filter((line) => line.snapshotRevision === order.snapshotRevision);
  const slices = order.vendorOrders.filter((slice) => slice.snapshotRevision === order.snapshotRevision && slice.supersededAt === null);
  const taken = new Map(lines.map((line) => [line.id, unitsBack(order.returnRecords, line.id)]));
  const waitingFor = waitingUnits(order);
  let deliveryDue = order.returnRecords.every((record) => record.reason === "CHANGE_OF_MIND");

  const requests = order.returnRequests.map((request): ReturnRequestView => {
    const recorded = order.returnRecords.filter((record) => record.returnRequestId === request.id);
    const own = request.lines.map((line) => ({ ...line, recordedQuantity: unitsBack(recorded, line.orderLineId), orderLine: lines.find((l) => l.id === line.orderLineId)! }));
    let estimate: ReturnEstimate | null = null;
    const waitsFor = waitingFor.get(request.id);
    if (waitsFor) {
      const items = sum(own.filter((line) => waitsFor.has(line.orderLineId)).map((line) => {
        const [already, waiting] = [taken.get(line.orderLineId)!, waitsFor.get(line.orderLineId)!];
        taken.set(line.orderLineId, already + waiting);
        return returnedUnits(line.orderLine.lineTotalRwf, already, waiting, line.orderLine.quantity).amount;
      }));
      const changeOfMind = request.reason === "CHANGE_OF_MIND";
      // A request that waits for nothing any more refunds nothing.
      const refundsDelivery = !changeOfMind && deliveryDue && waitsFor.size > 0;
      const deliveryRefund = refundsDelivery ? deliveryRefundOf(order) : 0n;
      if (refundsDelivery) deliveryDue = false;
      const maxFee = changeOfMind && waitsFor.size > 0 ? collectionFeeLeft(order, request.id) : 0n;
      const refund = (fee: bigint) => toRwf(refundOwed({ changeOfMind, net: items, fee, deliveryRefund }));
      estimate = {
        itemsRwf: toRwf(items), deliveryRefundRwf: toRwf(deliveryRefund), maxCollectionFeeRwf: toRwf(maxFee), minRefundRwf: refund(maxFee), maxRefundRwf: refund(0n),
      };
    }
    return {
      id: request.id, orderId: order.id, reason: request.reason, sealed: request.sealed, details: request.details,
      state: request.state as ReturnRequestState, staffMessage: request.staffMessage, version: request.version,
      createdAt: request.createdAt.toISOString(), updatedAt: request.updatedAt.toISOString(),
      lines: own.map(({ orderLineId, quantity, recordedQuantity, orderLine }) => ({
        orderLineId, title: orderLine.title, attributes: orderLine.attributes as Record<string, string>, quantity, recordedQuantity,
      })),
      estimate,
    };
  });

  const items = lines.map((line) => {
    const slice = slices.find((s) => s.sellerId === line.variant.product.sellerId);
    const already = taken.get(line.id)!;
    return { line, slice, already, requestable: !slice || isCancelledSlice(slice) ? 0 : line.quantity - already };
  });
  return { items, requests, deliveryRefund: deliveryDue ? deliveryRefundOf(order) : 0n };
}

const requestIn = (order: OrderWithReturns, requestId: string): ReturnRequestView => {
  const request = describe(order).requests.find((r) => r.id === requestId);
  if (!request) throw notFound();
  return request;
};
const readRequest = async (orderId: string, requestId: string) => requestIn(await readOrder(db(), orderId), requestId);

/** GET /orders/{orderId}/return-requests: what can still be sent back, until when, and every request so far. */
export async function getReturnOptions(viewer: OrderViewer, orderId: string): Promise<ReturnOptions> {
  if (!(await canViewOrder(orderId, viewer))) throw notFound();
  const order = await readOrder(db(), orderId);
  const start = await orderReturnWindowStart(db(), order);
  const { items, requests, deliveryRefund } = describe(order);
  const canAsk = (await currentSettings()).returnRequestsEnabled && requests.length < MAX_REQUESTS
    && canReturn({ reason: "FAULTY", sealed: true, deliveredConfirmedAt: start, at: now() }).ok;
  return {
    orderId, currency: "RWF",
    canAsk: canAsk && items.some((item) => item.requestable > 0),
    askBy: start ? returnDeadline(start).toISOString() : null,
    deliveryRefundRwf: toRwf(deliveryRefund),
    maxCollectionFeeRwf: toRwf(order.deliveryRwf),
    lines: items.map(({ line, already, requestable }) => {
      const requestableQuantity = canAsk ? requestable : 0;
      return {
        orderLineId: line.id, title: line.title, attributes: line.attributes as Record<string, string>, quantity: line.quantity, requestableQuantity,
        valueRwf: Array.from({ length: requestableQuantity }, (_, i) => toRwf(returnedUnits(line.lineTotalRwf, already, i + 1, line.quantity).amount)),
      };
    }),
    requests: requests.reverse(),
  };
}

/** For the order page, by request. Only the staff list of requests carries the recorded amounts. */
export async function refundNews(requestIds: string[]): Promise<Map<string, RefundNews>> {
  const records = await db().returnRecord.findMany({
    where: { returnRequestId: { in: requestIds }, refundRwf: { gt: 0n } },
    select: { id: true, returnRequestId: true, refundRwf: true, refundObligations: { select: { allocations: { select: { refundId: true } } } } },
  });
  const [shortfalls, refunds] = await Promise.all([
    db().refundObligation.findMany({
      where: { dedupeKey: { in: records.map((record) => `return:${record.id}:shortfall`) } }, select: { dedupeKey: true, amountRwf: true, directPayment: { select: { id: true } } },
    }),
    // Every refund of the order: a later one can take the place of a failed one on the page.
    db().refund.findMany({
      where: { refundCase: { order: { returnRequests: { some: { id: { in: requestIds } } } } } },
      select: { id: true, receiptId: true, state: true, verificationFlag: true, createdAt: true },
    }),
  ]);
  const shown = new Set(shownRefunds(refunds).map((refund) => refund.id));
  const news = new Map<string, RefundNews>();
  for (const record of records) {
    const shortfall = shortfalls.find((o) => o.dedupeKey === `return:${record.id}:shortfall`);
    const direct = shortfall?.amountRwf ?? 0n;
    const approved = record.refundObligations.some((o) => o.allocations.some(({ refundId }) => shown.has(refundId)));
    const so = news.get(record.returnRequestId!);
    news.set(record.returnRequestId!, {
      checking: so?.checking || (!approved && record.refundRwf > direct),
      approved: so?.approved || approved,
      direct: so?.direct || direct > 0n,
      directPaid: shortfall ? Boolean(shortfall.directPayment) && (!so?.direct || so.directPaid) : so?.directPaid ?? false,
    });
  }
  return news;
}

const PAGE = 25;

/**
 * GET /staff/return-requests: the oldest first, so that nobody waits longest unseen; the closed ones, which are only looked
 * up, the newest first. Needs orders.readContact, because of the shopper's words.
 */
export async function listReturnRequests(
  staff: StaffIdentity, query: { state?: ReturnRequestState | "OPEN"; orderId?: string; cursor?: string; limit?: number } = {},
): Promise<{ items: StaffReturnRequest[]; nextCursor: string | null }> {
  if (!can(staff.role, "orders.readContact")) throw new DomainError("FORBIDDEN", "Your role cannot view return requests.");
  const limit = query.limit ?? PAGE;
  const newestFirst = query.state !== undefined && query.state !== "OPEN" && !isOpenReturnRequest(query.state);
  const [direction, after] = newestFirst ? (["desc", "lt"] as const) : (["asc", "gt"] as const);
  const anchor = query.cursor ? await db().returnRequest.findUnique({ where: { id: query.cursor }, select: { id: true, createdAt: true } }) : null;
  if (query.cursor && !anchor) throw notFound();
  const rows = await db().returnRequest.findMany({
    where: {
      ...(query.state ? { state: query.state === "OPEN" ? { in: OPEN_RETURN_REQUEST_STATES } : query.state } : {}), ...(query.orderId ? { orderId: query.orderId } : {}),
      ...(anchor ? { OR: [{ createdAt: { [after]: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { [after]: anchor.id } }] } : {}),
    },
    orderBy: [{ createdAt: direction }, { id: direction }], take: limit + 1, select: { id: true, orderId: true, decidedByStaffId: true },
  });
  const page = rows.slice(0, limit);
  const orders = await db().order.findMany({ where: { id: { in: [...new Set(page.map((row) => row.orderId))] } }, include: ORDER });
  const items = page.map((row) => {
    const order = orders.find((o) => o.id === row.orderId)!;
    const recorded = order.returnRecords.filter((record) => record.returnRequestId === row.id);
    return {
      ...requestIn(order, row.id), orderReference: order.reference, decidedByStaffId: row.decidedByStaffId, hasEmail: Boolean(order.recipientEmail),
      recordedRefundRwf: toRwf(sum(recorded.map((record) => record.refundRwf))),
    };
  });
  return { items, nextCursor: rows.length > limit ? page.at(-1)!.id : null };
}

// ---- changing ----------------------------------------------------------------------------------

type CustomerRequest = { viewer: OrderViewer; orderId: string; key: string; requestId: string | null };

/**
 * One command of a shopper on an order they can open, idempotent by key. The access is checked again under the
 * order's lock, also for a repeated request: the shopper may have left the account, or deleted it, meanwhile.
 */
async function shopperCommand(
  { viewer, orderId, key }: CustomerRequest, command: { name: string; payload: unknown; status: number }, work: (tx: Tx) => Promise<string>,
): Promise<ReturnRequestView> {
  if (!(await canViewOrder(orderId, viewer))) throw notFound();
  const id = await commandTransaction(async (tx) => {
    // Keyed: the shopper's words may be personal, and a plain hash of a few words can be guessed.
    const claim = await claimIdempotencyKey(tx, {
      scope: `${viewerKey(viewer)}:${command.name}:${orderId}`, key, requestHash: hashToken(requestHash(command.name, command.payload)),
    });
    await lockOrderAggregate(tx, orderId);
    const saved = await tx.orderClaim.findFirst({ where: { orderId, revokedAt: null }, select: { customerId: true } });
    if (saved) await lockCustomer(tx, saved.customerId);
    if (!(await orderAccess(orderId, viewer, tx))) throw notFound();
    if (claim.kind === "REPLAY") return claim.resourceId;
    const requestId = await work(tx);
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "return_request", resourceId: requestId, responseStatus: command.status });
    return requestId;
  });
  return readRequest(orderId, id);
}

/** Locks the marketplace shops of these lines, whose payouts a request holds back. BeautyBOX pays itself nothing. */
async function lockShopsOf(tx: Tx, order: OrderWithReturns, orderLineIds: string[]): Promise<void> {
  const sellers = order.lines.filter((line) => orderLineIds.includes(line.id)).map((line) => line.variant.product.sellerId);
  await lockSellers(tx, order.vendorOrders.filter((slice) => slice.sellerType === "THIRD_PARTY" && sellers.includes(slice.sellerId)).map((slice) => slice.sellerId));
}

export type ReturnRequestInput = { reason: ReturnReason; sealed: boolean; lines: { orderLineId: string; quantity: number }[]; details: string };

/** POST /orders/{orderId}/return-requests. */
export async function createReturnRequest(
  viewer: OrderViewer, orderId: string, input: ReturnRequestInput, key: string, requestId: string | null = null,
): Promise<ReturnRequestView> {
  const details = cleanText(input.details, { lines: true });
  if (details.length > MAX_DETAILS) throw invalid(`Tell us what is wrong in ${MAX_DETAILS} characters or fewer.`, "details");
  return shopperCommand({ viewer, orderId, key, requestId }, { name: "return-request", payload: input, status: 201 }, async (tx) => {
    checkReturnLines(input.lines);
    const order = await readOrder(tx, orderId);
    if (order.state !== "DELIVERED") throw notAllowed("You can ask for a return once the order has been delivered.");
    if (order.returnRequests.length >= MAX_REQUESTS) {
      throw notAllowed(`You have already asked for a return ${MAX_REQUESTS} times for this order. Please contact BeautyBOX if you still want to return something.`);
    }
    const { items } = describe(order);
    for (const [index, wanted] of input.lines.entries()) {
      const item = items.find(({ line }) => line.id === wanted.orderLineId);
      if (!item) throw invalid("This item is not part of the order.", `lines[${index}].orderLineId`, "Not in this order.");
      if (wanted.quantity > item.requestable) {
        const name = [item.line.title, ...Object.values(item.line.attributes as Record<string, string>)].join(", ");
        const message = item.requestable === 0
          ? `${name} can no longer be returned, or a return was already asked for.`
          : `You can still return ${item.requestable} of ${name}.`;
        throw invalid(message, `lines[${index}].quantity`);
      }
    }
    await lockShopsOf(tx, order, input.lines.map((line) => line.orderLineId));
    const at = now();
    const verdict = canReturn({ reason: input.reason, sealed: input.sealed, deliveredConfirmedAt: await orderReturnWindowStart(tx, order), at });
    if (!verdict.ok) {
      if (verdict.code === "NOT_SEALED") throw notAllowed(NOT_SEALED_MESSAGE);
      if (verdict.code === "OUTSIDE_WINDOW") throw notAllowed("The 7-day return window for this order has passed. Contact support if something is wrong with an item.");
      throw notAllowed("This order's delivery has not been confirmed, so nothing can be returned yet.");
    }
    const { id } = await tx.returnRequest.create({
      data: {
        orderId, reason: input.reason, sealed: input.sealed, details, createdAt: at, updatedAt: at,
        lines: { create: input.lines.map(({ orderLineId, quantity }) => ({ orderLineId, quantity })) },
      },
      select: { id: true },
    });
    await audit(tx, {
      actor: { type: "CUSTOMER", id: null }, entityType: "return_request", entityId: id, action: "RETURN_REQUEST_CREATED",
      after: { orderId, reason: input.reason, sealed: input.sealed, lines: input.lines.map(({ orderLineId, quantity }) => ({ orderLineId, quantity })) }, requestId,
    });
    await createNotificationIntent(tx, { orderId, event: "RETURN_REQUESTED", intentKey: id });
    return id;
  });
}

/** POST /orders/{orderId}/return-requests/{requestId}/cancel. Until a part of it has been recorded. */
export async function cancelReturnRequest(
  viewer: OrderViewer, orderId: string, id: string, key: string, requestId: string | null = null,
): Promise<ReturnRequestView> {
  return shopperCommand({ viewer, orderId, key, requestId }, { name: "return-request-cancel", payload: { id }, status: 200 }, async (tx) => {
    const order = await readOrder(tx, orderId);
    const request = order.returnRequests.find((r) => r.id === id);
    if (!request) throw notFound();
    if (request.state === "CANCELLED") return id;
    if (!isOpenReturnRequest(request.state)) throw notAllowed("This return request is already closed.");
    if (order.returnRecords.some((record) => record.returnRequestId === id)) {
      throw notAllowed("We have already received a part of this return, so it can no longer be cancelled.");
    }
    await lockShopsOf(tx, order, request.lines.map((line) => line.orderLineId));
    await tx.returnRequest.update({ where: { id }, data: { state: "CANCELLED", version: { increment: 1 }, updatedAt: now() } });
    await audit(tx, {
      actor: { type: "CUSTOMER", id: null }, entityType: "return_request", entityId: id, action: "RETURN_REQUEST_CANCELLED",
      before: { state: request.state }, after: { orderId, state: "CANCELLED" }, requestId,
    });
    return id;
  });
}

export type ReturnDecision = { decision: "APPROVE" | "DECLINE" | "CLOSE"; message: string; expectedVersion: number };

/** What each decision starts from and ends in. CLOSE ends an approved request whose items were not accepted, or never came. */
const DECISIONS = {
  APPROVE: { from: "REQUESTED", to: "APPROVED", event: "RETURN_APPROVED", audited: "RETURN_REQUEST_APPROVED" },
  DECLINE: { from: "REQUESTED", to: "DECLINED", event: "RETURN_DECLINED", audited: "RETURN_REQUEST_DECLINED" },
  CLOSE: { from: "APPROVED", to: "DECLINED", event: "RETURN_CLOSED", audited: "RETURN_REQUEST_CLOSED" },
} as const;

/** POST /staff/return-requests/{requestId}/decision. The message is shown to the shopper on the order. */
export async function decideReturnRequest(
  staff: StaffIdentity, id: string, input: ReturnDecision, key: string, requestId: string | null = null,
): Promise<ReturnRequestView> {
  if (!can(staff.role, "fulfillment.write") || !can(staff.role, "refunds.request")) {
    throw new DomainError("FORBIDDEN", "Your role does not allow deciding on returns.");
  }
  const step = DECISIONS[input.decision];
  const message = cleanText(input.message, { lines: true });
  if (message.length > MAX_MESSAGE) throw invalid(`Write to the shopper in ${MAX_MESSAGE} characters or fewer.`, "message");
  if (!message && step.to === "DECLINED") throw invalid("Tell the shopper why.", "message", "Required.");
  const ref = await db().returnRequest.findUnique({ where: { id }, select: { orderId: true } });
  if (!ref) throw notFound();
  const { orderId } = ref;
  await commandTransaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:return-request-decision:${id}`, key, requestHash: hashToken(requestHash("decideReturnRequest", input)),
    });
    if (claim.kind === "REPLAY") return;
    await lockOrderAggregate(tx, orderId);
    const order = await readOrder(tx, orderId);
    const request = order.returnRequests.find((r) => r.id === id)!;
    if (request.version !== input.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "This return request changed. Review it before you decide.");
    }
    if (request.state !== step.from) {
      throw notAllowed(
        !isOpenReturnRequest(request.state) ? "This return request is already closed."
          : step.from === "APPROVED" ? "Only an approved return request can be closed. Decline it instead."
            : "This return request is already approved. Close it instead.",
      );
    }
    if (step.to === "DECLINED") await lockShopsOf(tx, order, request.lines.map((line) => line.orderLineId));
    await tx.returnRequest.update({
      where: { id }, data: { state: step.to, staffMessage: message || null, decidedByStaffId: staff.staffId, version: { increment: 1 }, updatedAt: now() },
    });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "return_request", entityId: id, action: step.audited,
      before: { state: request.state }, after: { orderId, state: step.to }, requestId,
    });
    await createNotificationIntent(tx, { orderId, event: step.event, intentKey: id });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "return_request", resourceId: id, responseStatus: 200 });
  }, "This order is being updated. Please try again in a moment.");
  return readRequest(orderId, id);
}
