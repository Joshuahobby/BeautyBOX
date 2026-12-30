import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as shopsRoute from "@/app/api/v1/shops/route";
import * as shopRoute from "@/app/api/v1/shops/[slug]/route";
import * as productsRoute from "@/app/api/v1/catalog/products/route";
import * as saveShopRoute from "@/app/api/v1/cart/save-shop/route";
import * as vendorMoneyRoute from "@/app/api/v1/vendor/money/route";
import { HOURS_PRESETS } from "@/lib/weekly-hours";
import { getCartView, saveShopForLater } from "@/modules/cart/cart";
import { getProductBySlug, listProducts } from "@/modules/catalog/catalog";
import { createOrReuseCheckout, getCheckoutView, updateCheckout } from "@/modules/checkout/checkout";
import { requestQuote, setExtraStopFeeAbsorbedForTests } from "@/modules/delivery/quote";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { ensureStopsForOrder } from "@/modules/fulfillment/stops";
import { postDeliveryEarnings } from "@/modules/ledger/earnings";
import { getCustomerOrderView } from "@/modules/orders/customer-views";
import { getStaffOrder } from "@/modules/orders/staff-views";
import { vendorOrderReference } from "@/modules/orders/vendor-orders";
import { postLedgerEntry } from "@/modules/ledger/ledger";
import { listPayoutEligibleSellers } from "@/modules/payouts/read";
import { reservePayout } from "@/modules/payouts/payouts";
import { GUEST_COOKIE, type GuestSession } from "@/modules/session/guest-session";
import { now } from "@/modules/shared/clock";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import { getPublicShop, isPublicShopSlug, listPublicShops } from "@/modules/shops/shops";
import { getStaffVendorDetail } from "@/modules/staff/vendors";
import { getVendorMoney } from "@/modules/vendors/money";
import { encryptField } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import {
  DEST_5KM, addToCart, advanceSeconds, expectDomainError, key, newCustomer, ownerQuery, pay, resetDatabase, seedShop, type Shop,
} from "./harness";
import { approvedVendor, call, captureSql, explainPlan, planReadsIndex, seedThirdPartyOrder, staffIdentity, vendorStockProduct } from "./vendor-helpers";

// Phase 2 M3b-2, Task 1 (Wave A): the read models the marketplace screens are built on, "save a
// shop for later" and the seller's money. Everything here is additive: no schema change, and the
// marketplace switch and every shop's visibleToShoppers switch stay off unless a test turns them
// on in the test database. What each read must never return is checked on the serialized answer.
// Synthetic data only, the fake routing and payment providers, and the real PostgreSQL test database.

let shop: Shop;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
});
afterEach(() => setExtraStopFeeAbsorbedForTests(true));

type Point = { lat: number; lng: number };
const NEAR_BEAUTYBOX: Point = { lat: -1.945, lng: 30.065 };
const EVERY_DAY = HOURS_PRESETS.EVERY_DAY.hours; // 08:00 to 20:00
const OFFICIAL_SLUG = "beautybox-official";

/** A new settings version copied from the latest, with these columns changed (snake_case names). */
async function settings(patch: Record<string, unknown>) {
  await ownerQuery(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'Test settings') || $1::jsonb)).*
       FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
    [JSON.stringify(patch)],
  );
}
const openMarketplace = (patch: Record<string, unknown> = {}) => settings({ marketplace_enabled: true, ...patch });

/** A pilot shop shoppers can see once the marketplace is open, with one product in stock. `hours: null` stores none. */
async function pilotShop(name: string, opts: { point?: Point; hours?: unknown; stock?: number; visible?: boolean } = {}) {
  const vendor = await approvedVendor();
  const seller = await db().seller.update({
    where: { id: vendor.sellerId },
    data: { name, visibleToShoppers: opts.visible ?? true, neighborhood: "Kimironko", bio: `${name} sells synthetic test goods.` },
  });
  const point = opts.point ?? NEAR_BEAUTYBOX;
  await db().dispatchLocation.update({
    where: { id: vendor.locationId },
    data: { lat: point.lat, lng: point.lng, ...(opts.hours === null ? {} : { hours: (opts.hours ?? EVERY_DAY) as object }) },
  });
  const product = await vendorStockProduct(vendor, opts.stock ?? 5);
  return { ...vendor, ...product, name, slug: seller.slug! };
}

const giveOfficialShopASlug = () => db().seller.update({ where: { id: shop.seller.id }, data: { slug: OFFICIAL_SLUG, name: "BeautyBOX Official" } });

async function bag(items: { variantId: string; quantity?: number }[]) {
  const session = await newCustomer();
  for (const item of items) await addToCart(session, item.variantId, item.quantity ?? 1);
  return session;
}

/** The checkout up to a delivery quote. */
async function ready(session: GuestSession, destination: Point = DEST_5KM) {
  const cart = await getCartView(session);
  let checkout = await createOrReuseCheckout(session, { cartId: cart.id, expectedCartVersion: cart.version }, key());
  checkout = await updateCheckout(
    session,
    checkout.id,
    {
      expectedRevision: checkout.revision,
      recipient: { name: "Test Recipient", phone: "+250788555111", email: "buyer@example.com", landmark: "Blue gate" },
      destination,
      destinationConfirmed: "CUSTOMER_CONFIRMED",
    },
    key(),
  );
  const quote = await requestQuote(session, checkout.id, { expectedRevision: checkout.revision }, key());
  return { checkout, quote, total: cart.subtotalRwf + quote.amountRwf };
}

/** Moves the test clock forward to the next time it is `hhmm` in Kigali (UTC+2, no daylight saving). */
function moveClockToKigali(hhmm: string) {
  const [hours, minutes] = hhmm.split(":").map(Number) as [number, number];
  const current = now();
  const target = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate(), hours - 2, minutes, 0, 0));
  if (target <= current) target.setUTCDate(target.getUTCDate() + 1);
  advanceSeconds(Math.ceil((target.getTime() - current.getTime()) / 1000));
}

const guestCookie = (session: { token: string }) => ({ cookie: `${GUEST_COOKIE}=${session.token}` });
const SHOP_KEYS = ["bannerUrl", "bio", "hours", "isFirstParty", "logoUrl", "name", "neighborhood", "nextOpenLabel", "openNow", "productCount", "ratingAverage", "ratingCount", "slug"];

/** Nothing a shopper may see carries one of these. */
function expectNoSecrets(value: unknown, extra: string[] = []) {
  const text = JSON.stringify(value);
  for (const word of ["pickupCode", "pickup_code", "payoutDestinationEncrypted", "destinationSnapshotEncrypted", "sellerId", "kycState", ...extra]) {
    expect(text, word).not.toContain(word);
  }
}

