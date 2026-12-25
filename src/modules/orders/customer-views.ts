import "server-only";
import { db } from "@/server/db";
import { notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { now } from "@/modules/shared/clock";
import { PRIMARY_FULFILLMENT_SEQUENCE } from "@/modules/fulfillment/primary";
import { madeByEarlierPayer } from "@/modules/operations/operations";
import { canViewOrder, type OrderViewer } from "./access";
import { rescheduleJob } from "@/modules/jobs/outbox";
import { PAYMENT_CHECK_KEY } from "@/modules/payments/start-payment";
import { transaction } from "@/server/db";
import { nextCheckDelaySeconds } from "@/modules/payments/handlers";

export type PaymentAttemptView = {
  id: string;
  orderId: string;
  state: "CREATED" | "PENDING" | "SUCCEEDED" | "FAILED";
  verificationFlag: "UNKNOWN" | "MISMATCH" | "NEEDS_REVIEW" | null;
  amountRwf: number;
  currency: "RWF";
  method: "MTN_MOMO_RWA" | "AIRTEL_RWA";
  payerPhoneMasked: string;
  statusUrl: string;
  nextCheckAfterSeconds: number;
  // Additions (docs/CONTRACT-CHANGES.md CC-03)
  orderReference: string;
  orderState: string;
  createdAt: string;
};

export async function getPaymentAttemptView(attemptId: string, viewer: OrderViewer): Promise<PaymentAttemptView> {
  const attempt = await db().paymentAttempt.findUnique({ where: { id: attemptId }, include: { order: true } });
  if (!attempt || !(await canViewOrder(attempt.orderId, viewer))) throw notFound();

  const unresolved = attempt.state === "CREATED" || attempt.state === "PENDING";
  if (unresolved) {
    // A status read may pull the next authoritative check forward (bounded by the job's own cadence).
    if (!attempt.nextCheckAt || attempt.nextCheckAt <= now()) {
      await transaction((tx) => rescheduleJob(tx, PAYMENT_CHECK_KEY(attempt.providerDepositId), now()));
    }
  }
  return {
    id: attempt.id,
    orderId: attempt.orderId,
    state: attempt.state,
    verificationFlag: attempt.verificationFlag,
    amountRwf: toRwf(attempt.amountRwf),
    currency: "RWF",
    method: attempt.method,
    payerPhoneMasked: attempt.payerPhoneMasked,
    statusUrl: `/api/v1/payments/${attempt.id}`,
    nextCheckAfterSeconds: unresolved ? Math.min(30, nextCheckDelaySeconds(attempt.checkCount)) : 300,
    orderReference: attempt.order.reference,
    orderState: attempt.order.state,
    createdAt: attempt.createdAt.toISOString(),
  };
}

export type CustomerOrderView = {
  id: string;
  reference: string;
  version: number;
  state: string;
  paymentState: string;
  lines: { title: string; sku: string; attributes: Record<string, string>; quantity: number; unitPriceRwf: number; bundleSavingRwf: number; lineTotalRwf: number }[];
  productsRwf: number;
  deliveryRwf: number;
  totalRwf: number;
  currency: "RWF";
  recipient: { name: string; phone: string; email?: string; landmark?: string; instructions?: string };
  destination: { lat: number; lng: number };
  createdAt: string;
  refunds: { id: string; amountRwf: number; state: string }[];
  // Additions (CC-04)
  isDemo: boolean;
  holdReason: string | null;
  paidAt: string | null;
  latestAttempt: { id: string; state: string } | null;
  fulfillment: { state: string; deliveredAt: string | null; promisedWindowStart: string | null; promisedWindowEnd: string | null } | null;
  // Additions (CC-04, I09/I11)
  cancellationRequest: { operationId: string; state: "PENDING" | "SUCCEEDED" | "FAILED"; outcome: string | null } | null;
  canRequestCancellation: boolean;
  /** True only for the browser session that placed a paid order (CC-08). */
  canCreatePrivateLink: boolean;
  // Additions (CC-55, M3b-2). `fulfillment` above stays the first trip.
  /** What the shopper was told at payment about when the bag arrives; null when nothing was promised. */
  estimatedDeliveryWindow: string | null;
  /** Every rider trip of the order, in order, with the shops whose goods it carries. */
  fulfillments: {
    id: string;
    sequence: number;
    state: string;
    heldAtHub: boolean;
    deliveredAt: string | null;
    promisedWindowStart: string | null;
    promisedWindowEnd: string | null;
    shopNames: string[];
  }[];
  /** The choice asked of the shopper when a shop cancels the larger part of the order (DR-186). */
  shopperChoice: {
    state: "NONE" | "PENDING" | "DELIVER_REMAINING" | "CANCEL_REST" | "EXPIRED";
    deadlineAt: string | null;
    /** The goods of the shops that have not cancelled. */
    remainingProductsRwf: number;
    cancelledShopNames: string[];
  };
  /** Each shop's part of the order, by its reference. Never a commission, a shop's net or a pickup code. */
  vendorSlices: { reference: string; shopName: string; state: string; subtotalRwf: number }[];
};

type RefundFacts = { id: string; receiptId: string; state: string; verificationFlag: string | null; createdAt: Date };

/**
 * Which of ALL the refunds of an order its page shows (RF-17): none until it is approved (a request may still be
 * rejected), and no failed refund that was followed by another refund from the same payment.
 */
export function shownRefunds<R extends RefundFacts>(refunds: R[]): R[] {
  const visible = refunds.filter((r) => r.state !== "REQUESTED" && r.state !== "REJECTED");
  // A failed refund still under finance review is never "replaced": its money may have left.
  return visible.filter((r) => r.state !== "FAILED" || r.verificationFlag === "NEEDS_REVIEW" || !visible.some((o) => o.receiptId === r.receiptId && o.state !== "FAILED" && o.createdAt > r.createdAt));
}

/**
 * What the customer is told about the refunds that are shown (RF-17): a provider-confirmed refund with a
 * different amount is "under review" (no amount is promised).
 */
function customerRefunds(refunds: (RefundFacts & { amountRwf: bigint })[]) {
  return shownRefunds(refunds).map((r) => ({
    id: r.id,
    amountRwf: toRwf(r.amountRwf),
    // A failed refund under finance review may still have paid out (DR-043).
    state: r.verificationFlag === "MISMATCH" || (r.verificationFlag === "NEEDS_REVIEW" && r.state === "FAILED") ? "UNDER_REVIEW" : r.state === "SUCCEEDED" || r.state === "FAILED" ? r.state : "PENDING",
  }));
}

export async function getCustomerOrderView(orderId: string, viewer: OrderViewer): Promise<CustomerOrderView> {
  if (!(await canViewOrder(orderId, viewer))) throw notFound();
  const order = await db().order.findUniqueOrThrow({
    where: { id: orderId },
    include: {
      lines: true,
      attempts: { orderBy: { createdAt: "desc" }, take: 1 },
      refundCases: { include: { refunds: true } },
      // Every trip; pickups are fetched below scoped by orderId so fulfillment_stops_order_id_id_idx is used.
      fulfillments: {
        orderBy: { sequence: "asc" },
        select: { id: true, sequence: true, state: true, heldAtHub: true, deliveredAt: true, promisedWindowStart: true, promisedWindowEnd: true },
      },
      operations: { where: { type: "CANCELLATION_REQUEST" }, orderBy: { createdAt: "desc" }, take: 1 },
    },
  });
  const lines = order.lines.filter((l) => l.snapshotRevision === order.snapshotRevision);
  const latest = order.operations[0];
  const request = latest && !madeByEarlierPayer(latest) ? latest : null;
  const primary = order.fulfillments.find((f) => f.sequence === PRIMARY_FULFILLMENT_SEQUENCE) ?? null;
  // The slices of the order as it stands now (current revision, not superseded) and its live pickups.
  const [slices, stops] = await Promise.all([
    db().vendorOrder.findMany({
      where: { orderId, snapshotRevision: order.snapshotRevision, supersededAt: null },
      orderBy: { reference: "asc" },
      select: { id: true, reference: true, state: true, subtotalRwf: true, seller: { select: { name: true } } },
    }),
    db().fulfillmentStop.findMany({
      // Scoped by orderId so PostgreSQL reads fulfillment_stops_order_id_id_idx; code columns are never selected.
      where: { orderId, state: { not: "CANCELLED" } },
      orderBy: [{ sequence: "asc" }, { id: "asc" }],
      select: { fulfillmentId: true, vendorOrderId: true },
    }),
  ]);
  const sliceShopName = new Map(slices.map((slice) => [slice.id, slice.seller.name]));
  const tripShops = new Map<string, string[]>();
  for (const stop of stops) {
    const shopName = sliceShopName.get(stop.vendorOrderId);
    if (!shopName) continue;
    const names = tripShops.get(stop.fulfillmentId) ?? [];
    if (!names.includes(shopName)) names.push(shopName);
    tripShops.set(stop.fulfillmentId, names);
  }
  const cancelled = slices.filter((slice) => slice.state === "CANCELLED_BEFORE_PICKUP");
  const beforeHandover = order.state === "AWAITING_PAYMENT" || order.state === "PAID" || order.state === "PREPARING" || order.state === "ON_HOLD";
  return {
    id: order.id,
    reference: order.reference,
    version: order.version,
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
    recipient: {
      name: order.recipientName,
      phone: order.recipientPhone,
      ...(order.recipientEmail ? { email: order.recipientEmail } : {}),
      ...(order.landmark ? { landmark: order.landmark } : {}),
      ...(order.instructions ? { instructions: order.instructions } : {}),
    },
    destination: { lat: Number(order.destinationLat), lng: Number(order.destinationLng) },
    createdAt: order.createdAt.toISOString(),
    refunds: customerRefunds(order.refundCases.flatMap((c) => c.refunds)),
    isDemo: order.dataOrigin !== "VERIFIED",
    holdReason: order.holdReason,
    paidAt: order.paidAt?.toISOString() ?? null,
    latestAttempt: order.attempts[0] ? { id: order.attempts[0].id, state: order.attempts[0].state } : null,
    fulfillment: primary
      ? {
          state: primary.state,
          deliveredAt: primary.deliveredAt?.toISOString() ?? null,
          promisedWindowStart: primary.promisedWindowStart?.toISOString() ?? null,
          promisedWindowEnd: primary.promisedWindowEnd?.toISOString() ?? null,
        }
      : null,
    cancellationRequest: request ? { operationId: request.id, state: request.state, outcome: request.outcome } : null,
    canRequestCancellation: beforeHandover && request?.state !== "PENDING",
    canCreatePrivateLink: order.paidAt !== null && viewer.guestSession?.id === order.guestSessionId && order.guestAccessRevokedAt === null,
    estimatedDeliveryWindow: order.estimatedDeliveryWindow,
    fulfillments: order.fulfillments.map((trip) => ({
      id: trip.id,
      sequence: trip.sequence,
      state: trip.state,
      heldAtHub: trip.heldAtHub,
      deliveredAt: trip.deliveredAt?.toISOString() ?? null,
      promisedWindowStart: trip.promisedWindowStart?.toISOString() ?? null,
      promisedWindowEnd: trip.promisedWindowEnd?.toISOString() ?? null,
      shopNames: tripShops.get(trip.id) ?? [],
    })),
    shopperChoice: {
      state: order.shopperChoiceState === null ? "NONE" : order.shopperChoiceState === "AUTO_CANCELLED" ? "EXPIRED" : order.shopperChoiceState,
      deadlineAt: order.shopperChoiceDeadlineAt?.toISOString() ?? null,
      remainingProductsRwf: toRwf(slices.filter((slice) => slice.state !== "CANCELLED_BEFORE_PICKUP").reduce((sum, slice) => sum + slice.subtotalRwf, 0n)),
      cancelledShopNames: [...new Set(cancelled.map((slice) => slice.seller.name))],
    },
    vendorSlices: slices.map((slice) => ({
      reference: slice.reference,
      shopName: slice.seller.name,
      state: slice.state,
      subtotalRwf: toRwf(slice.subtotalRwf),
    })),
  };
}
