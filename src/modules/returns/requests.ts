import "server-only";
import type { Prisma, ReturnReason } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { lockCustomer } from "@/modules/customers/identity";
import { cleanText } from "@/modules/customers/text";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { createNotificationIntent } from "@/modules/notifications/intents";
import { canViewOrder, orderAccess, viewerKey, type OrderViewer } from "@/modules/orders/access";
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
import { checkReturnLines, deliveryRefundOf, isCancelledSlice, NOT_SEALED_MESSAGE, orderReturnWindowStart, refundOwed, returnedUnits } from "./returns";

// Return requests (Phase 2 M4b, DR-203). Whoever can open a delivered order can ask to send items back within
// the 7 days, and Operations approves, declines or closes the request. A request moves no money: the goods are
// taken back and refunded only by acceptReturn (returns.ts), which completes the request. While it is open it
//
//  - keeps its units: requests and recorded returns together never exceed what was delivered;
//  - keeps the 7 days, which are measured when the shopper asks, not when the rider has been;
//  - holds back the matured earnings of the shops it names, from this order only (heldForReturnRequests).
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

/** While the switch is off every route answers 404 before it reads anything else. */
export async function assertReturnRequestsOn(): Promise<void> {
  if (!(await currentSettings()).returnRequestsEnabled) throw notFound();
}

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
  /** The refunds of the returns recorded for this request so far. */
  recordedRefundRwf: number;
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
    requestableQuantity: number;
    /** The value of 1, 2, ... units back, up to requestableQuantity. */
    valueRwf: number[];
  }[];
  /** The newest first. */
  requests: ReturnRequestView[];
};
export type StaffReturnRequest = ReturnRequestView & { orderReference: string; decidedByStaffId: string | null };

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

const unitsBack = (records: { lines: { orderLineId: string; quantity: number }[] }[], orderLineId: string): number =>
  records.flatMap((record) => record.lines).filter((line) => line.orderLineId === orderLineId).reduce((n, line) => n + line.quantity, 0);
const sum = (values: bigint[]) => values.reduce((n, value) => n + value, 0n);

/**
 * The order's current lines, its requests and what each open one would refund, as if the open ones were recorded
 * in the order they were made: the units go from the highest number down, and the delivery fee comes back once.
 */