describe("public shops", () => {
  it("lists nothing third-party while the marketplace is off, and BeautyBOX's own shop only once it has a slug", async () => {
    const pilot = await pilotShop("Glow Corner");
    // The seeded BeautyBOX seller has no slug: there is no shop page to link to yet.
    expect(await listPublicShops()).toEqual([]);

    await giveOfficialShopASlug();
    const shops = await listPublicShops();
    expect(shops).toHaveLength(1);
    expect(Object.keys(shops[0]!).sort()).toEqual(SHOP_KEYS);
    // Four published products with an active option; the draft is not counted.
    expect(shops[0]).toMatchObject({ slug: OFFICIAL_SLUG, name: "BeautyBOX Official", isFirstParty: true, productCount: 4, openNow: true, nextOpenLabel: null, hours: null });

    // A visible, approved pilot shop is still not a shop page while the marketplace is off: not open, not paused, just absent.
    await expectDomainError(getPublicShop(pilot.slug), "NOT_FOUND");
    await db().seller.update({ where: { id: pilot.sellerId }, data: { isPaused: true } });
    await expectDomainError(getPublicShop(pilot.slug), "NOT_FOUND");
    expect((await call(shopRoute.GET, "GET", `/shops/${pilot.slug}`, { params: { slug: pilot.slug } })).status).toBe(404);
    expect((await call(shopsRoute.GET, "GET", "/shops")).body.items.map((item: { slug: string }) => item.slug)).toEqual([OFFICIAL_SLUG]);
  });

  it("lists BeautyBOX first, then the visible shops by name, and never a hidden, paused, suspended, inactive or slugless one", async () => {
    await openMarketplace({ reviews_enabled: true }); // shows shop ratings
    await giveOfficialShopASlug();
    const zuri = await pilotShop("Zuri Beauty");
    const amani = await pilotShop("Amani Skin", { hours: null });
    const hidden = await pilotShop("Hidden Shop", { visible: false });
    const paused = await pilotShop("Paused Shop");
    const suspended = await pilotShop("Suspended Shop");
    const inactive = await pilotShop("Inactive Shop");
    const slugless = await pilotShop("Slugless Shop");
    await db().seller.update({ where: { id: paused.sellerId }, data: { isPaused: true } });
    await db().seller.update({ where: { id: suspended.sellerId }, data: { status: "SUSPENDED" } });
    await db().seller.update({ where: { id: inactive.sellerId }, data: { isActive: false } });
    await db().seller.update({ where: { id: slugless.sellerId }, data: { slug: null } });
    // Private fields that must never reach a shopper.
    const logoKey = `branding/${randomUUID()}.webp`;
    await db().seller.update({
      where: { id: zuri.sellerId },
      data: {
        logoStorageKey: logoKey, bannerStorageKey: `branding/${randomUUID()}.webp`, shopRatingSum: 9, shopRatingCount: 2, contactEmail: "owner-private@example.test",
        businessTinEncrypted: encryptField("123456789"), contactPhoneEncrypted: encryptField("+250788000111"), contactPhoneMasked: "+2507******11",
        payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField("0788 123 457"), payoutDestinationMasked: "0788 ••• 457", payoutAccountHolderName: "Private Owner",
      },
    });

    const shops = await listPublicShops();
    expect(shops.map((s) => s.name)).toEqual(["BeautyBOX Official", "Amani Skin", "Zuri Beauty"]);
    for (const item of shops) expect(Object.keys(item).sort()).toEqual(SHOP_KEYS);
    const [, amaniView, zuriView] = shops;
    expect(zuriView).toMatchObject({
      slug: zuri.slug, isFirstParty: false, neighborhood: "Kimironko", bio: "Zuri Beauty sells synthetic test goods.",
      ratingCount: 2, ratingAverage: 4.5, productCount: 1, hours: EVERY_DAY,
      // Shop branding has no reviewed public copy yet, so no link is given.
      logoUrl: null, bannerUrl: null,
    });
    // No stored hours: shown as open, with nothing to announce.
    expect(amaniView).toMatchObject({ slug: amani.slug, ratingCount: 0, ratingAverage: null, hours: null, openNow: true, nextOpenLabel: null });
    expectNoSecrets(shops, [zuri.sellerId, logoKey, "branding/", "123456789", "0788", "owner-private", "+2507", "Private Owner", "MTN_MOMO", "@example.test", hidden.slug, paused.slug, suspended.slug, inactive.slug]);

    // The same list over HTTP, cached like the catalogue.
    const listed = await call(shopsRoute.GET, "GET", "/shops");
    const catalogue = await call(productsRoute.GET, "GET", "/catalog/products");
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual(JSON.parse(JSON.stringify({ items: shops })));
    expect(listed.headers.get("cache-control")).toBe(catalogue.headers.get("cache-control"));
    expect(listed.headers.get("cache-control")).toMatch(/public/);
  });

  it("says when a closed shop opens next, in Kigali time", async () => {
    await openMarketplace();
    const pilot = await pilotShop("Evening Shop");
    moveClockToKigali("21:00");
    expect((await listPublicShops())[0]).toMatchObject({ slug: pilot.slug, openNow: false, nextOpenLabel: "Opens tomorrow at 08:00" });
    moveClockToKigali("07:00");
    expect((await listPublicShops())[0]).toMatchObject({ openNow: false, nextOpenLabel: "Opens today at 08:00" });
    moveClockToKigali("09:00");
    expect((await listPublicShops())[0]).toMatchObject({ openNow: true, nextOpenLabel: null });
  });

  it("opens a visible shop with its own products, tells a paused one apart, and answers 404 for everything else", async () => {
    await openMarketplace();
    await giveOfficialShopASlug();
    const zuri = await pilotShop("Zuri Beauty");
    const other = await pilotShop("Other Shop");
    const hidden = await pilotShop("Hidden Shop", { visible: false });
    const suspended = await pilotShop("Suspended Shop");
    await db().seller.update({ where: { id: suspended.sellerId }, data: { status: "SUSPENDED" } });

    const open = await getPublicShop(zuri.slug);
    if (open.kind !== "OPEN") throw new Error("expected an open shop");
    expect(Object.keys(open.shop).sort()).toEqual(SHOP_KEYS);
    expect(open.shop).toMatchObject({ slug: zuri.slug, name: "Zuri Beauty", isFirstParty: false, productCount: 1 });
    expect(open.products.map((p) => p.id)).toEqual([zuri.productId]);
    expect(open.products[0]!.seller).toEqual({ name: "Zuri Beauty", slug: zuri.slug, isFirstParty: false });
    expectNoSecrets(open, [zuri.sellerId, other.slug]);

    const official = await getPublicShop(OFFICIAL_SLUG);
    expect(official.kind === "OPEN" && official.products.length).toBe(4);

    let overHttp!: Awaited<ReturnType<typeof call>>;
    const sqlRun = await captureSql(async () => {
      overHttp = await call(shopRoute.GET, "GET", `/shops/${zuri.slug}`, { params: { slug: zuri.slug } });
    });
    expect(sqlRun.error).toBeUndefined();
    expect(overHttp.status).toBe(200);
    expect(overHttp.body).toEqual(JSON.parse(JSON.stringify({ status: "OPEN", shop: open.shop })));
    expect(overHttp.headers.get("cache-control")).toMatch(/public/);
    // The shop summary route does not paginate or hydrate products, variants, lots, or offers.
    const queried = sqlRun.queries.map((q) => q.query).join("\n");
    expect(queried).not.toMatch(/inventory_lots|"variants"|"offers"/);

    // Paused by its owner: the name and the address of the page, nothing else.
    await db().seller.update({ where: { id: zuri.sellerId }, data: { isPaused: true } });
    expect(await getPublicShop(zuri.slug)).toEqual({ kind: "PAUSED", shopName: "Zuri Beauty", slug: zuri.slug });
    const pausedHttp = await call(shopRoute.GET, "GET", `/shops/${zuri.slug}`, { params: { slug: zuri.slug } });
    expect(pausedHttp.status).toBe(200);
    expect(pausedHttp.body).toEqual({ status: "PAUSED", shopName: "Zuri Beauty", slug: zuri.slug });

    // Hidden, suspended, paused while hidden, paused BeautyBOX, unknown: all the same 404.
    await db().seller.update({ where: { id: hidden.sellerId }, data: { isPaused: true } });
    await db().seller.update({ where: { id: shop.seller.id }, data: { isPaused: true } });
    for (const slug of [hidden.slug, suspended.slug, OFFICIAL_SLUG, "no-such-shop", "NOT A SLUG"]) {
      await expectDomainError(getPublicShop(slug), "NOT_FOUND");
      expect((await call(shopRoute.GET, "GET", `/shops/${encodeURIComponent(slug)}`, { params: { slug } })).status, slug).toBe(404);
    }
    // A suspended shop that is also paused is not announced as paused.
    await db().seller.update({ where: { id: suspended.sellerId }, data: { isPaused: true } });
    await expectDomainError(getPublicShop(suspended.slug), "NOT_FOUND");
  });

  it("isPublicShopSlug rejects every slug while the marketplace is off and skips product/hours queries when open", async () => {
    await giveOfficialShopASlug();
    const active = await pilotShop("Active Shop");
    const paused = await pilotShop("Paused Shop");
    const hidden = await pilotShop("Hidden Shop", { visible: false });
    const suspended = await pilotShop("Suspended Shop");
    const inactive = await pilotShop("Inactive Shop");
    await db().seller.update({ where: { id: paused.sellerId }, data: { isPaused: true } });
    await db().seller.update({ where: { id: suspended.sellerId }, data: { status: "SUSPENDED" } });
    await db().seller.update({ where: { id: inactive.sellerId }, data: { isActive: false } });

    // Marketplace off: false even for BeautyBOX's own slug, with zero seller/product/hours queries.
    const offRun = await captureSql(async () => {
      for (const slug of [OFFICIAL_SLUG, active.slug, paused.slug, "no-such-shop"]) {
        expect(await isPublicShopSlug(slug), `off: ${slug}`).toBe(false);
      }
    });
    expect(offRun.error).toBeUndefined();
    const offSql = offRun.queries.map((q) => q.query).join("\n");
    expect(offSql).not.toMatch(/"sellers"|"products"|"variants"|"dispatch_locations"/);

    // Marketplace open: matches page eligibility without loading product counts or opening hours.
    await openMarketplace();
    const openRun = await captureSql(async () => {
      expect(await isPublicShopSlug(OFFICIAL_SLUG)).toBe(true);
      expect(await isPublicShopSlug(active.slug)).toBe(true);
      expect(await isPublicShopSlug(paused.slug)).toBe(true);
      for (const slug of [hidden.slug, suspended.slug, inactive.slug, "no-such-shop", "", "x".repeat(121)]) {
        expect(await isPublicShopSlug(slug), `open: ${slug}`).toBe(false);
      }
    });
    expect(openRun.error).toBeUndefined();
    const openSql = openRun.queries.map((q) => q.query).join("\n");
    expect(openSql).not.toMatch(/"products"|"variants"|"dispatch_locations"/);
  });
});

