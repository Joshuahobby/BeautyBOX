import "server-only";
import type { OrderPaymentState, OrderState, Prisma } from "@/generated/prisma/client";
import type { OrderViewer } from "@/modules/orders/access";
import { now } from "@/modules/shared/clock";
import { notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { hashToken } from "@/server/crypto";
import { db } from "@/server/db";
import type { CustomerContext } from "./identity";

// Order history of an account (Phase 2 M4a, DR-200): the orders with an active claim, never those whose
// address merely looks the same.

export const ORDERS_PER_PAGE = 20;
const TITLES = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Enough to recognise an order: up to 3 product names, and how many more there are. Who receives it, and
 * where, is only on the order's own page.
 */
export type OrderSummary = {
  id: string; reference: string; createdAt: string; state: OrderState; paymentState: OrderPaymentState; totalRwf: number;
  itemTitles: string[]; moreItems: number;
};

const summarySelect = {
  id: true, reference: true, createdAt: true, state: true, paymentState: true, totalRwf: true, snapshotRevision: true,
  lines: { select: { title: true, snapshotRevision: true }, orderBy: [{ title: "asc" }, { id: "asc" }] },
} satisfies Prisma.OrderSelect;

function summary(order: Prisma.OrderGetPayload<{ select: typeof summarySelect }>): OrderSummary {
  const titles = [...new Set(order.lines.filter((line) => line.snapshotRevision === order.snapshotRevision).map((line) => line.title))];
  return {
    id: order.id, reference: order.reference, createdAt: order.createdAt.toISOString(), state: order.state, paymentState: order.paymentState,
    totalRwf: toRwf(order.totalRwf), itemTitles: titles.slice(0, TITLES), moreItems: Math.max(0, titles.length - TITLES),
  };
}

/**
 * Orders this browser can open by itself and that nobody has saved yet: the newest 20. An order somebody
 * saved is left out whoever that is, so a shared phone does not show it to the next person. The orders are
 * reached through the session's carts and checkouts, because orders has no index on the guest session.
 */
export async function ordersOnThisBrowser(viewer: OrderViewer): Promise<OrderSummary[]> {
  const links = viewer.orderSessionTokens.length === 0 ? [] : await db().orderSession.findMany({
    where: { sessionHash: { in: viewer.orderSessionTokens.map(hashToken) }, revokedAt: null, expiresAt: { gt: now() } }, select: { orderId: true },
  });
  if (!viewer.guestSession && links.length === 0) return [];
  const guestSessionId = viewer.guestSession?.id ?? null;
  const found = await db().$queryRaw<{ id: string }[]>`
    SELECT o.id FROM (
      SELECT o.id, o.created_at FROM commerce.carts c
        JOIN commerce.checkouts k ON k.cart_id = c.id JOIN commerce.orders o ON o.checkout_id = k.id
       WHERE c.guest_session_id = ${guestSessionId}::uuid AND o.guest_session_id = c.guest_session_id AND o.guest_access_revoked_at IS NULL
      UNION
      SELECT o.id, o.created_at FROM commerce.orders o WHERE o.id = ANY(${links.map((link) => link.orderId)}::uuid[])
    ) o
     WHERE NOT EXISTS (SELECT 1 FROM commerce.order_claims a WHERE a.order_id = o.id AND a.revoked_at IS NULL)
     ORDER BY o.created_at DESC, o.id LIMIT ${ORDERS_PER_PAGE}`;
  if (found.length === 0) return [];
  const orders = await db().order.findMany({
    where: { id: { in: found.map((order) => order.id) } }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: summarySelect,
  });
  return orders.map(summary);
}

/**
 * GET /account/orders: 20 a page, the last saved first. The cursor is the last claim of the page before.
 * `onThisBrowser` is filled on the first page only.
 */
export async function listCustomerOrders(
  customer: CustomerContext, viewer: OrderViewer, cursor: string | null,
): Promise<{ items: OrderSummary[]; nextCursor: string | null; onThisBrowser: OrderSummary[] }> {
  const { customerId } = customer;
  if (cursor !== null && !UUID.test(cursor)) throw notFound();
  // A claim that has ended since still marks its place.
  const from = cursor === null ? null : await db().orderClaim.findFirst({ where: { id: cursor, customerId }, select: { id: true, createdAt: true } });
  if (cursor !== null && !from) throw notFound();
  const claims = await db().orderClaim.findMany({
    where: {
      customerId, revokedAt: null,
      ...(from ? { OR: [{ createdAt: { lt: from.createdAt } }, { createdAt: from.createdAt, id: { gt: from.id } }] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: ORDERS_PER_PAGE + 1, select: { id: true, order: { select: summarySelect } },
  });
  const page = claims.slice(0, ORDERS_PER_PAGE);
  return {
    items: page.map((claim) => summary(claim.order)),
    nextCursor: claims.length > ORDERS_PER_PAGE ? page.at(-1)!.id : null,
    onThisBrowser: cursor === null ? await ordersOnThisBrowser(viewer) : [],
  };
}

/** For the order's own page: saved to this shopper's account, to somebody's, or to none. */
export async function orderSavedTo(orderId: string, customer: CustomerContext | null): Promise<"me" | "another" | "none"> {
  const claim = await db().orderClaim.findFirst({ where: { orderId, revokedAt: null }, select: { customerId: true } });
  if (!claim) return "none";
  return claim.customerId === customer?.customerId ? "me" : "another";
}
