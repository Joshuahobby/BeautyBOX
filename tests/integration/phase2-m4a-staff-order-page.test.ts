import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import StaffOrderPage from "@/app/staff/(workspace)/orders/[orderId]/page";
import { signOut } from "@/modules/customers/identity";
import type { StaffIdentity } from "@/modules/staff/identity";
import { db, transaction } from "@/server/db";
import { account, guestBrowser } from "./account-order-helpers";
import { setShopperAccountsForTests } from "./customer-helpers";
import { addToCart, drainJobs, pay, PHONES, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";
import { staffIdentity } from "./vendor-helpers";

// Phase 2 M4a: what staff read on an unpaid order after its customer signed out where it was placed.

const SENTENCE = "The customer signed out on the device where this order was placed, so payment can no longer be requested here. Create a new checkout instead.";

const who = vi.hoisted(() => ({ staff: null as unknown }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("@/server/staff-page", () => ({ staffPageAccess: async () => ({ kind: "OK", staff: who.staff }) }));

let shop: Shop;
beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  await setShopperAccountsForTests(true);
});

it("tells staff why payment can no longer be requested, only once the customer signed out", async () => {
  const page = async (staff: StaffIdentity, orderId: string) => {
    who.staff = staff;
    return renderToStaticMarkup(await StaffOrderPage({ params: Promise.resolve({ orderId }) }));
  };
  const { browser, guest } = await guestBrowser();
  const { customer } = await account(browser);
  await addToCart(guest, shop.cleanser.id, 1);
  const { attemptId } = await pay(guest, await readyCheckout(guest), { phone: PHONES.fail });
  await drainJobs();
  await settleAndDrain();
  const { orderId } = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  await transaction((tx) => tx.orderClaim.create({ data: { orderId, customerId: customer.customerId, proof: "CHECKOUT" } }));
  const admin = await staffIdentity("ADMIN");

  const before = await page(admin, orderId);
  expect(before).toContain("Get a new quote");
  expect(before).not.toContain(SENTENCE);

  await signOut(customer, { guestSession: guest, orderSessionTokens: [] }, null);
  const after = await page(admin, orderId);
  expect(after.split(SENTENCE)).toHaveLength(2);
  expect(after).not.toContain("Get a new quote");
  // Somebody who may not request payments anyway is not told.
  expect(await page(await staffIdentity("SUPPORT"), orderId)).not.toContain(SENTENCE);

  // A cancelled order needs no payment, so nothing is said there either.
  await db().order.update({ where: { id: orderId }, data: { state: "CANCELLED", cancelledAt: new Date() } });
  expect(await page(admin, orderId)).not.toContain(SENTENCE);
});