describe("Product.seller and the shop filter", () => {
  it("names the seller on every product and filters by a sellable shop only", async () => {
    await giveOfficialShopASlug();
    const zuri = await pilotShop("Zuri Beauty");
    const hidden = await pilotShop("Hidden Shop", { visible: false });

    // Marketplace off: BeautyBOX's four products, each naming BeautyBOX; a pilot shop's slug finds nothing.
    const off = await listProducts({});
    expect(off.total).toBe(4);
    for (const product of off.items) expect(product.seller).toEqual({ name: "BeautyBOX Official", slug: OFFICIAL_SLUG, isFirstParty: true });
    expect(await listProducts({ shop: zuri.slug })).toMatchObject({ items: [], total: 0 });
    expect((await listProducts({ shop: OFFICIAL_SLUG })).total).toBe(4);

    await openMarketplace();
    expect((await listProducts({})).total).toBe(5);
    const filtered = await listProducts({ shop: zuri.slug });
    expect(filtered.total).toBe(1);
    expect(filtered.items[0]).toMatchObject({ id: zuri.productId, seller: { name: "Zuri Beauty", slug: zuri.slug, isFirstParty: false } });
    expect(Object.keys(filtered.items[0]!.seller!).sort()).toEqual(["isFirstParty", "name", "slug"]);
    expect((await getProductBySlug(filtered.items[0]!.slug))!.seller).toEqual({ name: "Zuri Beauty", slug: zuri.slug, isFirstParty: false });
    // A hidden shop and an unknown slug find nothing: never an error that tells them apart.
    expect(await listProducts({ shop: hidden.slug })).toMatchObject({ items: [], total: 0 });
    expect(await listProducts({ shop: "no-such-shop" })).toMatchObject({ items: [], total: 0 });

    const overHttp = await call(productsRoute.GET, "GET", `/catalog/products?shop=${zuri.slug}`);
    expect(overHttp.status).toBe(200);
    expect(overHttp.body.total).toBe(1);
    expect(overHttp.body.items[0].seller).toEqual({ name: "Zuri Beauty", slug: zuri.slug, isFirstParty: false });
    expect((await call(productsRoute.GET, "GET", `/catalog/products?shop=${hidden.slug}`)).body).toMatchObject({ items: [], total: 0 });
    expect((await call(productsRoute.GET, "GET", `/catalog/products?shop=${"x".repeat(121)}`)).status).toBe(400);
    expectNoSecrets(overHttp.body, [zuri.sellerId]);
  });
});

