import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import * as claimRoute from "@/app/api/v1/orders/[orderId]/claim/route";
import * as reorderRoute from "@/app/api/v1/orders/[orderId]/reorder/route";
import { clearCart, getCartView } from "@/modules/cart/cart";
import { createBundle, endBundle, updateBundle } from "@/modules/catalog/bundles";
import { createProduct } from "@/modules/dev/fixtures";
import type { GuestSession } from "@/modules/session/guest-session";
import { ACCOUNT_COOKIE } from "@/modules/customers/identity";
import { now } from "@/modules/shared/clock";
import { db } from "@/server/db";
import { account, guestBrowser, placeOrder } from "./account-order-helpers";
import { setShopperAccountsForTests, type TestBrowser } from "./customer-helpers";
import { addToCart, drainJobs, key, pay, PHONES, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";
import { approvedVendor, setMarketplaceForTests, staffIdentity, vendorStockProduct } from "./vendor-helpers";

// Phase 2 M4a Task 2, DR-201: reorder adds what can be bought now, at today's price, and says what changed.

let shop: Shop;
beforeEach(async () => {
  await resetDatabase();
  setAdaptersForTests({ email: new FakeEmailAdapter() });
  shop = await seedShop();
  await setShopperAccountsForTests(true);
});
afterEach(() => setAdaptersForTests({}));

const reorder = async (browser: TestBrowser, guest: GuestSession, orderId: string, opts: { key?: string; expectedVersion?: number } = {}) =>
  browser.call(reorderRoute.POST, "POST", `/orders/${orderId}/reorder`, {
    params: { orderId }, key: opts.key, body: { expectedVersion: opts.expectedVersion ?? (await getCartView(guest)).version },
  });

async function product(slug: string, title: string, priceRwf: number, quantity: number) {
  const { product: row, variants } = await createProduct({
    sellerId: shop.seller.id, locationId: shop.location.id, dataOrigin: "SYNTHETIC_DEMO", brand: "Test Brand", description: "Test product",
    categorySlug: "skincare", slug, title, variants: [{ sku: slug.toUpperCase(), priceRwf, lots: [{ quantity }] }],
  });
  return { productId: row.id, variantId: variants[0]!.id };
}
const setStock = (variantId: string, quantityOnHand: number) =>
  db().$executeRaw`UPDATE commerce.inventory_lots SET quantity_on_hand = ${quantityOnHand} + reserved_qty + committed_qty WHERE variant_id = ${variantId}::uuid`;
const noSaving = { bundleSavingRwf: 0, orderedBundleSavingRwf: 0 };
const line = (variantId: string, quantity: number) => ({ variantId, quantity });

it("reorders at today's price and reports changed, fewer and missing items", async () => {
  const toner = await product("toner", "Toner", 7000, 20);
  const mist = await product("mist", "Mist", 4000, 20);
  const { browser, guest } = await guestBrowser();
  const order = await placeOrder(guest, [
    line(toner.variantId, 2), line(shop.cleanser.id, 1), line(shop.lipBrownie.id, 2), line(shop.last.id, 1), line(mist.variantId, 1),
  ]);
  await db().variant.update({ where: { id: shop.cleanser.id }, data: { priceRwf: 16000n, priceVersion: { increment: 1 } } });
  await db().product.update({ where: { id: mist.productId }, data: { publishState: "ARCHIVED" } });
  await addToCart(guest, toner.variantId, 1);
  const { version } = await getCartView(guest);

  const once = key();
  const { status, body } = await reorder(browser, guest, order.id, { key: once });
  expect(status, JSON.stringify(body)).toBe(200);
  expect(body.added).toEqual([
    { variantId: toner.variantId, title: "Toner", attributes: {}, quantity: 2, orderedQuantity: 2, unitPriceRwf: 7000, orderedUnitPriceRwf: 7000, ...noSaving },
  ]);
  expect(body.adjusted).toHaveLength(2);
  expect(body.adjusted).toEqual(expect.arrayContaining([
    { variantId: shop.cleanser.id, title: "Test Cleanser", attributes: {}, quantity: 1, orderedQuantity: 1, unitPriceRwf: 16000, orderedUnitPriceRwf: 15000, ...noSaving, reason: "PRICE_CHANGED" },
    { variantId: shop.lipBrownie.id, title: "Test Lip", attributes: { shade: "Brownie" }, quantity: 1, orderedQuantity: 2, unitPriceRwf: 12000, orderedUnitPriceRwf: 12000, ...noSaving, reason: "FEWER_LEFT" },
  ]));
  expect(body.skipped).toHaveLength(2);
  expect(body.skipped).toEqual(expect.arrayContaining([{ title: "Last Unit Serum", reason: "SOLD_OUT" }, { title: "Mist", reason: "NO_LONGER_SOLD" }]));

  // What was in the cart stays and is added to; every price is the one just shown, so the cart reports no change.
  const cart = await getCartView(guest);
  expect(body.cart).toEqual(JSON.parse(JSON.stringify(cart)));
  expect(cart.version).toBe(version + 1);
  expect(Object.fromEntries(cart.lines.map((l) => [l.title, [l.quantity, l.unitPriceRwf, l.issues.join()]]))).toEqual({
    Toner: [3, 7000, ""], "Test Cleanser": [1, 16000, ""], "Test Lip": [1, 12000, ""],
  });

  // The same request again changes nothing and gives the same answer; the same key for another request does not.
  const replayed = await reorder(browser, guest, order.id, { key: once, expectedVersion: version });
  expect([replayed.status, replayed.body]).toEqual([200, body]);
  expect((await reorder(browser, guest, order.id, { key: once })).body.code).toBe("IDEMPOTENCY_CONFLICT");
  expect((await getCartView(guest)).version).toBe(version + 1);
});

it("leaves the cart unchanged and reports it when every item is sold out", async () => {
  const toner = await product("toner", "Toner", 7000, 20);
  const { browser, guest } = await guestBrowser();
  const order = await placeOrder(guest, [line(shop.last.id, 1), line(shop.cleanser.id, 2)]);
  await setStock(shop.cleanser.id, 0);
  await addToCart(guest, toner.variantId, 1);
  const { checkout } = await readyCheckout(guest);
  const before = await getCartView(guest);
  const checkoutBefore = await db().checkout.findUniqueOrThrow({ where: { id: checkout.id } });
  const { status, body } = await reorder(browser, guest, order.id);
  expect(status).toBe(200);
  expect([body.added, body.adjusted]).toEqual([[], []]);
  expect(body.skipped).toHaveLength(2);
  expect(body.skipped).toEqual(expect.arrayContaining([{ title: "Last Unit Serum", reason: "SOLD_OUT" }, { title: "Test Cleanser", reason: "SOLD_OUT" }]));
  expect(body.cart).toEqual(JSON.parse(JSON.stringify(before)));
  expect(await db().checkout.findUniqueOrThrow({ where: { id: checkout.id } })).toEqual(checkoutBefore);
});

it("adds up to what is left and up to 99 of a line, and never lowers what is in the cart", async () => {
  const pads = await product("pads", "Cotton pads", 500, 400);
  const toner = await product("toner", "Toner", 7000, 6);
  const { browser, guest } = await guestBrowser();
  const order = await placeOrder(guest, [line(pads.variantId, 8), line(toner.variantId, 2)]);
  await addToCart(guest, pads.variantId, 95);
  await addToCart(guest, toner.variantId, 4); // all that is left
  await db().variant.update({ where: { id: toner.variantId }, data: { priceRwf: 7500n } });
  const { body } = await reorder(browser, guest, order.id);
  expect(body.added).toEqual([]);
  expect(Object.fromEntries(body.adjusted.map((l: { title: string; quantity: number; reason: string }) => [l.title, [l.quantity, l.reason]]))).toEqual({
    "Cotton pads": [4, "FEWER_LEFT"], Toner: [0, "FEWER_LEFT"],
  });
  const cart = await getCartView(guest);
  expect(Object.fromEntries(cart.lines.map((l) => [l.title, [l.quantity, l.issues]]))).toEqual({
    // A line nothing was added to is not touched, so its price change is still shown.
    "Cotton pads": [99, []], Toner: [4, ["PRICE_CHANGED"]],
  });
});

it("never adds an item of a hidden or paused shop, and does not name the shop", async () => {
  await setMarketplaceForTests(true);
  const vendors = [];
  for (const name of ["Hidden Boutique", "Paused Boutique"]) {
    const vendor = await approvedVendor();
    await db().seller.update({ where: { id: vendor.sellerId }, data: { name, visibleToShoppers: true } });
    await db().dispatchLocation.update({ where: { id: vendor.locationId }, data: { lat: -1.945, lng: 30.065 } });
    vendors.push({ ...vendor, ...(await vendorStockProduct(vendor, 5)) });
  }
  const { browser, guest } = await guestBrowser();
  const order = await placeOrder(guest, [line(shop.cleanser.id, 1), ...vendors.map((v) => line(v.variantId, 1))]);
  await db().seller.update({ where: { id: vendors[0]!.sellerId }, data: { visibleToShoppers: false } });
  await db().seller.update({ where: { id: vendors[1]!.sellerId }, data: { isPaused: true } });
  const { status, body } = await reorder(browser, guest, order.id);
  expect(status).toBe(200);
  expect(body.added.map((l: { variantId: string }) => l.variantId)).toEqual([shop.cleanser.id]);
  expect(body.skipped).toEqual([{ title: "Test balm", reason: "NO_LONGER_SOLD" }, { title: "Test balm", reason: "NO_LONGER_SOLD" }]);
  const text = JSON.stringify(body);
  for (const vendor of vendors) {
    const { name, slug } = await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
    for (const secret of [name, slug!, vendor.sellerId, vendor.variantId]) expect(text).not.toContain(secret);
  }
});

it("leaves out an item that can no longer be delivered, so checkout stays open", async () => {
  const { browser, guest } = await guestBrowser();
  const order = await placeOrder(guest, [line(shop.cleanser.id, 1), line(shop.lipBrownie.id, 1)]);
  await db().variant.update({ where: { id: shop.lipBrownie.id }, data: { parcelClass: "SPECIAL_HANDLING" } });
  const { body } = await reorder(browser, guest, order.id);
  expect(body.skipped).toEqual([{ title: "Test Lip", reason: "NO_LONGER_SOLD" }]);
  expect(body.cart).toMatchObject({ canCheckout: true, lines: [{ variantId: shop.cleanser.id }] });
});

it("reorders only an order this browser or account may open, into this browser's own cart", async () => {
  const { browser, guest } = await guestBrowser();
  const order = await placeOrder(guest, [line(shop.cleanser.id, 1)]);
  const stranger = await guestBrowser();
  const refused = await reorder(stranger.browser, stranger.guest, order.id);
  const unknown = await reorder(stranger.browser, stranger.guest, randomUUID());
  expect([refused.status, unknown.status]).toEqual([404, 404]);
  expect(refused.body.message).toBe(unknown.body.message);

  await account(browser);
  expect((await browser.call(claimRoute.POST, "POST", `/orders/${order.id}/claim`, { params: { orderId: order.id } })).status).toBe(200);
  const phone = await guestBrowser();
  phone.browser.cookies.set(ACCOUNT_COOKIE, browser.cookies.get(ACCOUNT_COOKIE)!);
  expect((await reorder(phone.browser, phone.guest, order.id)).status).toBe(200);
  expect((await getCartView(phone.guest)).lines).toMatchObject([{ variantId: shop.cleanser.id, quantity: 1 }]);
  expect((await getCartView(guest)).lines).toEqual([]);
});

it("does not reorder an order that is not paid, whose items are still in the cart", async () => {
  const { browser, guest } = await guestBrowser();
  await addToCart(guest, shop.cleanser.id, 2);
  const { attemptId } = await pay(guest, await readyCheckout(guest), { phone: PHONES.fail });
  await drainJobs();
  await settleAndDrain();
  const { orderId } = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  const before = await getCartView(guest);
  expect(before.lines).toMatchObject([{ variantId: shop.cleanser.id, quantity: 2 }]);
  const refused = await reorder(browser, guest, orderId);
  expect([refused.status, refused.body.code]).toEqual([409, "ACTION_NOT_ALLOWED"]);
  expect(await getCartView(guest)).toEqual(before);
});

it("reads the bundle saving from the finished cart, for as many units as were ordered", async () => {
  const { browser, guest } = await guestBrowser();
  const staff = await staffIdentity("OPERATIONS");
  const products = await db().product.findMany({ where: { slug: { in: ["test-cleanser", "test-lip"] } }, select: { id: true } });
  const bundle = await createBundle(staff, {
    name: "Test Set", percentOff: 10, productIds: products.map((p) => p.id), startsAt: new Date(now().getTime() - 60_000).toISOString(), endsAt: null,
  }, key(), null);
  const order = await placeOrder(guest, [line(shop.cleanser.id, 2), line(shop.lipBrownie.id, 2)]);
  const rows = (list: { title: string; quantity: number; bundleSavingRwf: number; orderedBundleSavingRwf: number }[]) =>
    Object.fromEntries(list.map((row) => [row.title, [row.quantity, row.bundleSavingRwf, row.orderedBundleSavingRwf]]));

  await setStock(shop.cleanser.id, 20);
  await setStock(shop.lipBrownie.id, 20);

  // One cleanser waits in the cart already: both sets are complete all the same.
  await addToCart(guest, shop.cleanser.id, 1);
  const full = (await reorder(browser, guest, order.id)).body;
  expect(full.cart.lines.map((l: { quantity: number }) => l.quantity).sort()).toEqual([2, 3]);
  expect([rows(full.added), full.adjusted]).toEqual([{ "Test Cleanser": [2, 3000, 3000], "Test Lip": [2, 2400, 2400] }, []]);

  // More sets in the cart than were ordered must not hide that each one saves less now.
  await updateBundle(staff, bundle.id, { expectedVersion: bundle.version, name: "Test Set", percentOff: 5, startsAt: bundle.startsAt, endsAt: null, reason: "Smaller saving" }, key(), null);
  const more = (await reorder(browser, guest, order.id)).body;
  expect([more.added, rows(more.adjusted)]).toEqual([[], { "Test Cleanser": [2, 1400, 3000], "Test Lip": [2, 1200, 2400] }]);

  // The other half of the set is sold out, so no set is complete.
  await clearCart(guest, { expectedVersion: more.cart.version }, key());
  await setStock(shop.lipBrownie.id, 0);
  const half = (await reorder(browser, guest, order.id)).body;
  expect([half.added, rows(half.adjusted), half.skipped]).toEqual([[], { "Test Cleanser": [2, 0, 3000] }, [{ title: "Test Lip", reason: "SOLD_OUT" }]]);
});

it("reports a bundle saving that is still given as added, and one that ended or shrank as a changed price", async () => {
  const { browser, guest } = await guestBrowser();
  const staff = await staffIdentity("OPERATIONS");
  const products = await db().product.findMany({ where: { slug: { in: ["test-cleanser", "test-lip"] } }, select: { id: true } });
  const bundle = await createBundle(staff, {
    name: "Test Set", percentOff: 10, productIds: products.map((p) => p.id), startsAt: new Date(now().getTime() - 60_000).toISOString(), endsAt: null,
  }, key(), null);
  const order = await placeOrder(guest, [line(shop.cleanser.id, 1), line(shop.lipBrownie.id, 1)]);
  const savings = (rows: { title: string; bundleSavingRwf: number; orderedBundleSavingRwf: number }[]) =>
    Object.fromEntries(rows.map((row) => [row.title, [row.bundleSavingRwf, row.orderedBundleSavingRwf]]));
  const same = (await reorder(browser, guest, order.id)).body;
  expect([savings(same.added), same.adjusted]).toEqual([{ "Test Cleanser": [1500, 1500], "Test Lip": [1200, 1200] }, []]);

  // Bundle prices are rounded up to 100 RWF.
  const lower = await updateBundle(staff, bundle.id, { expectedVersion: bundle.version, name: "Test Set", percentOff: 5, startsAt: bundle.startsAt, endsAt: null, reason: "Smaller saving" }, key(), null);
  await clearCart(guest, { expectedVersion: same.cart.version }, key());
  const less = (await reorder(browser, guest, order.id)).body;
  expect([less.added, savings(less.adjusted)]).toEqual([[], { "Test Cleanser": [700, 1500], "Test Lip": [600, 1200] }]);

  await endBundle(staff, bundle.id, { expectedVersion: lower.version, reason: "Supplier change" }, key(), null);
  await clearCart(guest, { expectedVersion: less.cart.version }, key());
  const ended = (await reorder(browser, guest, order.id)).body;
  expect([ended.added, savings(ended.adjusted)]).toEqual([[], { "Test Cleanser": [0, 1500], "Test Lip": [0, 1200] }]);
  expect(ended.adjusted.map((l: { reason: string }) => l.reason)).toEqual(["PRICE_CHANGED", "PRICE_CHANGED"]);
});

it("refuses a cart that changed or whose payment is being checked", async () => {
  const { browser, guest } = await guestBrowser();
  const order = await placeOrder(guest, [line(shop.cleanser.id, 1)]);
  const { version } = await getCartView(guest);
  await addToCart(guest, shop.lipBrownie.id, 1);
  expect((await reorder(browser, guest, order.id, { expectedVersion: version })).body.code).toBe("VERSION_CONFLICT");
  await pay(guest, await readyCheckout(guest));
  expect((await reorder(browser, guest, order.id)).body.code).toBe("PAYMENT_UNRESOLVED");
  expect((await getCartView(guest)).lines).toHaveLength(1);
});
