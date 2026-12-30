import "server-only";
import type { Order, PaymentReceipt, RefundCase, Seller } from "@/generated/prisma/client";
import { isCommandTimeout, transaction, type Tx } from "@/server/db";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockVendorOrders } from "@/modules/orders/vendor-orders";

// Row-lock helpers for the Phase 2 M3a financial commands. DR-011 fixes one global lock order:
//
//   checkout -> order -> vendor_orders (ASC id) -> fulfillments (ASC id) -> fulfillment_stops (ASC id)
//   -> payment_attempt -> reservation -> allocations -> inventory_lots (ASC id) -> payment_receipt
//   -> refund_cases -> refund_obligations -> refunds (ASC id) -> operations -> sellers (ASC id)
//   -> vendor_payouts (ASC id)
//
// Shopper accounts (M4a) add three advisory locks, taken before any row, and then their own rows. These
// come after the order (and its checkout, slices and cart, where a command locks those too):
//
//   persona grants (shared/personas.ts) -> the browser's codes -> the account's codes (both customers/codes.ts)
//   -> checkout -> order -> customer_codes -> customer_profile -> order_claims -> customer_sessions
//
// The alert enrolments of an order (push_enrollments) are ended just before its operations, so after every lock
// of both lists except the last two: ... -> push_enrollments -> operations -> sellers -> vendor_payouts.
// Whoever ends them for the order holds the order, as enrolling does. A device that withdraws, a delivery
// that is over and the expiry sweep change enrolments without it, and lock nothing of the order after that.
// The enrolments of several orders have no fixed order against the sweep and `unsubscribe` (push.ts): a deadlock
// there is tried again, or the sweep runs again on the next tick. A payment that ends enrolments is tried again
// too, before any money is requested.
//
// An account deletion goes nearly all the way: persona grants, the account's codes, this browser's open
// checkouts (ASC id), the account's orders that close in it together with its other unpaid ones (ASC id, one
// statement), then the rows of its codes, profile, claims and sessions, and last the enrolments and
// cancellation requests of its unpaid orders, unless a payment has no certain outcome yet. Signing out does
// the same from the checkouts to the sessions, for the orders that close here only. A payment that somebody
// else than before makes ends the earlier claim after the order, and the enrolments and the request after the
// lots (payments/start-payment.ts). A browser whose session ended elsewhere takes the checkouts and the orders
// only (closeEndedSession, customers/identity.ts), and so does one in which somebody else signed in.
//
// Verified reviews (M4b): for a shop review its vendor_order (KEY SHARE, as the foreign key takes) ->
// customer_profile -> order_claims -> the one product or the one seller -> the review.
// Never both a product and a seller, because a seller's own commands lock the seller before the product. A staff
// decision starts at the product or seller. An account deletion clears the words of its reviews without either.
//
// A return request (M4b, returns/requests.ts) takes the order aggregate, the customer_profile of the account the
// order is saved in, then the shops whose earnings it holds back or frees: order -> customer_profile -> sellers.
// Its own rows need no lock of their own, because whoever changes them holds the order.
//
// A payment and a shop that stops taking orders (DR-219). Closing, suspending, pausing and reopening a shop
// lock its seller row FOR UPDATE and nothing of an order after it. A payment for a marketplace shop's goods
// takes the same rows FOR SHARE (lockSellersShared) as its last lock: when it starts, after the lots and
// operations, and when it is confirmed, after the receipt, the cart and the guest session. A shop's own
// product and stock commands hold their seller FOR SHARE too (vendors/identity.ts) before their lots, which
// does not wait against a payment's shared lock.
//
// A command takes the locks it needs in that order and never goes back up. Each helper is one
// raw `SELECT ... FOR UPDATE` (or `FOR SHARE`), then reads the row it locked.

/** Call first in every new financial command: a stuck lock or query fails fast instead of queueing. */
export async function setCommandTimeouts(tx: Tx): Promise<void> {
  await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
  await tx.$executeRaw`SET LOCAL statement_timeout = '15s'`;
}