describe("cart: marketplace summary, hidden-shop redaction and save shop for later", () => {
  it("describes each line's shop and the bag, and counts only what the shopper can see", async () => {
    await openMarketplace();
    await giveOfficialShopASlug();
    const zuri = await pilotShop("Zuri Beauty");
    const amani = await pilotShop("Amani Skin", { hours: HOURS_PRESETS.MON_SAT.hours });
    moveClockToKigali("10:00");
    const session = await bag([{ variantId: shop.bulky.id }, { variantId: zuri.variantId, quantity: 2 }, { variantId: amani.variantId }]);

    const cart = await getCartView(session);
    const line = (variantId: string) => cart.lines.find((l) => l.variantId === variantId)!;
    expect(line(shop.bulky.id)).toMatchObject({ parcelClass: "BULKY", seller: { name: "BeautyBOX Official", slug: OFFICIAL_SLUG, isFirstParty: true, openNow: true, nextOpenLabel: null } });
    expect(line(zuri.variantId)).toMatchObject({ parcelClass: "STANDARD", seller: { name: "Zuri Beauty", slug: zuri.slug, isFirstParty: false, openNow: true, nextOpenLabel: null } });
    expect(Object.keys(line(zuri.variantId).seller!).sort()).toEqual(["isFirstParty", "name", "nextOpenLabel", "openNow", "slug"]);
    expect(cart.marketplace).toEqual({
      hasThirdPartyItems: true, thirdPartyShopCount: 2, maxVendorsPerOrder: 4, afterKigaliCutoff: false, cutoffLabel: "16:30",
      totalUnits: 4, maxBagTotalUnits: 20, bulkyUnits: 1, maxBagBulkyItems: 2,
    });

    // Past the Kigali cutoff: said apart from a shop's own hours.
    moveClockToKigali("16:31");
    expect((await getCartView(session)).marketplace).toMatchObject({ afterKigaliCutoff: true, cutoffLabel: "16:30" });
    moveClockToKigali("20:30");
    const evening = await getCartView(session);
    expect(evening.lines.find((l) => l.variantId === zuri.variantId)!.seller).toMatchObject({ openNow: false, nextOpenLabel: "Opens tomorrow at 08:00" });
    expect(evening.lines.find((l) => l.variantId === shop.bulky.id)!.seller).toMatchObject({ openNow: true, nextOpenLabel: null });

    // One shop is switched off for shoppers: its line says nothing about it and it is not counted.
    await db().seller.update({ where: { id: zuri.sellerId }, data: { visibleToShoppers: false } });
    const redacted = await getCartView(session);
    const gone = redacted.lines.find((l) => l.variantId === zuri.variantId)!;
    expect(gone).toMatchObject({ seller: null, title: "Unavailable item", parcelClass: "STANDARD", issues: ["UNAVAILABLE"] });
    expect(redacted.marketplace).toMatchObject({ hasThirdPartyItems: true, thirdPartyShopCount: 1, totalUnits: 2, bulkyUnits: 1 });
    expect(JSON.stringify(redacted)).not.toContain("Zuri");
    expect(JSON.stringify(redacted)).not.toContain(zuri.slug);

    // Both shops gone: no third-party items at all.
    await db().seller.update({ where: { id: amani.sellerId }, data: { status: "SUSPENDED" } });
    const none = await getCartView(session);
    expect(none.lines.filter((l) => l.seller === null)).toHaveLength(2);
    expect(none.marketplace).toMatchObject({ hasThirdPartyItems: false, thirdPartyShopCount: 0, afterKigaliCutoff: false, cutoffLabel: null, totalUnits: 1 });
    expect(JSON.stringify(none)).not.toContain("Amani");
    expectNoSecrets(none, [zuri.sellerId, amani.sellerId]);
  });

  it("keeps the marketplace summary quiet for a BeautyBOX-only bag with the marketplace off", async () => {
    const session = await bag([{ variantId: shop.cleanser.id, quantity: 2 }]);
    moveClockToKigali("18:00");
    const cart = await getCartView(session);
    expect(cart.marketplace).toEqual({
      hasThirdPartyItems: false, thirdPartyShopCount: 0, maxVendorsPerOrder: 4, afterKigaliCutoff: false, cutoffLabel: null,
      totalUnits: 2, maxBagTotalUnits: 20, bulkyUnits: 0, maxBagBulkyItems: 2,
    });
    expect(cart.lines[0]).toMatchObject({ parcelClass: "STANDARD", seller: { isFirstParty: true, slug: null, openNow: true, nextOpenLabel: null } });
  });

  it("moves one shop's lines to the saved cart in one step, merging with what is already saved", async () => {
    await openMarketplace();
    const zuri = await pilotShop("Zuri Beauty", { stock: 150 });
    const second = await vendorStockProduct(zuri, 5);
    const amani = await pilotShop("Amani Skin");
    const session = await bag([
      { variantId: shop.cleanser.id }, { variantId: zuri.variantId, quantity: 5 }, { variantId: second.variantId, quantity: 2 }, { variantId: amani.variantId },
    ]);
    const before = await ready(session);
    const cart = await getCartView(session);
    // 98 of the same option were saved earlier: the merged line is capped at 99.
    const parked = await db().cart.create({ data: { guestSessionId: session.id, state: "PARKED", expiresAt: new Date(now().getTime() + 3_600_000) } });
    await db().cartLine.create({ data: { cartId: parked.id, variantId: zuri.variantId, quantity: 98, seenPriceRwf: 1_000n } });

    const saveKey = key();
    const saved = await saveShopForLater(session, { expectedVersion: cart.version, sellerSlug: zuri.slug }, saveKey);
    expect(saved.version).toBe(cart.version + 1);
    expect(saved.lines.map((l) => l.variantId).sort()).toEqual([shop.cleanser.id, amani.variantId].sort());
    expect(saved.savedForLater).toEqual({ lineCount: 2, itemCount: 101 });
    expect(saved.marketplace).toMatchObject({ thirdPartyShopCount: 1, totalUnits: 2 });
    const parkedLines = await db().cartLine.findMany({ where: { cartId: parked.id }, orderBy: { quantity: "asc" } });
    expect(parkedLines.map((l) => [l.variantId, l.quantity])).toEqual([[second.variantId, 2], [zuri.variantId, 99]]);
    // The open checkout is edited again: its quote was for the larger bag.
    const checkout = await db().checkout.findUniqueOrThrow({ where: { id: before.checkout.id } });
    expect(checkout).toMatchObject({ state: "EDITING", currentQuoteId: null, revision: before.checkout.revision + 1 });
    expect((await db().deliveryQuote.findUniqueOrThrow({ where: { id: before.quote.id } })).state).toBe("SUPERSEDED");

    // The same request again answers the same cart and moves nothing.
    const replay = await saveShopForLater(session, { expectedVersion: cart.version, sellerSlug: zuri.slug }, saveKey);
    expect(replay.version).toBe(saved.version);
    expect(await db().cartLine.count({ where: { cartId: parked.id } })).toBe(2);
    // The same key with another shop is refused.
    await expectDomainError(saveShopForLater(session, { expectedVersion: cart.version, sellerSlug: amani.slug }, saveKey), "IDEMPOTENCY_CONFLICT");
  });

  it("refuses an unknown shop, a hidden shop, a shop with nothing in the cart and a stale cart, changing nothing", async () => {
    await openMarketplace();
    const zuri = await pilotShop("Zuri Beauty");
    const amani = await pilotShop("Amani Skin");
    const hidden = await pilotShop("Hidden Shop");
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: zuri.variantId }, { variantId: hidden.variantId }]);
    await db().seller.update({ where: { id: hidden.sellerId }, data: { visibleToShoppers: false } });
    const cart = await getCartView(session);
    const input = (sellerSlug: string, expectedVersion = cart.version) => ({ expectedVersion, sellerSlug });

    await expectDomainError(saveShopForLater(session, input("no-such-shop"), key()), "NOT_FOUND");
    await expectDomainError(saveShopForLater(session, input(hidden.slug), key()), "NOT_FOUND");
    await expectDomainError(saveShopForLater(session, input(amani.slug), key()), "NOT_FOUND");
    await expectDomainError(saveShopForLater(session, input(zuri.slug, cart.version + 1), key()), "VERSION_CONFLICT");
    const after = await getCartView(session);
    expect(after.version).toBe(cart.version);
    expect(after.lines).toHaveLength(3);
    expect(after.savedForLater).toBeNull();
    expect(await db().cart.count({ where: { guestSessionId: session.id, state: "PARKED" } })).toBe(0);

    // A refused request leaves its key free: the same key works once the request is right.
    const retryKey = key();
    await expectDomainError(saveShopForLater(session, input(amani.slug), retryKey), "NOT_FOUND");
    expect((await saveShopForLater(session, input(zuri.slug), retryKey)).lines).toHaveLength(2);
  });

  it("POST /cart/save-shop: guest session, same origin, idempotency key, strict body, private answer", async () => {
    await openMarketplace();
    const zuri = await pilotShop("Zuri Beauty");
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: zuri.variantId }]);
    const cart = await getCartView(session);
    const body = { expectedVersion: cart.version, sellerSlug: zuri.slug };
    const post = (opts: Parameters<typeof call>[3]) => call(saveShopRoute.POST, "POST", "/cart/save-shop", opts);

    expect((await post({ body })).status).toBe(401);
    expect((await post({ body, headers: guestCookie(session), origin: false })).status).toBe(403);
    expect((await post({ body, headers: guestCookie(session), key: null })).status).toBe(400);
    for (const bad of [{ ...body, sellerId: zuri.sellerId }, { expectedVersion: 0, sellerSlug: zuri.slug }, { expectedVersion: cart.version, sellerSlug: "" }, { sellerSlug: zuri.slug }]) {
      expect((await post({ body: bad, headers: guestCookie(session) })).status, JSON.stringify(bad)).toBe(422);
    }
    expect((await post({ body: { ...body, sellerSlug: "no-such-shop" }, headers: guestCookie(session) })).status).toBe(404);
    expect((await getCartView(session)).version).toBe(cart.version);

    const saved = await post({ body, headers: guestCookie(session) });
    expect(saved.status).toBe(200);
    expect(saved.headers.get("cache-control")).toMatch(/^private, no-store/);
    expect(saved.body).toMatchObject({ version: cart.version + 1, savedForLater: { lineCount: 1, itemCount: 1 } });
    expect(saved.body.lines.map((l: { variantId: string }) => l.variantId)).toEqual([shop.cleanser.id]);
    // Another shopper cannot save from this cart: their own cart has no such lines.
    const stranger = await bag([{ variantId: shop.cleanser.id }]);
    const theirs = await getCartView(stranger);
    expect((await post({ body: { expectedVersion: theirs.version, sellerSlug: zuri.slug }, headers: guestCookie(stranger) })).status).toBe(404);

    // While payment is pending on this cart, saving a shop is refused with PAYMENT_UNRESOLVED.
    const pendingSession = await bag([{ variantId: shop.cleanser.id }, { variantId: zuri.variantId }]);
    const pendingCart = await getCartView(pendingSession);
    await db().checkout.create({
      data: {
        cartId: pendingCart.id,
        guestSessionId: pendingSession.id,
        state: "PAYMENT_PENDING",
        expiresAt: new Date(now().getTime() + 3_600_000),
      },
    });
    const pendingRes = await post({ body: { expectedVersion: pendingCart.version, sellerSlug: zuri.slug }, headers: guestCookie(pendingSession) });
    expect(pendingRes.status).toBe(409);
    expect(pendingRes.body.code).toBe("PAYMENT_UNRESOLVED");
  });
});

