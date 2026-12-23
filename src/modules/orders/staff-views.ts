import "server-only";
import type { DeliveryState, FulfillmentStopState, OrderState, Prisma, SellerStatus, SellerType, ShopperChoiceState, VendorOrderState } from "@/generated/prisma/client";
import { MAX_PICKUP_CODE_ATTEMPTS } from "@/modules/fulfillment/pickup-code";
import { db } from "@/server/db";
import { notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { PRIMARY_FULFILLMENT_SEQUENCE } from "@/modules/fulfillment/primary";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { receiptBudget } from "@/modules/refunds/refunds";

// Staff order projections (A01/A02, contract StaffOrder). Payment and fulfilment are shown
// as separate facts. Contact and destination are visible only to roles whose work needs
// them; supplier costs and payer numbers are never shown here.

export type StaffOrderView = {
  id: string;
  reference: string;
  version: number;
  archivedAt: string | null;
  state: OrderState;
  paymentState: string;
  lines: { title: string; sku: string; attributes: Record<string, string>; quantity: number; unitPriceRwf: number; bundleSavingRwf: number; lineTotalRwf: number }[];
  productsRwf: number;
  deliveryRwf: number;
  totalRwf: number;
  currency: "RWF";
  recipient: { name: string; phone: string; email?: string; landmark?: string; instructions?: string };
  /** Null for roles without contact access (CC-11). */
  destination: { lat: number; lng: number } | null;
  createdAt: string;
  refunds: {
    id: string;
    amountRwf: number;
    state: string;
    version: number;
    reason: string;
    receiptId: string;
    verificationFlag: string | null;
    providerAmountRwf: number | null;
    // Additions (CC-19): what finance looks up in the provider's dashboard, and the provider
    // reference finance recorded when it resolved a review as paid by the provider.
    providerRefundId: string | null;
    failureCode: string | null;
    resolutionReference: string | null;
  }[];
  allocationState: "UNALLOCATED" | "RESERVED" | "COMMITTED" | "SHIPPED" | "RELEASED";
  riderReference: string | null;
  /** Straight-line distance from Silverback Mall in metres, when the quote stored it. */
  distanceMetres: number | null;
  exceptions: string[];
  audit: { occurredAt: string; action: string; actorLabel: string; reason: string | null }[];
  // Additions (CC-11)
  isDemo: boolean;
  holdReason: string | null;
  deliveryState: string | null;
  contactVisible: boolean;
  cancellationRequest: { operationId: string; reason: string; requestedAt: string } | null;
  /** `providerPaymentId` (CC-19): the payment's id at the provider (pawaPay depositId), for its dashboard. */
  receipts: { id: string; amountRwf: number; disposition: string; verifiedAt: string; remainingRefundableRwf: number; providerPaymentId: string }[];
  attempts: { id: string; state: string; verificationFlag: string | null; method: string; createdAt: string }[];
  notifications: { event: string; state: string; lastErrorCode: string | null; createdAt: string }[];
  deliveryAttempts: { outcome: string; occurredAt: string; custody: string | null; reason: string | null }[];
  // Additions (CC-55, M3b-2): what Staff -> Orders needs to run a marketplace order.
  hasThirdParty: boolean;
  complaintPayoutHoldActive: boolean;
  shopperChoiceState: ShopperChoiceState | null;
  shopperChoiceDeadlineAt: string | null;
  estimatedDeliveryWindow: string | null;
  isDeliveryOverridden: boolean;
  /** The delivery fee that still applies after cancelled slices; null for an order from before M3a. */
  effectiveDeliveryRwf: number | null;
  /** The order's current slices, one per seller, each with its rider pickup. Never a pickup code. */
  vendorSlices: StaffVendorSliceView[];
  /** Every rider trip of the order, in order. */
  fulfillments: {
    id: string;
    sequence: number;
    state: DeliveryState;
    riderReference: string | null;
    heldAtHub: boolean;
    splitReason: string | null;
    collectedAt: string | null;
    deliveredAt: string | null;
    deliveredConfirmedAt: string | null;
  }[];
};

export type StaffVendorSliceView = {
  id: string;
  reference: string;
  sellerId: string;
  sellerName: string;
  sellerType: SellerType;
  sellerStatus: SellerStatus;
  state: VendorOrderState;
  subtotalRwf: number;
  slaDeadlineAt: string | null;
  acceptedAt: string | null;
  readyForPickupAt: string | null;
  pickedUpAt: string | null;
  deliveredConfirmedAt: string | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
  /** The live pickup of the slice, else its latest cancelled one; null until a trip is planned. */
  stop: {
    id: string;
    fulfillmentId: string;
    fulfillmentSequence: number;
    state: FulfillmentStopState;
    sequence: number;
    pickupCodeAttempts: number;
    /** Too many wrong codes: only Operations can confirm this pickup now. */
    pickupCodeLocked: boolean;
  } | null;
};

const iso = (value: Date | null) => (value ? value.toISOString() : null);

/** History rows returned on the order screen (newest kept). */
export const AUDIT_LIMIT = 100;

/** Contract-valid masked phone: the last two digits only (+2507******12). */
const maskPhone = (phone: string) => `+2507******${phone.slice(-2)}`;

// Free-text reasons on these actions are written by fulfilment/support staff and can carry
// contact or address details; roles without contact access do not see them (RF-23).
const CONTACT_BEARING_ACTIONS = new Set([
  "ORDER_ASSIGN_RIDER",
  "ORDER_HAND_OVER",
  "ORDER_CONFIRM_DELIVERY",
  "ORDER_RECORD_FAILED_ATTEMPT",
  "ORDER_HOLD",
  "ORDER_CANCEL",
  "ORDER_START_PREPARATION",
  "CANCELLATION_REQUESTED",
  "ORDER_ACCESS_REISSUED",
  // A recipient correction's reason often repeats the new phone or address.
  "ORDER_EDIT_RECIPIENT",
  "ORDER_DELETE_ORDER",
  "ORDER_RESTORE_ORDER",
]);

export type StaffOrderFilter = { archived?: boolean; state?: OrderState; reference?: string; from?: Date; to?: Date; cancellationRequested?: boolean };
export type StaffOrderSort = "newest" | "oldest";

function orderWhere(input: StaffOrderFilter): Prisma.OrderWhereInput {
  return {
    archivedAt: input.archived ? { not: null } : null,
    ...(input.state ? { state: input.state } : {}),
    ...(input.reference ? { reference: { contains: input.reference.trim().toUpperCase() } } : {}),
    ...(input.cancellationRequested ? { operations: { some: { type: "CANCELLATION_REQUEST", state: "PENDING" } } } : {}),
    ...(input.from || input.to ? { createdAt: { ...(input.from ? { gte: input.from } : {}), ...(input.to ? { lte: input.to } : {}) } } : {}),
  };
}

/**
 * The staff order queue (A01) with the fields the Staff → Orders page needs beyond the
 * contract summary: when payment was confirmed, so the queue can show how long paid work
 * has waited. `sort: "oldest"` serves first-in, first-out queues.
 */
export async function staffOrderQueue(input: StaffOrderFilter & { sort?: StaffOrderSort; limit?: number; cursor?: string | null }) {
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 50);
  const direction = input.sort === "oldest" ? "asc" : "desc";
  const rows = await db().order.findMany({
    where: orderWhere(input),
    orderBy: [{ createdAt: direction }, { id: "asc" }],
    take: limit + 1,
    ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
    include: {
      lines: { select: { snapshotRevision: true, quantity: true } },
      fulfillments: { where: { sequence: PRIMARY_FULFILLMENT_SEQUENCE }, take: 1, select: { state: true } },
      attempts: { orderBy: { createdAt: "desc" }, take: 1, select: { verificationFlag: true } },
      operations: { where: { type: "CANCELLATION_REQUEST", state: "PENDING" }, take: 1, select: { id: true } },
      notifications: { where: { state: { in: ["FAILED", "UNKNOWN"] } }, take: 1, select: { id: true } },
    },
  });
  return {
    items: rows.slice(0, limit).map((o) => ({
      id: o.id,
      reference: o.reference,
      version: o.version,
      state: o.state,
      paymentState: o.paymentState,
      totalRwf: toRwf(o.totalRwf),
      itemCount: o.lines.filter((l) => l.snapshotRevision === o.snapshotRevision).reduce((n, l) => n + l.quantity, 0),
      deliveryState: o.fulfillments[0]?.state ?? null,
      holdReason: o.holdReason,
      createdAt: o.createdAt.toISOString(),
      paidAt: o.paidAt?.toISOString() ?? null,
      isDemo: o.dataOrigin !== "VERIFIED",
      attentionFlag: o.attempts[0]?.verificationFlag ?? null,
      cancellationRequested: o.operations.length > 0,
      smsProblem: o.notifications.length > 0,
    })),
    nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
  };
}

