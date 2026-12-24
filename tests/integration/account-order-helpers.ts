import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { POST as exchangeRoute } from "@/app/api/v1/order-access/exchange/route";
import { ACCOUNT_COOKIE, openCustomerSession, resolveCustomer, type CustomerContext } from "@/modules/customers/identity";
import { newOrderReference } from "@/modules/orders/reference";
import { issuePrivateLink } from "@/modules/orders/private-links";
import { GUEST_COOKIE, type GuestSession } from "@/modules/session/guest-session";
import { db, transaction } from "@/server/db";
import { shopperAddress, TestBrowser } from "./customer-helpers";
import { addToCart, drainJobs, newCustomer, ownerQuery, pay, readyCheckout, settleAndDrain } from "./harness";

// Shared by the order claim and reorder tests (Phase 2 M4a, Task 2).

export const RECIPIENT_PHONE = "+250788555111"; // readyCheckout's recipient

/** A signed-in shopper without the e-mailed code, which has limits and tests of its own. */
export async function account(browser = new TestBrowser(), email = shopperAddress()): Promise<{ browser: TestBrowser; customer: CustomerContext; email: string }> {
  const { id } = await db().customerProfile.create({ data: { email } });
  const { token } = await transaction((tx) => openCustomerSession(tx, id, "EMAIL_CODE"));
  browser.cookies.set(ACCOUNT_COOKIE, token);
  return { browser, customer: (await resolveCustomer(token))!, email };
}

/** A browser with a guest session and its cart. */
export async function guestBrowser(browser = new TestBrowser()) {
  const guest = await newCustomer();
  browser.cookies.set(GUEST_COOKIE, guest.token);
  return { browser, guest };
}

/** Places and pays an order in this guest session. The order gets an e-mail address of its own. */
export async function placeOrder(guest: GuestSession, lines: { variantId: string; quantity: number }[], opts: { email?: string | null } = {}) {
  for (const line of lines) await addToCart(guest, line.variantId, line.quantity);
  const { attemptId } = await pay(guest, await readyCheckout(guest));
  await drainJobs();
  await settleAndDrain();
  const { orderId } = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  const order = await db().order.update({
    where: { id: orderId }, data: { recipientEmail: opts.email === undefined ? shopperAddress("order") : opts.email },
  });
  expect(order.state).toBe("PAID");
  return order;
}

/** Opens a new private link of the order in a browser, as from the link e-mail. */
export async function openLink(browser: TestBrowser, orderId: string) {
  const { token } = await transaction((tx) => issuePrivateLink(tx, orderId, { reason: "Test link" }));
  const opened = await browser.call(exchangeRoute, "POST", "/order-access/exchange", { body: { token } });
  expect(opened.status, JSON.stringify(opened.body)).toBe(200);
}

/** Copies of an order with their lines, each with a checkout and a reference of its own. */
export async function copyOrder(orderId: string, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const [id, checkoutId] = [randomUUID(), randomUUID()];
    const copy = (table: string, patch: string, where: string) =>
      `INSERT INTO commerce.${table} SELECT (jsonb_populate_record(NULL::commerce.${table}, to_jsonb(t) || ${patch})).* FROM commerce.${table} t WHERE ${where}`;
    // One statement, because the database checks at its end that every order line has its Vendor Order slice.
    await ownerQuery(`
      WITH c AS (${copy("checkouts", "jsonb_build_object('id', $3::uuid)", "t.id = (SELECT checkout_id FROM commerce.orders WHERE id = $1::uuid)")}),
           o AS (${copy("orders", "jsonb_build_object('id', $2::uuid, 'checkout_id', $3::uuid, 'reference', $4::text)", "t.id = $1::uuid")}),
           v AS (${copy("vendor_orders", "jsonb_build_object('id', gen_random_uuid(), 'order_id', $2::uuid, 'reference', $4::text || substr(t.reference, 13))", "t.order_id = $1::uuid")})
      ${copy("order_lines", "jsonb_build_object('id', gen_random_uuid(), 'order_id', $2::uuid)", "t.order_id = $1::uuid")}`,
      [orderId, id, checkoutId, newOrderReference()]);
    ids.push(id);
  }
  return ids;
}