describe("checkout: marketplace fields", () => {
  it("is unchanged for a BeautyBOX-only bag with the marketplace off", async () => {
    const session = await bag([{ variantId: shop.cleanser.id }]);
    const cart = await getCartView(session);
    const editing = await createOrReuseCheckout(session, { cartId: cart.id, expectedCartVersion: cart.version }, key());
    expect(editing).toMatchObject({ hasThirdPartyItems: false, requiresRecipientEmail: false, deliveryLegs: null, extraStopFeeAbsorbedRwf: 0 });
    const quoted = await ready(session);
    const view = await getCheckoutView(session, quoted.checkout.id);
    // One origin: no leg rows are stored, and nothing is absorbed.
    expect(view).toMatchObject({ hasThirdPartyItems: false, requiresRecipientEmail: false, estimatedDeliveryWindow: null, deliveryLegs: null, extraStopFeeAbsorbedRwf: 0 });
  });

  it("shows a marketplace bag's legs, the absorbed extra pickups and the delivery window, and freezes them once payment starts", async () => {
    await openMarketplace({ delivery_promise: "Same day in Kigali" });
    const near = await pilotShop("Near Shop", { point: { lat: -1.95, lng: 30.1 } });
    const far = await pilotShop("Far Shop", { point: { lat: -1.94, lng: 30.05 } });
    moveClockToKigali("10:00");
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: near.variantId }, { variantId: far.variantId }]);

    const cart = await getCartView(session);
    const editing = await createOrReuseCheckout(session, { cartId: cart.id, expectedCartVersion: cart.version }, key());
    expect(editing).toMatchObject({ hasThirdPartyItems: true, requiresRecipientEmail: true, estimatedDeliveryWindow: "Same day in Kigali", deliveryLegs: null, extraStopFeeAbsorbedRwf: 0 });

    // Not a fake-routing fixture pin: each leg gets its own distance and band.
    const quoted = await ready(session, { lat: -1.949318, lng: 30.126091 });
    const view = await getCheckoutView(session, quoted.checkout.id);
    const stored = await db().deliveryQuoteLeg.findMany({ where: { quoteId: quoted.quote.id }, include: { seller: true }, orderBy: [{ legBandFeeRwf: "desc" }, { id: "asc" }] });
    expect(stored).toHaveLength(3);
    expect(view.deliveryLegs).toHaveLength(3);
    expect(view.deliveryLegs!.map((leg) => [leg.sellerName, leg.feeRwf])).toEqual(stored.map((leg) => [leg.seller.name, Number(leg.legBandFeeRwf)]));
    for (const leg of view.deliveryLegs!) expect(Object.keys(leg).sort()).toEqual(["distanceBand", "feeRwf", "sellerName"]);
    // The shopper pays the dearest leg once; two extra pickups at RWF 1,000 each are absorbed (DR-174 item 3).
    expect(view.deliveryRwf).toBe(view.deliveryLegs![0]!.feeRwf);
    expect(view).toMatchObject({ hasThirdPartyItems: true, requiresRecipientEmail: true, estimatedDeliveryWindow: "Same day in Kigali", extraStopFeeAbsorbedRwf: 2_000 });
    expectNoSecrets(view, [near.sellerId, far.sellerId, "originLat", "-1.95", "30.05"]);

    // Payment starts: the order's snapshot is the truth, whatever happens to the shops or the clock afterwards.
    await pay(session, quoted);
    moveClockToKigali("17:00");
    await db().seller.updateMany({ where: { id: { in: [near.sellerId, far.sellerId] } }, data: { visibleToShoppers: false } });
    const frozen = await getCheckoutView(session, quoted.checkout.id);
    expect(frozen.state).toBe("PAYMENT_PENDING");
    expect(frozen).toMatchObject({ hasThirdPartyItems: true, requiresRecipientEmail: true, estimatedDeliveryWindow: "Same day in Kigali", extraStopFeeAbsorbedRwf: 2_000 });
    expect(frozen.deliveryLegs).toEqual(view.deliveryLegs);
    // Positive control: a new, unpaid checkout of the same shopper would read the live state.
    expect((await getCartView(session)).marketplace.hasThirdPartyItems).toBe(false);
  });

  it("reports nothing absorbed when the extra pickups are charged, and the next-morning window after the cutoff", async () => {
    await openMarketplace({ delivery_promise: "Same day in Kigali" });
    const a = await pilotShop("Shop A");
    const b = await pilotShop("Shop B");
    setExtraStopFeeAbsorbedForTests(false);
    moveClockToKigali("17:00");
    const session = await bag([{ variantId: a.variantId }, { variantId: b.variantId }]);
    const quoted = await ready(session);
    const view = await getCheckoutView(session, quoted.checkout.id);
    expect(view).toMatchObject({ deliveryRwf: 3_100, extraStopFeeAbsorbedRwf: 0, estimatedDeliveryWindow: "Next morning in Kigali" });
    expect(view.deliveryLegs).toHaveLength(2);
    expect(JSON.stringify(view.deliveryLegs)).toContain("Shop B");

    // A shop is switched off for shoppers before payment: the old quote's legs are not shown, so nothing names it.
    await db().seller.update({ where: { id: b.sellerId }, data: { visibleToShoppers: false } });
    const after = await getCheckoutView(session, quoted.checkout.id);
    expect(after).toMatchObject({ hasThirdPartyItems: true, deliveryLegs: null, extraStopFeeAbsorbedRwf: 0 });
    expect(JSON.stringify(after)).not.toContain("Shop B");
  });
});

/** A paid two-shop order with its rider trip and one pickup per slice, as payment success plans them. */
async function twoShopOrder() {
  const seeded = await seedThirdPartyOrder({
    sellers: [
      { subtotalRwf: 4_200n, lines: [{ quantity: 2, unitPriceRwf: 2_100n }], legDeliveryRwf: 1_500n },
      { subtotalRwf: 6_300n, lines: [{ quantity: 1, unitPriceRwf: 6_300n }], legDeliveryRwf: 2_000n },
    ],
    state: "PAID",
    allocations: "COMMITTED",
  });
  const trip = await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await lockOrderAggregate(tx, seeded.orderId);
    const fulfillment = await ensurePrimaryFulfillment(tx, seeded.orderId);
    await ensureStopsForOrder(tx, seeded.orderId, fulfillment.id);
    return fulfillment;
  });
  const order = await db().order.findUniqueOrThrow({ where: { id: seeded.orderId } });
  const guestSession = await db().guestSession.findUniqueOrThrow({ where: { id: order.guestSessionId } });
  await db().seller.update({ where: { id: seeded.sellerIds[0]! }, data: { name: "Shop Alpha" } });
  await db().seller.update({ where: { id: seeded.sellerIds[1]! }, data: { name: "Shop Beta" } });
  return { ...seeded, order, tripId: trip.id, viewer: { guestSession: guestSession as unknown as GuestSession, orderSessionTokens: [], customer: null } };
}