/**
 * A transaction of a person who waits for the answer. A row that somebody else holds keeps it waiting at most 5
 * seconds, and several of them at most as long as a transaction may last. It is then undone as a whole, so nothing
 * has changed: the person hears so (409) and tries again.
 */
export async function commandTransaction<T>(
  work: (tx: Tx) => Promise<T>, busy = "One of your orders is being updated. Please try again in a moment.",
): Promise<T> {
  try {
    return await transaction(async (tx) => {
      await setCommandTimeouts(tx);
      return work(tx);
    });
  } catch (error) {
    if (!isCommandTimeout(error)) throw error;
    throw new DomainError("CONFLICT", busy);
  }
}

/** checkout -> order -> every vendor_orders slice of the order (ASC id). Returns the locked order. */
export async function lockOrderAggregate(tx: Tx, orderId: string): Promise<Order> {
  const ref = await tx.order.findUnique({ where: { id: orderId }, select: { checkoutId: true } });
  if (!ref) throw notFound();
  await tx.$queryRaw`SELECT id FROM commerce.checkouts WHERE id = ${ref.checkoutId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM commerce.orders WHERE id = ${orderId}::uuid FOR UPDATE`;
  await lockVendorOrders(tx, orderId);
  return tx.order.findUniqueOrThrow({ where: { id: orderId } });
}

/**
 * Locks every rider trip of the order, then every pickup stop, each in ascending id order. Take it
 * after lockOrderAggregate and before any payment attempt. An order without trips locks nothing.
 */
export async function lockFulfillmentsAndStops(tx: Tx, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM commerce.fulfillments WHERE order_id = ${orderId}::uuid ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM commerce.fulfillment_stops WHERE order_id = ${orderId}::uuid ORDER BY id FOR UPDATE`;
}

/** Locks one payment receipt. Take it after the order, allocations and lots. */
export async function lockReceipt(tx: Tx, receiptId: string): Promise<PaymentReceipt> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce.payment_receipts WHERE id = ${receiptId}::uuid FOR UPDATE`;
  if (rows.length === 0) throw notFound();
  return tx.paymentReceipt.findUniqueOrThrow({ where: { id: receiptId } });
}

/** Locks one refund case. Take it after the receipt, before refund obligations and refunds. */
export async function lockRefundCase(tx: Tx, caseId: string): Promise<RefundCase> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce.refund_cases WHERE id = ${caseId}::uuid FOR UPDATE`;
  if (rows.length === 0) throw notFound();
  return tx.refundCase.findUniqueOrThrow({ where: { id: caseId } });
}

/**
 * Locks the given sellers in ascending id order, whatever order the caller lists them in, so
 * two commands that touch the same sellers queue the same way. Repeated ids are locked once.
 * Returns the locked rows in that order.
 */
export async function lockSellers(tx: Tx, sellerIds: string[]): Promise<Seller[]> {
  const ids = [...new Set(sellerIds)].sort();
  if (ids.length === 0) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce.sellers WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  if (rows.length !== ids.length) throw notFound();
  return tx.seller.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } });
}

/**
 * Holds the given sellers as they are until the transaction ends, without keeping other readers out: `FOR SHARE`,
 * in ascending id order, in the sellers' place in DR-011 (after everything of the order). A command that changes
 * a shop's standing (close, suspend, pause, reopen) locks the seller `FOR UPDATE` and so waits for this one, or
 * this one waits for it and then reads what it wrote. Two payments for the same shop do not wait for each other.
 * Returns the rows as read under the lock.
 */
export async function lockSellersShared(tx: Tx, sellerIds: string[]): Promise<Seller[]> {
  const ids = [...new Set(sellerIds)].sort();
  if (ids.length === 0) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce.sellers WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR SHARE`;
  if (rows.length !== ids.length) throw notFound();
  return tx.seller.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } });
}

/**
 * Locks one payout row (the last lock in DR-011). Written as raw SQL on purpose: the payout
 * table belongs to the schema migration, not to this module. Returns the locked id, or null
 * when no such payout exists.
 */
export async function lockPayout(tx: Tx, payoutId: string): Promise<string | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce.vendor_payouts WHERE id = ${payoutId}::uuid FOR UPDATE`;
  return rows[0]?.id ?? null;
}