/** Contract listStaffOrders: the queue summary without page-only fields (CC-11). */
export async function listStaffOrders(input: StaffOrderFilter & { limit?: number; cursor?: string | null }) {
  const page = await staffOrderQueue({ ...input, sort: "newest" });
  return { items: page.items.map(({ paidAt: _paidAt, ...item }) => item), nextCursor: page.nextCursor };
}

/** Orders per state, and pending cancellation requests, for the same reference and date filter. */
export async function staffOrderCounts(input: Omit<StaffOrderFilter, "state" | "cancellationRequested">) {
  const where = orderWhere(input);
  const [byState, cancellationRequests] = await Promise.all([
    db().order.groupBy({ by: ["state"], where, _count: { _all: true } }),
    db().order.count({ where: orderWhere({ ...input, cancellationRequested: true }) }),
  ]);
  const states = Object.fromEntries(byState.map((g) => [g.state, g._count._all])) as Partial<Record<OrderState, number>>;
  return { states, total: byState.reduce((n, g) => n + g._count._all, 0), cancellationRequests };
}

export async function getStaffOrder(staff: StaffIdentity, orderId: string): Promise<StaffOrderView> {
  const order = await db().order.findUnique({
    where: { id: orderId },
    include: {
      lines: { include: { allocations: true } },
      fulfillments: { orderBy: { sequence: "asc" } },
      attempts: { orderBy: { createdAt: "asc" } },
      refundCases: { include: { refunds: { orderBy: { createdAt: "asc" } } } },
      receipts: { orderBy: { verifiedAt: "asc" } },
      operations: { where: { type: "CANCELLATION_REQUEST", state: "PENDING" }, take: 1 },
      notifications: { orderBy: { createdAt: "asc" } },
      deliveryAttempts: { orderBy: { occurredAt: "asc" } },
    },
  });
  if (!order) throw notFound();
  const lines = order.lines.filter((l) => l.snapshotRevision === order.snapshotRevision);
  const primary = order.fulfillments.find((f) => f.sequence === PRIMARY_FULFILLMENT_SEQUENCE) ?? null;
  const [slices, stops] = await Promise.all([
    // The slices of the order as it stands now: its current revision, not superseded.
    db().vendorOrder.findMany({
      where: { orderId, snapshotRevision: order.snapshotRevision, supersededAt: null },
      orderBy: { sliceIndex: "asc" },
      select: {
        id: true, reference: true, sellerId: true, sellerType: true, state: true, subtotalRwf: true, slaDeadlineAt: true, acceptedAt: true,
        readyForPickupAt: true, pickedUpAt: true, deliveredConfirmedAt: true, cancelledAt: true, cancellationReason: true,
        seller: { select: { name: true, status: true } },
      },
    }),
    db().fulfillmentStop.findMany({
      // Scoped by orderId so PostgreSQL reads fulfillment_stops_order_id_id_idx instead of scanning the table.
      where: { orderId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      // The code's hash and its encrypted copy are never selected.
      select: { id: true, fulfillmentId: true, vendorOrderId: true, state: true, sequence: true, pickupCodeAttempts: true, pickupCodeLockedAt: true },
    }),
  ]);
  const tripSequence = new Map(order.fulfillments.map((trip) => [trip.id, trip.sequence]));
  const stopOf = (vendorOrderId: string): StaffVendorSliceView["stop"] => {
    const own = stops.filter((stop) => stop.vendorOrderId === vendorOrderId);
    const stop = own.find((candidate) => candidate.state !== "CANCELLED") ?? own[0];
    if (!stop) return null;
    return {
      id: stop.id,
      fulfillmentId: stop.fulfillmentId,
      fulfillmentSequence: tripSequence.get(stop.fulfillmentId) ?? 0,
      state: stop.state,
      sequence: stop.sequence,
      pickupCodeAttempts: stop.pickupCodeAttempts,
      // Locked by its timestamp or by the count alone, the rule the pickup command and the dispatch brief use.
      pickupCodeLocked: stop.pickupCodeLockedAt !== null || stop.pickupCodeAttempts >= MAX_PICKUP_CODE_ATTEMPTS,
    };
  };
  const allocations = lines.flatMap((l) => l.allocations);
  const allocationState: StaffOrderView["allocationState"] =
    allocations.length === 0
      ? (await db().reservation.count({ where: { orderId, state: "ACTIVE" } })) > 0
        ? "RESERVED"
        : "UNALLOCATED"
      : allocations.every((a) => a.state === "SHIPPED")
        ? "SHIPPED"
        : allocations.every((a) => a.state === "RELEASED")
          ? "RELEASED"
          : "COMMITTED";
  const exceptions: string[] = [];
  for (const a of order.attempts) if (a.verificationFlag) exceptions.push(`PAYMENT_${a.verificationFlag}`);
  if (order.holdReason) exceptions.push(`HOLD_${order.holdReason}`);
  if (order.refundCases.some((c) => c.state === "OPEN")) exceptions.push("REFUND_CASE_OPEN");
  if (order.refundCases.some((c) => c.refunds.some((r) => r.verificationFlag === "MISMATCH"))) exceptions.push("REFUND_AMOUNT_MISMATCH");
  if (order.refundCases.some((c) => c.refunds.some((r) => r.verificationFlag === "NEEDS_REVIEW"))) exceptions.push("REFUND_NEEDS_REVIEW");
  if (order.operations.length > 0) exceptions.push("CANCELLATION_REQUESTED");
  if (order.notifications.some((n) => n.state === "FAILED")) exceptions.push("SMS_FAILED");
  if (order.notifications.some((n) => n.state === "UNKNOWN")) exceptions.push("SMS_OUTCOME_UNKNOWN");
  const receipts = [];
  for (const r of order.receipts) {
    const budget = await receiptBudget(db(), r.id);
    const attempt = order.attempts.find((a) => a.id === r.attemptId);
    receipts.push({
      id: r.id,
      amountRwf: budget.collected,
      disposition: r.disposition,
      verifiedAt: r.verifiedAt.toISOString(),
      remainingRefundableRwf: budget.remaining,
      providerPaymentId: attempt?.providerDepositId ?? r.evidenceRef,
    });
  }
  const request = order.operations[0] ?? null;
  const contactVisible = can(staff.role, "orders.readContact");
  // The latest events matter most on a long-running order: keep the newest 100, shown oldest first.
  const auditRows = (await db().auditEvent.findMany({ where: { entityType: "order", entityId: orderId }, orderBy: { occurredAt: "desc" }, take: AUDIT_LIMIT })).reverse();
  const staffIds = [...new Set(auditRows.filter((r) => r.actorType === "STAFF" && r.actorId).map((r) => r.actorId!))];
  const names = new Map((await db().staffMember.findMany({ where: { id: { in: staffIds } } })).map((m) => [m.id, m.displayName]));
  return {
    id: order.id,
    reference: order.reference,
    version: order.version,
    archivedAt: order.archivedAt?.toISOString() ?? null,
    state: order.state,
    paymentState: order.paymentState,
    lines: lines.map((l) => ({
      title: l.title,
      sku: l.sku,
      attributes: l.attributes as Record<string, string>,
      quantity: l.quantity,
      unitPriceRwf: toRwf(l.unitPriceRwf),
      bundleSavingRwf: toRwf(l.bundleSavingRwf),
      lineTotalRwf: toRwf(l.lineTotalRwf),
    })),
    productsRwf: toRwf(order.productsRwf),
    deliveryRwf: toRwf(order.deliveryRwf),
    totalRwf: toRwf(order.totalRwf),
    currency: "RWF",
    recipient: contactVisible
      ? {
          name: order.recipientName,
          phone: order.recipientPhone,
          ...(order.recipientEmail ? { email: order.recipientEmail } : {}),
          ...(order.landmark ? { landmark: order.landmark } : {}),
          ...(order.instructions ? { instructions: order.instructions } : {}),
        }
      : { name: order.recipientName, phone: maskPhone(order.recipientPhone) },
    destination: contactVisible ? { lat: Number(order.destinationLat), lng: Number(order.destinationLng) } : null,
    createdAt: order.createdAt.toISOString(),
    refunds: order.refundCases
      .flatMap((c) => c.refunds)
      .map((r) => ({
        id: r.id,
        amountRwf: toRwf(r.amountRwf),
        state: r.state,
        version: r.version,
        reason: r.reason,
        receiptId: r.receiptId,
        verificationFlag: r.verificationFlag,
        providerAmountRwf: r.providerAmountRwf === null ? null : toRwf(r.providerAmountRwf),
        providerRefundId: r.providerRefundId,
        failureCode: r.failureCode,
        resolutionReference: r.resolutionReference,
      })),
    allocationState,
    riderReference: primary?.riderReference ?? null,
    distanceMetres: order.distanceMetres === null ? null : Number(order.distanceMetres),
    exceptions,
    audit: auditRows.map((r) => ({
      occurredAt: r.occurredAt.toISOString(),
      action: r.action,
      actorLabel: r.actorType === "STAFF" ? (names.get(r.actorId ?? "") ?? "Staff") : r.actorType === "CUSTOMER" ? "Customer" : r.actorType === "PROVIDER" ? "Payment provider" : "System",
      reason: contactVisible || !CONTACT_BEARING_ACTIONS.has(r.action) ? r.reason : null,
    })),
    isDemo: order.dataOrigin !== "VERIFIED",
    holdReason: order.holdReason,
    deliveryState: primary?.state ?? null,
    contactVisible,
    cancellationRequest: request ? { operationId: request.id, reason: request.reason, requestedAt: request.createdAt.toISOString() } : null,
    receipts,
    attempts: order.attempts.map((a) => ({ id: a.id, state: a.state, verificationFlag: a.verificationFlag, method: a.method, createdAt: a.createdAt.toISOString() })),
    notifications: order.notifications.map((n) => ({ event: n.event, state: n.state, lastErrorCode: n.lastErrorCode, createdAt: n.createdAt.toISOString() })),
    deliveryAttempts: order.deliveryAttempts.map((d) => ({ outcome: d.outcome, occurredAt: d.occurredAt.toISOString(), custody: d.goodsCustody, reason: contactVisible ? d.reason : null })),
    hasThirdParty: slices.some((slice) => slice.sellerType === "THIRD_PARTY"),
    complaintPayoutHoldActive: order.complaintPayoutHoldActive,
    shopperChoiceState: order.shopperChoiceState,
    shopperChoiceDeadlineAt: iso(order.shopperChoiceDeadlineAt),
    estimatedDeliveryWindow: order.estimatedDeliveryWindow,
    isDeliveryOverridden: order.isDeliveryOverridden,
    effectiveDeliveryRwf: order.effectiveDeliveryRwf === null ? null : toRwf(order.effectiveDeliveryRwf),
    vendorSlices: slices.map((slice) => ({
      id: slice.id,
      reference: slice.reference,
      sellerId: slice.sellerId,
      sellerName: slice.seller.name,
      sellerType: slice.sellerType,
      sellerStatus: slice.seller.status,
      state: slice.state,
      subtotalRwf: toRwf(slice.subtotalRwf),
      slaDeadlineAt: iso(slice.slaDeadlineAt),
      acceptedAt: iso(slice.acceptedAt),
      readyForPickupAt: iso(slice.readyForPickupAt),
      pickedUpAt: iso(slice.pickedUpAt),
      deliveredConfirmedAt: iso(slice.deliveredConfirmedAt),
      cancelledAt: iso(slice.cancelledAt),
      cancellationReason: slice.cancellationReason,
      stop: stopOf(slice.id),
    })),
    fulfillments: order.fulfillments.map((trip) => ({
      id: trip.id,
      sequence: trip.sequence,
      state: trip.state,
      riderReference: trip.riderReference,
      heldAtHub: trip.heldAtHub,
      splitReason: trip.splitReason,
      collectedAt: iso(trip.collectedAt),
      deliveredAt: iso(trip.deliveredAt),
      deliveredConfirmedAt: iso(trip.deliveredConfirmedAt),
    })),
  };
}