describe("order views", () => {
  it("shows the shopper every trip, the shops by name and their slices, and nothing internal", async () => {
    const seeded = await twoShopOrder();
    await db().order.update({ where: { id: seeded.orderId }, data: { estimatedDeliveryWindow: "Next morning in Kigali" } });
    // A second trip carries the second shop's pickup and waits at the hub.
    const second = await db().fulfillment.create({ data: { orderId: seeded.orderId, sequence: 2, heldAtHub: true, splitReason: "Private staff note" } });
    await db().fulfillmentStop.updateMany({ where: { vendorOrderId: seeded.vendorOrderIds[1]! }, data: { fulfillmentId: second.id, sequence: 1 } });
    // A superseded slice, and a slice of another order revision, must not be shown.
    const current = await db().vendorOrder.findUniqueOrThrow({ where: { id: seeded.vendorOrderIds[0]! } });
    const ghost = await approvedVendor();
    await db().seller.update({ where: { id: ghost.sellerId }, data: { name: "Ghost Shop" } });
    await db().vendorOrder.create({ data: {
      orderId: seeded.orderId, snapshotRevision: 1, sellerId: ghost.sellerId, sellerType: "THIRD_PARTY", sliceIndex: 3, reference: vendorOrderReference(seeded.order.reference, 1, 3),
      state: "CANCELLED_BEFORE_PICKUP", subtotalRwf: 99_999n, lineCount: 1, supersededAt: now(), cancelledAt: now(),
    } });
    await db().vendorOrder.create({ data: {
      orderId: seeded.orderId, snapshotRevision: 2, sellerId: current.sellerId, sellerType: "THIRD_PARTY", sliceIndex: 1, reference: vendorOrderReference(seeded.order.reference, 2, 1),
      state: "CANCELLED_BEFORE_PICKUP", subtotalRwf: 88_888n, lineCount: 1, cancelledAt: now(),
    } });

    const view = await getCustomerOrderView(seeded.orderId, seeded.viewer);
    // The existing single-trip field is kept: it is the first trip.
    expect(view.fulfillment).toMatchObject({ state: "UNASSIGNED" });
    expect(view.estimatedDeliveryWindow).toBe("Next morning in Kigali");
    expect(view.fulfillments).toEqual([
      { id: seeded.tripId, sequence: 1, state: "UNASSIGNED", heldAtHub: false, deliveredAt: null, promisedWindowStart: null, promisedWindowEnd: null, shopNames: ["Shop Alpha"] },
      { id: second.id, sequence: 2, state: "UNASSIGNED", heldAtHub: true, deliveredAt: null, promisedWindowStart: null, promisedWindowEnd: null, shopNames: ["Shop Beta"] },
    ]);
    expect(view.shopperChoice).toEqual({ state: "NONE", deadlineAt: null, remainingProductsRwf: 10_500, cancelledShopNames: [] });
    const slices = await db().vendorOrder.findMany({ where: { orderId: seeded.orderId, snapshotRevision: 1, supersededAt: null }, orderBy: { reference: "asc" } });
    expect(view.vendorSlices).toEqual(slices.map((slice) => ({
      reference: slice.reference, shopName: slice.sellerId === seeded.sellerIds[0] ? "Shop Alpha" : "Shop Beta", state: "PAID_PENDING_ACCEPT", subtotalRwf: Number(slice.subtotalRwf),
    })));
    expect(view.vendorSlices).toHaveLength(2);
    expectNoSecrets(view, [...seeded.sellerIds, ...seeded.vendorOrderIds, "commission", "vendorNet", "Private staff note", "99999", "88888", "Ghost Shop", "riderReference", "splitReason"]);

    // A shop cancelled the larger part: the shopper is asked, and sees which shop and what is left.
    const deadline = new Date(now().getTime() + 3_600_000);
    await db().vendorOrder.update({ where: { id: seeded.vendorOrderIds[1]! }, data: { state: "CANCELLED_BEFORE_PICKUP", cancelledAt: now(), cancellationReason: "Out of stock" } });
    await db().order.update({ where: { id: seeded.orderId }, data: { shopperChoiceState: "PENDING", shopperChoiceDeadlineAt: deadline } });
    expect((await getCustomerOrderView(seeded.orderId, seeded.viewer)).shopperChoice).toEqual({
      state: "PENDING", deadlineAt: deadline.toISOString(), remainingProductsRwf: 4_200, cancelledShopNames: ["Shop Beta"],
    });
    await db().order.update({ where: { id: seeded.orderId }, data: { shopperChoiceState: "AUTO_CANCELLED" } });
    expect((await getCustomerOrderView(seeded.orderId, seeded.viewer)).shopperChoice.state).toBe("EXPIRED");
    await db().order.update({ where: { id: seeded.orderId }, data: { shopperChoiceState: "DELIVER_REMAINING" } });
    expect((await getCustomerOrderView(seeded.orderId, seeded.viewer)).shopperChoice.state).toBe("DELIVER_REMAINING");

    // Somebody else's session sees none of it.
    const stranger = await newCustomer();
    await expectDomainError(getCustomerOrderView(seeded.orderId, { guestSession: stranger, orderSessionTokens: [], customer: null }), "NOT_FOUND");

    // The customer order view scopes fulfillment_stops by orderId so fulfillment_stops_order_id_id_idx is used.
    const sqlRun = await captureSql(() => getCustomerOrderView(seeded.orderId, seeded.viewer));
    expect(sqlRun.error).toBeUndefined();
    const stopReads = sqlRun.queries.filter((q) => /"fulfillment_stops"/.test(q.query) && /^\s*SELECT/i.test(q.query));
    expect(stopReads.length).toBeGreaterThan(0);
    for (const read of stopReads) {
      expect(read.query).toMatch(/"order_id"/);
      expect(read.query).not.toMatch(/pickup_code_hash|pickup_code_encrypted/);
      const plan = await explainPlan(read, ["enable_seqscan = off"]);
      expect(planReadsIndex(plan, "fulfillment_stops_order_id_id_idx"), plan.text).toBe(true);
    }
  });

  it("gives a Phase 1 order empty marketplace fields", async () => {
    const session = await bag([{ variantId: shop.cleanser.id }]);
    const quoted = await ready(session);
    const { attemptId } = await pay(session, quoted);
    const { orderId } = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    const view = await getCustomerOrderView(orderId, { guestSession: session, orderSessionTokens: [], customer: null });
    expect(view).toMatchObject({ estimatedDeliveryWindow: null, fulfillments: [], shopperChoice: { state: "NONE", deadlineAt: null, cancelledShopNames: [] } });
    // BeautyBOX's own slice is still a slice of the order.
    expect(view.vendorSlices.map((slice) => slice.subtotalRwf)).toEqual([15_000]);
    const staff = await getStaffOrder(await staffIdentity("OPERATIONS"), orderId);
    expect(staff).toMatchObject({ hasThirdParty: false, complaintPayoutHoldActive: false, shopperChoiceState: null, shopperChoiceDeadlineAt: null, isDeliveryOverridden: false, fulfillments: [] });
    expect(staff.vendorSlices).toHaveLength(1);
    expect(staff.vendorSlices[0]).toMatchObject({ sellerType: "FIRST_PARTY", stop: null });
  });

  it("shows staff each slice with its pickup, each trip, and never a pickup code", async () => {
    const seeded = await twoShopOrder();
    const deadline = new Date(now().getTime() + 3_600_000);
    await db().order.update({
      where: { id: seeded.orderId },
      data: { complaintPayoutHoldActive: true, shopperChoiceState: "PENDING", shopperChoiceDeadlineAt: deadline, estimatedDeliveryWindow: "Next morning in Kigali", effectiveDeliveryRwf: 2_000n },
    });
    await db().fulfillment.update({ where: { id: seeded.tripId }, data: { riderReference: "RIDER-7" } });
    const stops = await db().fulfillmentStop.findMany({ where: { orderId: seeded.orderId }, orderBy: { sequence: "asc" } });
    expect(stops.every((stop) => stop.pickupCodeHash && stop.pickupCodeEncrypted)).toBe(true);
    // One pickup locked by its timestamp, the other by the count alone.
    const stopOf = (vendorOrderId: string) => stops.find((stop) => stop.vendorOrderId === vendorOrderId)!;
    await db().fulfillmentStop.update({ where: { id: stopOf(seeded.vendorOrderIds[0]!).id }, data: { pickupCodeAttempts: 2, pickupCodeLockedAt: now() } });
    await db().fulfillmentStop.update({ where: { id: stopOf(seeded.vendorOrderIds[1]!).id }, data: { pickupCodeAttempts: 5 } });

    for (const role of ["OPERATIONS", "FINANCE", "SUPPORT", "ADMIN"] as const) {
      const view = await getStaffOrder(await staffIdentity(role), seeded.orderId);
      expect(view).toMatchObject({
        hasThirdParty: true, complaintPayoutHoldActive: true, shopperChoiceState: "PENDING", shopperChoiceDeadlineAt: deadline.toISOString(),
        estimatedDeliveryWindow: "Next morning in Kigali", isDeliveryOverridden: false, effectiveDeliveryRwf: 2_000,
      });
      expect(view.fulfillments).toEqual([
        { id: seeded.tripId, sequence: 1, state: "UNASSIGNED", riderReference: "RIDER-7", heldAtHub: false, splitReason: null, collectedAt: null, deliveredAt: null, deliveredConfirmedAt: null },
      ]);
      expect(view.vendorSlices).toHaveLength(2);
      for (const [index, vendorOrderId] of seeded.vendorOrderIds.entries()) {
        const slice = view.vendorSlices.find((s) => s.id === vendorOrderId)!;
        const stop = stopOf(vendorOrderId);
        expect(Object.keys(slice).sort()).toEqual([
          "acceptedAt", "cancellationReason", "cancelledAt", "deliveredConfirmedAt", "id", "pickedUpAt", "readyForPickupAt", "reference", "sellerId", "sellerName",
          "sellerStatus", "sellerType", "slaDeadlineAt", "state", "stop", "subtotalRwf",
        ]);
        expect(slice).toMatchObject({
          sellerId: seeded.sellerIds[index], sellerName: index === 0 ? "Shop Alpha" : "Shop Beta", sellerType: "THIRD_PARTY", sellerStatus: "APPROVED", state: "PAID_PENDING_ACCEPT",
          subtotalRwf: index === 0 ? 4_200 : 6_300,
          stop: { id: stop.id, fulfillmentId: seeded.tripId, fulfillmentSequence: 1, state: stop.state, sequence: stop.sequence, pickupCodeAttempts: index === 0 ? 2 : 5, pickupCodeLocked: true },
        });
        expect(Object.keys(slice.stop!).sort()).toEqual(["fulfillmentId", "fulfillmentSequence", "id", "pickupCodeAttempts", "pickupCodeLocked", "sequence", "state"]);
      }
      const text = JSON.stringify(view);
      for (const stop of stops) {
        expect(text).not.toContain(stop.pickupCodeHash!);
        expect(text).not.toContain(stop.pickupCodeEncrypted!);
      }
      expect(text).not.toMatch(/pickupCodeHash|pickupCodeEncrypted|pickup_code/);
    }

    // A cancelled pickup and its replacement: the live one is shown.
    const first = stopOf(seeded.vendorOrderIds[0]!);
    await db().fulfillmentStop.update({ where: { id: first.id }, data: { state: "CANCELLED", sequence: 90 } });
    const replacement = await db().fulfillmentStop.create({ data: { orderId: seeded.orderId, fulfillmentId: seeded.tripId, vendorOrderId: first.vendorOrderId, sequence: 91 } });
    const again = await getStaffOrder(await staffIdentity("OPERATIONS"), seeded.orderId);
    expect(again.vendorSlices.find((s) => s.id === first.vendorOrderId)!.stop).toMatchObject({ id: replacement.id, state: "PENDING_PACK", pickupCodeAttempts: 0, pickupCodeLocked: false });
  });

  it("reads an order's pickups through fulfillment_stops_order_id_id_idx", async () => {
    const seeded = await twoShopOrder();
    const ops = await staffIdentity("OPERATIONS");
    const run = await captureSql(() => getStaffOrder(ops, seeded.orderId));
    expect(run.error).toBeUndefined();
    const stopReads = run.queries.filter((q) => /"fulfillment_stops"/.test(q.query) && /^\s*SELECT/i.test(q.query));
    expect(stopReads.length).toBeGreaterThan(0);
    for (const read of stopReads) {
      // Every read of the pickups names the order, and never the code columns.
      expect(read.query).toMatch(/"order_id"/);
      expect(read.query).not.toMatch(/pickup_code_hash|pickup_code_encrypted/);
      const plan = await explainPlan(read, ["enable_seqscan = off"]);
      expect(planReadsIndex(plan, "fulfillment_stops_order_id_id_idx"), plan.text).toBe(true);
    }
  });

  it("adds the pilot switch and the payout destination's version to the staff view of a shop", async () => {
    const vendor = await approvedVendor();
    const admin = await staffIdentity("ADMIN");
    expect(await getStaffVendorDetail(admin, vendor.sellerId)).toMatchObject({ visibleToShoppers: false, payoutDestinationVersion: 1, payoutDestinationVerifiedAt: null });
    const verifiedAt = now();
    await db().seller.update({
      where: { id: vendor.sellerId },
      data: { visibleToShoppers: true, payoutDestinationVersion: 3, payoutDestinationVerifiedAt: verifiedAt, payoutDestinationEncrypted: encryptField("0788 123 457") },
    });
    const detail = await getStaffVendorDetail(admin, vendor.sellerId);
    expect(detail).toMatchObject({ visibleToShoppers: true, payoutDestinationVersion: 3, payoutDestinationVerifiedAt: verifiedAt.toISOString() });
    expect(JSON.stringify(detail)).not.toMatch(/payoutDestinationEncrypted|0788 123 457/);
  });
});

