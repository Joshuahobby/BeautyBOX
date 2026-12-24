import "server-only";
import type { Tx } from "@/server/db";
import { db } from "@/server/db";
import { hashToken } from "@/server/crypto";
import { now } from "@/modules/shared/clock";
import type { CustomerContext } from "@/modules/customers/identity";
import type { GuestSession } from "@/modules/session/guest-session";

// Private order access (handoff Security-and-Operations "Private order access"): the
// original guest session (until a support reissue cuts it off), an order-scoped session
// obtained by exchanging a private link, or the signed-in account the order is saved to
// (DR-200, order_claims). An order reference or phone number
// never grants access, and "not yours" is indistinguishable from "does not exist".
//
// One order-scoped cookie per order (bb_order_<id>), so opening a second order's link
// never overwrites access to the first (RF-25).

export const ORDER_COOKIE_PREFIX = "bb_order_";
const MAX_ORDER_SESSIONS = 20;

export const orderCookieName = (orderId: string) => `${ORDER_COOKIE_PREFIX}${orderId.replace(/-/g, "")}`;

export type OrderViewer = { guestSession: GuestSession | null; orderSessionTokens: string[]; customer: CustomerContext | null };
/** What a browser itself holds, whoever is signed in. */
export type BrowserAccess = Pick<OrderViewer, "guestSession" | "orderSessionTokens">;
export type OrderAccess = { via: "GUEST" | "ORDER_SESSION" | "ACCOUNT"; expiresAt: Date };

/** Order-session tokens a browser presents (bounded; values are opaque bearer tokens). */
export function orderSessionTokensFrom(cookies: { name: string; value: string }[]): string[] {
  return cookies
    .filter((c) => c.name.startsWith(ORDER_COOKIE_PREFIX) && c.value.length >= 40 && c.value.length <= 200)
    .slice(0, MAX_ORDER_SESSIONS)
    .map((c) => c.value);
}

type AccessClient = Tx | ReturnType<typeof db>;

/**
 * How the viewer may see the order, or null. ACCOUNT gives what ORDER_SESSION gives: only the browser
 * that placed the order may create new private links.
 */
export async function orderAccess(orderId: string, viewer: OrderViewer, client: AccessClient = db()): Promise<OrderAccess | null> {
  const order = await client.order.findUnique({ where: { id: orderId }, select: { guestSessionId: true, guestAccessRevokedAt: true } });
  if (!order) return null;
  if (viewer.guestSession && order.guestSessionId === viewer.guestSession.id && order.guestAccessRevokedAt === null) {
    return { via: "GUEST", expiresAt: viewer.guestSession.expiresAt };
  }
  if (viewer.orderSessionTokens.length > 0) {
    const session = await client.orderSession.findFirst({
      where: { orderId, sessionHash: { in: viewer.orderSessionTokens.map(hashToken) }, revokedAt: null, expiresAt: { gt: now() } },
      orderBy: { expiresAt: "desc" },
    });
    if (session) return { via: "ORDER_SESSION", expiresAt: session.expiresAt };
  }
  if (viewer.customer) {
    // The session is read again, so signing out or a deletion ends this access at once.
    const { customerId, sessionId } = viewer.customer;
    const session = await client.customerSession.findFirst({
      where: {
        id: sessionId, customerId, revokedAt: null, expiresAt: { gt: now() },
        customer: { deletedAt: null, claims: { some: { orderId, revokedAt: null } } },
      },
      select: { expiresAt: true },
    });
    if (session) return { via: "ACCOUNT", expiresAt: session.expiresAt };
  }
  return null;
}

/**
 * Leaving an account on a shared phone (signing out, signing in as somebody else, deleting it): the orders
 * saved in it no longer open in this browser by its guest session or its links, so the next person cannot
 * read them. An order that can still be paid here, with no payment being checked, stays open with its cart,
 * except with `unpaidToo`: deleting the account ends its claims, so the next account here would be offered
 * that order. Paying the bag again opens a closed order here again (start-payment.ts). Other browsers keep
 * their access, and so does the account while it exists. Call it before any code, customer or session row is
 * locked or changed (shared/locks.ts). Returns how many orders.
 */
export async function endSavedOrderAccess(
  tx: Tx, customerId: string, browser: BrowserAccess, { unpaidToo = false }: { unpaidToo?: boolean } = {},
): Promise<number> {
  const guestSessionId = browser.guestSession?.id ?? null;
  const sessionHashes = browser.orderSessionTokens.map(hashToken);
  if (!guestSessionId && sessionHashes.length === 0) return 0;
  const orders = await tx.$queryRaw<{ id: string }[]>`
    SELECT o.id FROM commerce.order_claims c JOIN commerce.orders o ON o.id = c.order_id
     WHERE c.customer_id = ${customerId}::uuid AND c.revoked_at IS NULL
       AND (${unpaidToo}::boolean OR o.state <> 'AWAITING_PAYMENT'
         OR EXISTS (SELECT 1 FROM commerce.payment_receipts r WHERE r.order_id = o.id)
         OR EXISTS (SELECT 1 FROM commerce.payment_attempts p WHERE p.order_id = o.id AND p.state IN ('CREATED', 'PENDING')))
       AND ((o.guest_session_id = ${guestSessionId}::uuid AND o.guest_access_revoked_at IS NULL)
         OR o.id IN (SELECT s.order_id FROM commerce.order_sessions s WHERE s.session_hash = ANY(${sessionHashes}) AND s.revoked_at IS NULL))
     ORDER BY o.id FOR UPDATE OF o`;
  if (orders.length === 0) return 0;
  const at = now();
  const ids = orders.map((order) => order.id);
  if (guestSessionId) {
    await tx.order.updateMany({ where: { id: { in: ids }, guestSessionId, guestAccessRevokedAt: null }, data: { guestAccessRevokedAt: at } });
  }
  await tx.orderSession.updateMany({ where: { orderId: { in: ids }, sessionHash: { in: sessionHashes }, revokedAt: null }, data: { revokedAt: at } });
  return orders.length;
}

export async function canViewOrder(orderId: string, viewer: OrderViewer): Promise<boolean> {
  return (await orderAccess(orderId, viewer)) !== null;
}

/** Stable identity of the viewer for idempotency scopes and rate limits (no raw tokens). */
export function viewerKey(viewer: OrderViewer): string {
  if (viewer.guestSession) return `guest:${viewer.guestSession.id}`;
  if (viewer.orderSessionTokens.length > 0) return `order-session:${hashToken([...viewer.orderSessionTokens].sort().join("|"))}`;
  if (viewer.customer) return `customer:${viewer.customer.customerId}`;
  return "anonymous";
}
