import "server-only";
import type { OrderState, Prisma } from "@/generated/prisma/client";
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

/** Enough to recognise an order. Who receives it, and where, is only on the order's own page. */
export type OrderSummary = {
  id: string; reference: string; createdAt: string; state: OrderState; totalRwf: number; itemTitles: string[];
};

const summarySelect = {
  id: true, reference: true, createdAt: true, state: true, totalRwf: true, snapshotRevision: true,
  lines: { select: { title: true, snapshotRevision: true }, orderBy: [{ title: "asc" }, { id: "asc" }] },
} satisfies Prisma.OrderSelect;

function summary(order: Prisma.OrderGetPayload<{ select: typeof summarySelect }>): OrderSummary {
  const titles = order.lines.filter((line) => line.snapshotRevision === order.snapshotRevision).map((line) => line.title);
  return {
    id: order.id, reference: order.reference, createdAt: order.createdAt.toISOString(), state: order.state,
    totalRwf: toRwf(order.totalRwf), itemTitles: [...new Set(titles)].slice(0, TITLES),
  };
}

/** Orders this browser can open by itself and that are not in the account yet: the newest 20. */
async function ordersOnThisBrowser(customerId: string, viewer: OrderViewer): Promise<OrderSummary[]> {
  const ways: Prisma.OrderWhereInput[] = [
    ...(viewer.guestSession ? [{ guestSessionId: viewer.guestSession.id, guestAccessRevokedAt: null }] : []),
    ...(viewer.orderSessionTokens.length > 0
      ? [{ orderSessions: { some: { sessionHash: { in: viewer.orderSessionTokens.map(hashToken) }, revokedAt: null, expiresAt: { gt: now() } } } }]
      : []),
  ];
  if (ways.length === 0) return [];
  const orders = await db().order.findMany({
    where: { OR: ways, claims: { none: { customerId, revokedAt: null } } },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: ORDERS_PER_PAGE, select: summarySelect,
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
    onThisBrowser: cursor === null ? await ordersOnThisBrowser(customerId, viewer) : [],
  };
}