/** A shop with a delivered order: its earning is posted and still held. */
async function shopWithEarnings(subtotalRwf: bigint) {
  const delivered = await seedThirdPartyOrder({ sellers: [{ subtotalRwf, lines: [{ quantity: 1, unitPriceRwf: subtotalRwf }] }], state: "DISPATCHED", paid: true });
  await transaction(async (tx) => {
    await lockOrderAggregate(tx, delivered.orderId);
    await postDeliveryEarnings(tx, delivered.orderId, now());
  });
  const sellerId = delivered.sellerIds[0]!;
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
  const slice = await db().vendorOrder.findUniqueOrThrow({ where: { id: delivered.vendorOrderIds[0]! } });
  return { sellerId, orderId: delivered.orderId, session: `${member.authUserId}:aal2`, slice };
}

const destination = (digits: string) => ({
  payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField(`0788 123 ${digits}`), payoutDestinationMasked: `0788 ••• ${digits}`,
  payoutAccountHolderName: "Test Owner", payoutDestinationVersion: 1, payoutAccountUpdatedAt: new Date(now().getTime() - 72 * 3_600_000), payoutDestinationVerifiedAt: now(),
});

/** A manual ledger adjustment, posted the way Finance's tools post one. */
const adjust = (sellerId: string, amountRwf: bigint, note: string | null) =>
  transaction((tx) => postLedgerEntry(tx, {
    sellerId, type: "MANUAL_ADJUSTMENT", amountRwf, availableAt: now(), dedupeKey: `adjustment:test-${randomUUID()}`, ...(note ? { note } : {}),
  }));

describe("seller money", () => {
  it("shows a shop its own balances, entries and payouts, and nothing of another shop or of the shopper", async () => {
    const a = await shopWithEarnings(20_000n);
    const b = await shopWithEarnings(50_000n);
    await db().seller.update({ where: { id: a.sellerId }, data: destination("457") });
    await db().seller.update({ where: { id: b.sellerId }, data: destination("999") });

    const held = await getVendorMoney({ sellerId: a.sellerId });
    const net = Number(a.slice.vendorNetRwf);
    expect(held.balances).toEqual({ maturedRwf: 0, pendingRwf: net, totalRwf: net });
    expect(held).toMatchObject({
      payoutHoldActive: false, fastPayoutEnabled: false, holdHours: 168, negativeBalanceSince: null,
      payoutDestination: { method: "MTN_MOMO_RWA", destinationMasked: "0788 ••• 457", accountHolderName: "Test Owner" },
      recentPayouts: [],
    });
    expect(held.payoutDestination!.verifiedAt).not.toBeNull();
    expect(held.recentEntries).toHaveLength(1);
    expect(Object.keys(held.recentEntries[0]!).sort()).toEqual(["amountRwf", "availableAt", "createdAt", "id", "note", "orderReference", "type"]);
    expect(held.recentEntries[0]).toMatchObject({ type: "EARNING", amountRwf: net, orderReference: a.slice.reference });

    // The hold passes, Finance reserves a payout, and a clawback follows: debits are negative amounts.
    advanceSeconds(169 * 3_600);
    const finance = await staffIdentity("FINANCE");
    await reservePayout(finance, { sellerId: a.sellerId }, key(), null);
    await adjust(a.sellerId, -30_000n, "Synthetic correction");
    const owed = await getVendorMoney({ sellerId: a.sellerId });
    expect(owed.balances).toEqual({ maturedRwf: -30_000, pendingRwf: 0, totalRwf: -30_000 });
    expect(owed.negativeBalanceSince).not.toBeNull();
    expect(owed.recentEntries.map((entry) => entry.type).sort()).toEqual(["EARNING", "MANUAL_ADJUSTMENT", "PAYOUT_DEBIT"]);
    expect(owed.recentEntries.find((entry) => entry.type === "MANUAL_ADJUSTMENT")).toMatchObject({ amountRwf: -30_000, orderReference: null, note: "Synthetic correction" });
    expect(owed.recentPayouts).toHaveLength(1);
    expect(Object.keys(owed.recentPayouts[0]!).sort()).toEqual(["amountRwf", "createdAt", "destinationMasked", "failureNote", "id", "providerReference", "resolvedAt", "state"]);
    expect(owed.recentPayouts[0]).toMatchObject({ state: "DRAFT", amountRwf: net, destinationMasked: "0788 ••• 457", resolvedAt: null });

    // Two tenants: nothing of shop B, of the shopper or of an encrypted destination is in shop A's answer.
    const text = JSON.stringify(owed);
    const payout = await db().vendorPayout.findFirstOrThrow({ where: { sellerId: a.sellerId } });
    const sellerA = await db().seller.findUniqueOrThrow({ where: { id: a.sellerId } });
    for (const secret of [
      b.sellerId, b.slice.reference, `:${Number(b.slice.vendorNetRwf)}`, a.orderId, b.orderId, payout.destinationSnapshotEncrypted, sellerA.payoutDestinationEncrypted!, "0788 123",
      "Synthetic Recipient", "+250788555111", "buyer@example.com", "Blue gate", finance.staffId, "destinationSnapshotEncrypted", "payoutDestinationEncrypted", "orderId", "sellerId",
    ]) expect(text, secret).not.toContain(secret);
    const other = await getVendorMoney({ sellerId: b.sellerId });
    expect(other.recentEntries).toHaveLength(1);
    expect(other.recentEntries[0]!.orderReference).toBe(b.slice.reference);
    expect(other.recentPayouts).toEqual([]);
    expect(JSON.stringify(other)).not.toContain(a.slice.reference);
  });

  it("keeps the newest 50 entries and reports the shorter hold of a trusted shop", async () => {
    const vendor = await approvedVendor();
    await db().seller.update({ where: { id: vendor.sellerId }, data: { fastPayoutEnabled: true, payoutHoldActive: true } });
    // One entry a minute, amounts 1 to 55: the last one written is the newest.
    for (let amount = 1; amount <= 55; amount++) {
      await adjust(vendor.sellerId, BigInt(amount), null);
      advanceSeconds(60);
    }
    const money = await getVendorMoney({ sellerId: vendor.sellerId });
    expect(money).toMatchObject({ payoutHoldActive: true, fastPayoutEnabled: true, holdHours: 48, payoutDestination: null });
    expect(money.recentEntries).toHaveLength(50);
    expect(money.recentEntries.slice(0, 3).map((entry) => entry.amountRwf)).toEqual([55, 54, 53]);
    expect(money.recentEntries.at(-1)!.amountRwf).toBe(6);
    expect(money.balances.totalRwf).toBe((55 * 56) / 2);
  });

  it("GET /vendor/money: the signed-in shop only, with the expectedSellerId check, never cached", async () => {
    const a = await shopWithEarnings(20_000n);
    const b = await shopWithEarnings(50_000n);
    const get = (query: string, vendor?: string) => call(vendorMoneyRoute.GET, "GET", `/vendor/money${query}`, { vendor });

    expect((await get("")).status).toBe(401);
    const mine = await get("", a.session);
    expect(mine.status).toBe(200);
    expect(mine.headers.get("cache-control")).toMatch(/^private, no-store/);
    expect(mine.body).toEqual(JSON.parse(JSON.stringify(await getVendorMoney({ sellerId: a.sellerId }))));
    expect((await get(`?expectedSellerId=${a.sellerId}`, a.session)).status).toBe(200);
    // The shop the page was opened for is not the shop that is signed in: refused, with nothing of either.
    const wrong = await get(`?expectedSellerId=${b.sellerId}`, a.session);
    expect(wrong.status).toBe(409);
    expect(JSON.stringify(wrong.body)).not.toContain(b.slice.reference);
    // No parameter selects another shop: an unknown one is refused outright.
    const tried = await get(`?sellerId=${b.sellerId}`, a.session);
    expect(tried.status).toBe(422);
    expect(JSON.stringify(tried.body)).not.toContain(b.slice.reference);
  });
});