function describe(order: OrderWithReturns) {
  const lines = order.lines.filter((line) => line.snapshotRevision === order.snapshotRevision);
  const slices = order.vendorOrders.filter((slice) => slice.snapshotRevision === order.snapshotRevision && slice.supersededAt === null);
  const taken = new Map(lines.map((line) => [line.id, unitsBack(order.returnRecords, line.id)]));
  let deliveryDue = order.returnRecords.every((record) => record.reason === "CHANGE_OF_MIND");

  const requests = order.returnRequests.map((request): ReturnRequestView => {
    const recorded = order.returnRecords.filter((record) => record.returnRequestId === request.id);
    const own = request.lines.map((line) => ({ ...line, recordedQuantity: unitsBack(recorded, line.orderLineId), orderLine: lines.find((l) => l.id === line.orderLineId)! }));
    let estimate: ReturnEstimate | null = null;
    if (isOpenReturnRequest(request.state)) {
      const items = sum(own.filter((line) => line.quantity > line.recordedQuantity).map((line) => {
        const [already, waiting] = [taken.get(line.orderLineId)!, line.quantity - line.recordedQuantity];
        taken.set(line.orderLineId, already + waiting);
        return returnedUnits(line.orderLine.lineTotalRwf, already, waiting, line.orderLine.quantity).amount;
      }));
      const changeOfMind = request.reason === "CHANGE_OF_MIND";
      const deliveryRefund = !changeOfMind && deliveryDue ? deliveryRefundOf(order) : 0n;
      if (!changeOfMind) deliveryDue = false;
      const charged = sum(recorded.filter((record) => record.reason === "CHANGE_OF_MIND").map((record) => record.collectionFeeRwf));
      const maxFee = changeOfMind ? order.deliveryRwf - charged : 0n;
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
      recordedRefundRwf: toRwf(sum(recorded.map((record) => record.refundRwf))),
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
  const inTime = canReturn({ reason: "FAULTY", sealed: true, deliveredConfirmedAt: start, at: now() }).ok;
  return {
    orderId, currency: "RWF",
    canAsk: inTime && items.some((item) => item.requestable > 0),
    askBy: start ? returnDeadline(start).toISOString() : null,
    deliveryRefundRwf: toRwf(deliveryRefund),
    maxCollectionFeeRwf: toRwf(order.deliveryRwf),
    lines: items.map(({ line, already, requestable }) => ({
      orderLineId: line.id, title: line.title, attributes: line.attributes as Record<string, string>, quantity: line.quantity,
      requestableQuantity: requestable,
      valueRwf: Array.from({ length: requestable }, (_, i) => toRwf(returnedUnits(line.lineTotalRwf, already, i + 1, line.quantity).amount)),
    })),
    requests: requests.reverse(),
  };
}

const PAGE = 25;

/** GET /staff/return-requests: the oldest first, so that nobody waits longest unseen. Needs orders.readContact, because of the shopper's words. */
export async function listReturnRequests(
  staff: StaffIdentity, query: { state?: ReturnRequestState; orderId?: string; cursor?: string; limit?: number } = {},
): Promise<{ items: StaffReturnRequest[]; nextCursor: string | null }> {
  if (!can(staff.role, "orders.readContact")) throw new DomainError("FORBIDDEN", "Your role cannot view return requests.");
  const limit = query.limit ?? PAGE;
  const anchor = query.cursor ? await db().returnRequest.findUnique({ where: { id: query.cursor }, select: { id: true, createdAt: true } }) : null;
  if (query.cursor && !anchor) throw notFound();
  const rows = await db().returnRequest.findMany({
    where: {
      ...(query.state ? { state: query.state } : {}), ...(query.orderId ? { orderId: query.orderId } : {}),
      ...(anchor ? { OR: [{ createdAt: { gt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { gt: anchor.id } }] } : {}),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: limit + 1, select: { id: true, orderId: true, decidedByStaffId: true },
  });
  const page = rows.slice(0, limit);
  const orders = await db().order.findMany({ where: { id: { in: [...new Set(page.map((row) => row.orderId))] } }, include: ORDER });
  const items = page.map((row) => {
    const order = orders.find((o) => o.id === row.orderId)!;
    return { ...requestIn(order, row.id), orderReference: order.reference, decidedByStaffId: row.decidedByStaffId };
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
    const { items } = describe(order);
    for (const [index, wanted] of input.lines.entries()) {
      const item = items.find(({ line }) => line.id === wanted.orderLineId);
      if (!item) throw invalid("This item is not part of the order.", `lines[${index}].orderLineId`, "Not in this order.");
      if (wanted.quantity > item.requestable) {
        const message = item.requestable === 0
          ? "This item can no longer be returned, or a return was already asked for."
          : `You can still return ${item.requestable} of this item.`;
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

/** What each decision starts from and ends in. CLOSE ends an approved request whose items were not accepted. */
const DECISIONS = {
  APPROVE: { from: "REQUESTED", to: "APPROVED", event: "RETURN_APPROVED", audited: "RETURN_REQUEST_APPROVED" },
  DECLINE: { from: "REQUESTED", to: "DECLINED", event: "RETURN_DECLINED", audited: "RETURN_REQUEST_DECLINED" },
  CLOSE: { from: "APPROVED", to: "DECLINED", event: "RETURN_DECLINED", audited: "RETURN_REQUEST_CLOSED" },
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

// ---- the shops' earnings -----------------------------------------------------------------------

/**
 * What a shop has earned, and could be paid out, on orders with an open return request that names its items. Only
 * those orders' earnings are held: the rest of its balance can go out as before (payouts.ts). Call it with the
 * seller locked to decide on a payout.
 *
 * Money already paid out cannot be held, and must not be held back from other orders instead. A payout is not
 * tied to orders, so each one records what it left free (vendor_payouts.free_balance_left_rwf): after it, the
 * earnings that were not held then are at most that. A payout from before M4b did not record it. Then the whole
 * earning counts as still here, which can only hold back too much, and only until the request closes.
 */
export async function heldForReturnRequests(tx: Tx, sellerId: string, at: Date = now()): Promise<bigint> {
  const rows = await tx.$queryRaw<{ sliceId: string; state: string; createdAt: Date; updatedAt: Date }[]>`
    WITH named AS (
      SELECT DISTINCT v.id AS slice_id, r.id, r.state, r.created_at, r.updated_at
        FROM commerce.return_requests r
        JOIN commerce.return_request_lines l ON l.request_id = r.id
        JOIN commerce.order_lines ol ON ol.id = l.order_line_id
        JOIN commerce.variants va ON va.id = ol.variant_id
        JOIN commerce.products p ON p.id = va.product_id
        JOIN commerce.vendor_orders v ON v.order_id = r.order_id AND v.seller_id = p.seller_id AND v.snapshot_revision = ol.snapshot_revision AND v.superseded_at IS NULL
       WHERE p.seller_id = ${sellerId}::uuid
         AND r.order_id IN (SELECT open.order_id FROM commerce.return_requests open WHERE open.state IN ('REQUESTED', 'APPROVED'))
    )
    SELECT slice_id AS "sliceId", state, created_at AS "createdAt", updated_at AS "updatedAt" FROM named
     WHERE slice_id IN (SELECT slice_id FROM named WHERE state IN ('REQUESTED', 'APPROVED'))`;
  if (rows.length === 0) return 0n;
  const sliceIds = [...new Set(rows.map((row) => row.sliceId))];
  const entries = await tx.vendorLedgerEntry.findMany({
    where: { sellerId, vendorOrderId: { in: sliceIds } }, select: { vendorOrderId: true, amountRwf: true, availableAt: true, createdAt: true },
  });
  const payouts = await tx.vendorPayout.findMany({
    where: { sellerId, state: { notIn: ["FAILED", "CANCELLED"] }, freeBalanceLeftRwf: { not: null } }, select: { createdAt: true, freeBalanceLeftRwf: true },
  });

  // Everything that happened, in order: a debit counts at once, a credit once it is available (as in sellerBalances).
  type Event = { time: number; sliceId: string; amount: bigint } | { time: number; left: bigint };
  const events: Event[] = [
    ...entries.map((entry) => ({
      time: entry.amountRwf < 0n ? entry.createdAt.getTime() : Math.max(entry.createdAt.getTime(), entry.availableAt.getTime()),
      sliceId: entry.vendorOrderId!, amount: entry.amountRwf,
    })),
    ...payouts.map((payout) => ({ time: payout.createdAt.getTime(), left: payout.freeBalanceLeftRwf! })),
  ];
  // At the same moment the payout comes last: it then counts what was there.
  events.sort((a, b) => a.time - b.time || Number("left" in a) - Number("left" in b));
  const heldAt = (sliceId: string, time: number) => rows.some((row) => row.sliceId === sliceId && row.createdAt.getTime() <= time
    && (isOpenReturnRequest(row.state) || row.updatedAt.getTime() >= time));

  // In the order in which they were earned: a payout pays the oldest earnings first.
  const here = new Map<string, bigint>();
  for (const event of events) {
    if (!("left" in event)) {
      if (event.time <= at.getTime() || event.amount < 0n) here.set(event.sliceId, (here.get(event.sliceId) ?? 0n) + event.amount);
      continue;
    }
    const free = [...here].filter(([sliceId, amount]) => amount > 0n && !heldAt(sliceId, event.time));
    let gone = sum(free.map(([, amount]) => amount)) - event.left;
    for (const [sliceId, amount] of free) {
      if (gone <= 0n) break;
      const paid = amount < gone ? amount : gone;
      here.set(sliceId, amount - paid);
      gone -= paid;
    }
  }
  return sum([...here.values()].filter((amount) => amount > 0n));
}

/** The part of the matured balance that open return requests keep from being paid out. */
export const heldPart = (maturedRwf: bigint, held: bigint): bigint => (maturedRwf <= 0n ? 0n : held < maturedRwf ? held : maturedRwf);

/** An order with a return request that is still going. */
export const OPEN_RETURN_REQUEST = { returnRequests: { some: { state: { in: OPEN_RETURN_REQUEST_STATES } } } } satisfies Prisma.OrderWhereInput;