describe("payout-eligible sellers for Finance", () => {
  it("lists approved shops with their balances, richest matured balance first, for Finance and administrators only", async () => {
    const small = await shopWithEarnings(20_000n);
    const large = await shopWithEarnings(50_000n);
    const empty = await approvedVendor();
    const suspended = await shopWithEarnings(90_000n);
    await db().seller.update({ where: { id: small.sellerId }, data: { name: "Small Shop", ...destination("457") } });
    await db().seller.update({ where: { id: large.sellerId }, data: { name: "Large Shop", ...destination("999"), payoutDestinationVersion: 4, payoutHoldActive: true, fastPayoutEnabled: true } });
    await db().seller.update({ where: { id: empty.sellerId }, data: { name: "Empty Shop" } });
    await db().seller.update({ where: { id: suspended.sellerId }, data: { status: "SUSPENDED" } });
    advanceSeconds(169 * 3_600);
    const finance = await staffIdentity("FINANCE");
    await reservePayout(finance, { sellerId: small.sellerId }, key(), null);

    for (const role of ["OPERATIONS", "SUPPORT"] as const) await expectDomainError(listPayoutEligibleSellers(await staffIdentity(role)), "FORBIDDEN");
    const rows = await listPayoutEligibleSellers(finance);
    expect(await listPayoutEligibleSellers(await staffIdentity("ADMIN"))).toEqual(rows);
    // BeautyBOX's own seller and the suspended shop are not listed. Matured balance first, then the name.
    expect(rows.map((row) => row.sellerName)).toEqual(["Large Shop", "Empty Shop", "Small Shop"]);
    expect(Object.keys(rows[0]!).sort()).toEqual([
      "fastPayoutEnabled", "hasOutstandingPayout", "heldForReturnsRwf", "maturedRwf", "negativeBalanceSince", "payoutDestinationMasked", "payoutDestinationVerifiedAt", "payoutDestinationVersion",
      "payoutHoldActive", "payoutMethod", "pendingRwf", "sellerId", "sellerName", "shopClosed", "totalRwf",
    ]);
    const largeNet = Number(large.slice.vendorNetRwf);
    expect(rows[0]).toMatchObject({
      sellerId: large.sellerId, maturedRwf: largeNet, pendingRwf: 0, totalRwf: largeNet, payoutHoldActive: true, fastPayoutEnabled: true, negativeBalanceSince: null,
      payoutMethod: "MTN_MOMO_RWA", payoutDestinationMasked: "0788 ••• 999", payoutDestinationVersion: 4, hasOutstandingPayout: false, shopClosed: false,
    });
    expect(rows[0]!.payoutDestinationVerifiedAt).not.toBeNull();
    expect(rows[1]).toMatchObject({ sellerId: empty.sellerId, maturedRwf: 0, pendingRwf: 0, totalRwf: 0, payoutMethod: null, payoutDestinationMasked: null, payoutDestinationVerifiedAt: null, hasOutstandingPayout: false });
    // The reserved payout took the small shop's matured balance.
    expect(rows[2]).toMatchObject({ sellerId: small.sellerId, maturedRwf: 0, totalRwf: 0, hasOutstandingPayout: true });

    const text = JSON.stringify(rows);
    const sellers = await db().seller.findMany({ where: { id: { in: [small.sellerId, large.sellerId] } } });
    for (const seller of sellers) expect(text).not.toContain(seller.payoutDestinationEncrypted!);
    expect(text).not.toMatch(/Encrypted|0788 123|Test Owner/);
  });

  it("never selects an encrypted destination", async () => {
    const earning = await shopWithEarnings(20_000n);
    await db().seller.update({ where: { id: earning.sellerId }, data: destination("457") });
    const finance = await staffIdentity("FINANCE");
    const run = await captureSql(() => listPayoutEligibleSellers(finance));
    expect(run.error).toBeUndefined();
    expect(run.queries.length).toBeGreaterThan(0);
    for (const query of run.queries) expect(query.query).not.toMatch(/payout_destination_encrypted|destination_snapshot_encrypted/);
    const money = await captureSql(() => getVendorMoney({ sellerId: earning.sellerId }));
    expect(money.error).toBeUndefined();
    for (const query of money.queries) expect(query.query).not.toMatch(/payout_destination_encrypted|destination_snapshot_encrypted/);
  });
});

describe("contract CC-55", () => {
  it("documents the new routes and fields in v1.2.19", () => {
    const contract = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "docs", "api", "API-Contract-v1.2.openapi.json"), "utf8")) as {
      info: { version: string; description: string };
      paths: Record<string, Record<string, { parameters?: { name?: string }[] }>>;
      components: { schemas: Record<string, { required?: string[]; properties: Record<string, unknown> }> };
    };
    expect(contract.info.description).toContain("v1.2.19: CC-55");
    for (const [template, method] of [["/shops", "get"], ["/shops/{slug}", "get"], ["/cart/save-shop", "post"], ["/vendor/money", "get"]] as const) {
      expect(contract.paths[template]?.[method], `${method} ${template}`).toBeDefined();
    }
    expect(contract.paths["/catalog/products"]!.get!.parameters!.some((parameter) => parameter.name === "shop")).toBe(true);
    const schemas = contract.components.schemas;
    const fields: Record<string, string[]> = {
      Product: ["seller"],
      CartLine: ["seller", "parcelClass"],
      Cart: ["marketplace"],
      Checkout: ["hasThirdPartyItems", "requiresRecipientEmail", "estimatedDeliveryWindow", "deliveryLegs", "extraStopFeeAbsorbedRwf"],
      Order: ["estimatedDeliveryWindow", "fulfillments", "shopperChoice", "vendorSlices"],
      StaffOrder: ["hasThirdParty", "complaintPayoutHoldActive", "shopperChoiceState", "shopperChoiceDeadlineAt", "estimatedDeliveryWindow", "isDeliveryOverridden", "effectiveDeliveryRwf", "vendorSlices", "fulfillments"],
      StaffVendorDetail: ["visibleToShoppers", "payoutDestinationVersion", "payoutDestinationVerifiedAt"],
    };
    for (const [name, added] of Object.entries(fields)) for (const field of added) expect(schemas[name]!.properties[field], `${name}.${field}`).toBeDefined();
    // No secret column has a place in any schema of the contract.
    const text = JSON.stringify(contract.components.schemas);
    for (const secret of ["pickupCodeHash", "pickupCodeEncrypted", "payoutDestinationEncrypted", "destinationSnapshotEncrypted"]) expect(text, secret).not.toContain(secret);
  });
});
