import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAdaptersForTests } from "@/adapters/registry";
import { GET as getMedia } from "@/app/media/[...key]/route";
import { POST as postBundle } from "@/app/api/v1/vendor/promotions/bundles/route";
import { POST as postOffer } from "@/app/api/v1/vendor/promotions/offers/route";
import { evaluateBasket } from "@/modules/cart/basket";
import { getCartView, removeCartLine } from "@/modules/cart/cart";
import { liveBundles } from "@/modules/catalog/bundles";
import { availableQuantities, getProductBySlug, listProducts, stockScope } from "@/modules/catalog/catalog";
import { liveOffers } from "@/modules/catalog/offers";
import { createOrReuseCheckout, getCheckoutView } from "@/modules/checkout/checkout";
import { createCategory, receiveStock } from "@/modules/dev/fixtures";
import { lockAndPlanTakes, type LineDemand } from "@/modules/inventory/stock";
import { enqueuePublicSyncBatch, reconcilePublicCopy, wantsPublic } from "@/modules/media/publication";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { shelfLevels, staffOrderVariants } from "@/modules/staff/overview";
import { db, transaction } from "@/server/db";
import { addToCart, drainJobs, key, newCustomer, ownerQuery, resetDatabase, seedShop, type Shop } from "./harness";
import {
  approveProduct, approvedVendor, captureSql, installFakeStorage, params, setMarketplaceForTests, submitVendorProduct,
  uploadVendorPhoto, vendorRequest, vendorStockProduct,
} from "./vendor-helpers";

// Phase 2 M3b-1, Task 3 (DR-183): the pilot visibility gate and multi-location stock.
// - A third-party shop is shown to shoppers only while marketplaceEnabled = true AND its own
//   visibleToShoppers = true. BeautyBOX's own shop ignores visibleToShoppers.
// - BeautyBOX stock is sellable at the active location (settings.activeLocationId) only; a third-party
//   shop's stock is sellable at that shop's own active, approved dispatch location. The active location
//   stays BeautyBOX's throughout: no test moves it to the shop.
// Every hidden case has a positive control on the very same rows. Synthetic data only; an in-memory fake
// stands in for the public bucket.

let shop: Shop;
let storage: ReturnType<typeof installFakeStorage>;
type Vendor = Awaited<ReturnType<typeof approvedVendor>>;

const TITLE = "Pilot Glow Cream";
const CATEGORY = "pilot-shelf";

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  await createCategory({ slug: CATEGORY, title: "Pilot shelf" });
  storage = installFakeStorage();
});
afterEach(() => setAdaptersForTests({}));

const dates = () => ({ startsAt: now().toISOString(), endsAt: new Date(+now() + 86_400_000).toISOString() });
const setVisible = (sellerId: string, visibleToShoppers: boolean) => db().seller.update({ where: { id: sellerId }, data: { visibleToShoppers } });

async function vendorPost(vendor: Vendor, route: typeof postOffer, path: string, body: unknown) {
  const response = await route(vendorRequest(vendor.session, "POST", `/api/v1/vendor/promotions/${path}`, body), params({}));
  expect(response.status, path).toBe(201);
  return (await response.json()) as { id: string };
}

/**
 * A pilot shop with everything a shopper could see: an approved, published, photographed product with
 * 3 units at the shop's own dispatch location, a second product with 4 units, a live 20% offer and a
 * same-shop bundle of the two. The marketplace is open and the active location is still BeautyBOX's.
 */
async function pilotShop(opts: { visibleToShoppers?: boolean } = {}) {
  const vendor = await approvedVendor();
  await setVisible(vendor.sellerId, opts.visibleToShoppers ?? true);
  await setMarketplaceForTests(true);
  const photoUploadId = await uploadVendorPhoto(vendor);
  const productId = await submitVendorProduct(vendor, [photoUploadId], { title: TITLE, categorySlug: CATEGORY });
  await approveProduct(productId);
  const product = await db().product.findUniqueOrThrow({ where: { id: productId }, include: { variants: true, media: true } });
  const second = await vendorStockProduct(vendor, 4);
  const offer = await vendorPost(vendor, postOffer, "offers", { productId, percentOff: 20, ...dates() });
  const bundle = await vendorPost(vendor, postBundle, "bundles", {
    name: "Pilot pair", productIds: [productId, second.productId], percentOff: 15, ...dates(),
  });
  const variantId = product.variants[0]!.id;
  // The fixture is what the gate describes, and the shop's stock is not at the active location.
  expect(product).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED" });
  expect(product.media).toMatchObject([{ reviewState: "APPROVED" }]);
  expect(await db().inventoryLot.findMany({ where: { variantId } })).toMatchObject([
    { isVendorManaged: true, locationId: vendor.locationId, quantityOnHand: 3 },
  ]);
  const settings = await currentSettings();
  expect(settings).toMatchObject({ marketplaceEnabled: true, activeLocationId: shop.location.id });
  expect(vendor.locationId).not.toBe(settings.activeLocationId);
  expect(await db().seller.findUniqueOrThrow({ where: { id: shop.seller.id } })).toMatchObject({ type: "FIRST_PARTY" });
  return { vendor, productId, slug: product.slug, variantId, second, storageKey: product.media[0]!.storageKey, offerId: offer.id, bundleId: bundle.id };
}

type Pilot = Awaited<ReturnType<typeof pilotShop>>;

const readPhoto = (s: Pilot, session?: string) =>
  getMedia(
    new NextRequest(`${process.env.APP_ORIGIN}/media/${s.storageKey}`, { headers: session ? { "x-test-vendor": session } : {} }),
    params({ key: s.storageKey.split("/") }),
  );

/** The five things a shopper can reach: the product, its stock, its offer, its bundle and its photo. */
async function shopperView(s: Pilot) {
  const product = await getProductBySlug(s.slug);
  return {
    product: product?.id ?? null,
    listed: (await listProducts({ category: CATEGORY, availableOnly: true })).items.map((p) => p.id),
    stock: Object.fromEntries(await availableQuantities([s.variantId, s.second.variantId])),
    offer: (await liveOffers(db(), [s.productId])).get(s.productId)?.percentOff ?? null,
    bundles: (await liveBundles(db(), [s.productId])).map((b) => b.id),
    photoStatus: (await readPhoto(s)).status,
    photoWantsPublic: await wantsPublic(s.storageKey),
  };
}

const shown = (s: Pilot) => ({
  product: s.productId,
  listed: [s.productId],
  stock: { [s.variantId]: 3, [s.second.variantId]: 4 },
  offer: 20,
  bundles: [s.bundleId],
  photoStatus: 200,
  photoWantsPublic: true,
});
const HIDDEN = { product: null, listed: [], stock: {}, offer: null, bundles: [], photoStatus: 404, photoWantsPublic: false };

const available = async (variantId: string) => (await availableQuantities([variantId])).get(variantId) ?? 0;
const planTakes = async (demand: LineDemand[]) => {
  const scope = await stockScope();
  return transaction((tx) => lockAndPlanTakes(tx, demand, scope));
};
const lotOf = async (variantId: string) => db().inventoryLot.findFirstOrThrow({ where: { variantId } });

describe("the pilot visibility gate (visibleToShoppers)", () => {
  it("shows a visible shop's product, own-location stock, offer, bundle and photo while the marketplace is open", async () => {
    const s = await pilotShop();
    expect(await shopperView(s)).toEqual(shown(s));
    const product = await getProductBySlug(s.slug);
    expect(product).toMatchObject({ offer: { percentOff: 20 }, variants: [{ id: s.variantId, isAvailable: true }] });
    expect((await readPhoto(s)).headers.get("cache-control")).toMatch(/^public, max-age=/);
    expect(storage.publicKeys.has(s.storageKey)).toBe(true);

    // Cart and checkout read the same stock: the line is purchasable with the offer and all 3 units.
    const session = await newCustomer();
    const cart = await addToCart(session, s.variantId, 3);
    expect(cart).toMatchObject({ canCheckout: true });
    const basket = await evaluateBasket(db(), cart.id, await stockScope());
    expect(basket.canCheckout).toBe(true);
    expect(basket.lines).toMatchObject([{ variantId: s.variantId, purchasable: true, availableQuantity: 3, offer: { percentOff: 20 }, issues: [] }]);
    // Staff pickers list the shop's variants too.
    expect((await shelfLevels({ limit: 100 })).items.map((i) => i.variantId)).toContain(s.variantId);
    expect((await staffOrderVariants()).map((v) => v.id)).toContain(s.variantId);
  });

  it("hides all five the moment visibleToShoppers is false, while the marketplace stays open", async () => {
    const s = await pilotShop();
    const session = await newCustomer();
    await addToCart(session, shop.cleanser.id, 1);
    const cart = await addToCart(session, s.variantId, 1);
    const checkout = await createOrReuseCheckout(session, { cartId: cart.id, expectedCartVersion: cart.version }, key());
    const ownLinePrice = Number(shop.cleanser.priceRwf);
    expect(await shopperView(s)).toEqual(shown(s));

    await setVisible(s.vendor.sellerId, false);
    // Save original metadata so restoring the shop reproduces shown(s) cleanly.
    const originalVariant = await db().variant.findUniqueOrThrow({ where: { id: s.variantId }, select: { sku: true, attributes: true, priceRwf: true } });
    // Rename the hidden product and change its price to verify existing carts never leak it.
    await db().product.update({ where: { id: s.productId }, data: { title: "Secret Hidden Serum", slug: "secret-hidden-serum" } });
    await db().variant.update({ where: { id: s.variantId }, data: { sku: "SECRET-HIDDEN-SKU", attributes: { shade: "Secret" }, priceRwf: 7000n } });

    expect((await currentSettings()).marketplaceEnabled).toBe(true);
    expect(await shopperView({ ...s, slug: "secret-hidden-serum" })).toEqual(HIDDEN);
    // The line added while the shop was visible is redacted and excluded from editable totals.
    const basket = await evaluateBasket(db(), cart.id, await stockScope());
    expect(basket.canCheckout).toBe(false);
    expect(basket.subtotalRwf).toBe(ownLinePrice);
    const hiddenLine = basket.lines.find((l) => l.variantId === s.variantId)!;
    expect(hiddenLine).toMatchObject({
      variantId: s.variantId,
      productSlug: "",
      sku: "",
      title: "Unavailable item",
      unitPriceRwf: 0,
      regularUnitPriceRwf: 0,
      priceVersion: 0,
      seenPriceRwf: 0,
      lineTotalRwf: 0,
      purchasable: false,
      availableQuantity: 0,
      offer: null,
      issues: ["UNAVAILABLE"],
    });
    expect(hiddenLine.attributes).toEqual({});
    const cartView = await getCartView(session);
    expect(cartView.canCheckout).toBe(false);
    expect(cartView.subtotalRwf).toBe(ownLinePrice);
    const cartHiddenLine = cartView.lines.find((l) => l.variantId === s.variantId)!;
    expect(cartHiddenLine).toMatchObject({
      productSlug: "",
      sku: "",
      title: "Unavailable item",
      unitPriceRwf: 0,
      regularUnitPriceRwf: null,
      previousUnitPriceRwf: null,
      lineTotalRwf: 0,
      availableQuantity: 0,
      issues: ["UNAVAILABLE"],
    });
    expect(cartHiddenLine.attributes).toEqual({});
    const checkoutView = await getCheckoutView(session, checkout.id);
    expect(checkoutView.productsRwf).toBe(ownLinePrice);
    expect(JSON.stringify(checkoutView)).not.toContain("Secret Hidden Serum");
    expect(JSON.stringify(checkoutView)).not.toContain("SECRET-HIDDEN-SKU");
    expect(JSON.stringify(checkoutView)).not.toContain("secret-hidden-serum");
    await expect(addToCart(await newCustomer(), s.variantId, 1)).rejects.toMatchObject({ code: "STOCK_CHANGED" });
    // Staff pickers drop the shop's variants; the shop still previews its own photo privately.
    expect((await shelfLevels({ limit: 100 })).items.map((i) => i.variantId)).not.toContain(s.variantId);
    expect((await staffOrderVariants()).map((v) => v.id)).not.toContain(s.variantId);
    const preview = await readPhoto(s, s.vendor.session);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("cache-control")).toBe("private, no-store");

    // Shopper can remove the hidden line to restore checkout for the remaining visible item.
    const removed = await removeCartLine(session, { variantId: s.variantId, expectedVersion: cartView.version }, key());
    expect(removed.canCheckout).toBe(true);
    expect(removed.lines.map((l) => l.variantId)).toEqual([shop.cleanser.id]);

    // Shown again with the flag back on (restoring original metadata), so the hidden assertions were not vacuous.
    await db().product.update({ where: { id: s.productId }, data: { title: TITLE, slug: s.slug } });
    await db().variant.update({ where: { id: s.variantId }, data: { sku: originalVariant.sku, attributes: originalVariant.attributes ?? {}, priceRwf: originalVariant.priceRwf } });
    await setVisible(s.vendor.sellerId, true);
    expect(await shopperView(s)).toEqual(shown(s));
    expect((await getCartView(session)).canCheckout).toBe(true);
  });

  it("never shows a shop that was not made visible, and needs the marketplace open as well", async () => {
    const s = await pilotShop({ visibleToShoppers: false });
    await drainJobs();
    expect(await shopperView(s)).toEqual(HIDDEN);
    expect(storage.log.filter((c) => c.op === "publish" && c.storageKey === s.storageKey)).toEqual([]);
    await setVisible(s.vendor.sellerId, true);
    expect(await shopperView(s)).toEqual(shown(s));
    // visibleToShoppers alone is not enough: closing the marketplace hides the visible shop again.
    await setMarketplaceForTests(false);
    expect(await shopperView(s)).toEqual(HIDDEN);
  });

  it("takes the public copy of the photo away once the shop is hidden", async () => {
    const s = await pilotShop();
    expect(storage.publicKeys.has(s.storageKey)).toBe(true);
    await setVisible(s.vendor.sellerId, false);
    // One photo's sync, and the per-shop batch a visibility change queues, both follow the gate.
    expect(await reconcilePublicCopy(s.storageKey)).toBe(true);
    expect(storage.publicKeys.has(s.storageKey)).toBe(false);
    await setVisible(s.vendor.sellerId, true);
    await transaction((tx) => enqueuePublicSyncBatch(tx, { kind: "SELLER", sellerId: s.vendor.sellerId }, "TEST"));
    await drainJobs();
    expect(storage.publicKeys.has(s.storageKey)).toBe(true);
    await setVisible(s.vendor.sellerId, false);
    await transaction((tx) => enqueuePublicSyncBatch(tx, { kind: "SELLER", sellerId: s.vendor.sellerId }, "TEST"));
    await drainJobs();
    expect(storage.publicKeys.has(s.storageKey)).toBe(false);
  });

  it("keeps BeautyBOX's own shop live whatever its visibleToShoppers value", async () => {
    const s = await pilotShop();
    const own = async () => ({
      product: (await getProductBySlug("test-cleanser"))?.slug ?? null,
      listed: (await listProducts({ limit: 100 })).items.map((p) => p.slug).includes("test-cleanser"),
      stock: await available(shop.cleanser.id),
      canCheckout: (await addToCart(await newCustomer(), shop.cleanser.id, 1)).canCheckout,
      picker: (await staffOrderVariants()).map((v) => v.id).includes(shop.cleanser.id),
    });
    const live = { product: "test-cleanser", listed: true, stock: 10, canCheckout: true, picker: true };
    // The column defaults to false, and BeautyBOX is live anyway.
    expect((await db().seller.findUniqueOrThrow({ where: { id: shop.seller.id } })).visibleToShoppers).toBe(false);
    expect(await own()).toEqual(live);
    await setVisible(shop.seller.id, true);
    expect(await own()).toEqual(live);
    await setVisible(shop.seller.id, false);
    await setVisible(s.vendor.sellerId, false);
    expect(await own()).toEqual(live);
    await setMarketplaceForTests(false);
    expect(await own()).toEqual(live);
  });
});

describe("multi-location stock", () => {
  it("reserves a mixed bag from each seller's own location with one lot lock in ascending id order", async () => {
    const s = await pilotShop();
    const demand: LineDemand[] = [
      { orderLineId: "own-line", variantId: shop.cleanser.id, quantity: 2 },
      { orderLineId: "shop-line", variantId: s.variantId, quantity: 3 },
    ];
    let takes: Awaited<ReturnType<typeof planTakes>> = null;
    const run = await captureSql(async () => {
      takes = await planTakes(demand);
    });
    expect(run.error).toBeUndefined();
    expect(takes).not.toBeNull();
    const lots = await db().inventoryLot.findMany({ where: { id: { in: takes!.map((t) => t.lotId) } } });
    const locationOf = (lotId: string) => lots.find((l) => l.id === lotId)!.locationId;
    const byLine = (orderLineId: string) => takes!.filter((t) => t.orderLineId === orderLineId);
    expect(byLine("own-line").reduce((n, t) => n + t.quantity, 0)).toBe(2);
    expect(byLine("own-line").every((t) => locationOf(t.lotId) === shop.location.id)).toBe(true);
    expect(byLine("shop-line")).toMatchObject([{ quantity: 3 }]);
    expect(locationOf(byLine("shop-line")[0]!.lotId)).toBe(s.vendor.locationId);
    // DR-011: every seller's lots are locked by one statement, in ascending lot id.
    const locks = run.queries.filter((q) => /FOR UPDATE/i.test(q.query));
    expect(locks).toHaveLength(1);
    expect(locks[0]!.query).toMatch(/inventory_lots/);
    expect(locks[0]!.query).toMatch(/ORDER BY l\.id\s+FOR UPDATE/i);
    // One unit too many for the shop: the whole bag is refused, never part of it.
    expect(await planTakes([demand[0]!, { ...demand[1]!, quantity: 4 }])).toBeNull();
  });

  it.each([
    ["inactive", { isActive: false }],
    ["proposed, not yet approved", { approvalState: "PROPOSED" }],
    ["demo, never approved", { approvalState: "DEMO" }],
  ] as const)("a third-party dispatch location that is %s yields no sellable stock", async (_label, change) => {
    const s = await pilotShop();
    const session = await newCustomer();
    const cart = await addToCart(session, s.variantId, 1);
    expect(await available(s.variantId)).toBe(3);

    await db().dispatchLocation.update({ where: { id: s.vendor.locationId }, data: change });

    expect(await available(s.variantId)).toBe(0);
    // The product page stays up (the shop is visible); it is simply out of stock.
    expect(await getProductBySlug(s.slug)).toMatchObject({ id: s.productId, variants: [{ id: s.variantId, isAvailable: false }] });
    expect((await listProducts({ category: CATEGORY, availableOnly: true })).items).toEqual([]);
    const basket = await evaluateBasket(db(), cart.id, await stockScope());
    expect(basket.canCheckout).toBe(false);
    expect(basket.lines).toMatchObject([{ variantId: s.variantId, availableQuantity: 0, issues: ["UNAVAILABLE"] }]);
    await expect(addToCart(await newCustomer(), s.variantId, 1)).rejects.toMatchObject({ code: "STOCK_CHANGED" });
    expect(await planTakes([{ orderLineId: "shop-line", variantId: s.variantId, quantity: 1 }])).toBeNull();

    // Positive control: the same lot is sellable again once the location is active and approved.
    await db().dispatchLocation.update({ where: { id: s.vendor.locationId }, data: { isActive: true, approvalState: "APPROVED" } });
    expect(await available(s.variantId)).toBe(3);
    expect(await planTakes([{ orderLineId: "shop-line", variantId: s.variantId, quantity: 3 }])).toMatchObject([{ quantity: 3 }]);
  });

  it("counts a shop's lots at its one active, approved location and leaves out a retired one", async () => {
    const s = await pilotShop();
    const current = await db().dispatchLocation.findUniqueOrThrow({ where: { id: s.vendor.locationId } });
    // A seller has one active location at a time (dispatch_locations_one_active_per_seller).
    const retired = await db().dispatchLocation.create({ data: {
      sellerId: s.vendor.sellerId, label: "Old branch", addressText: "Synthetic old branch", lat: current.lat, lng: current.lng,
      isActive: false, approvalState: "APPROVED", dataOrigin: "SYNTHETIC_DEMO", parcelRules: {},
    } });
    await receiveStock({
      variantId: s.variantId, isVendorManaged: true, locationId: retired.id, quantity: 7, ownership: "OWNED", supplierId: null,
      costBasisRwf: null, expiryDate: null, batchReference: "PILOT-OLD", dataOrigin: "SYNTHETIC_DEMO",
    });

    expect(await available(s.variantId)).toBe(3);
    expect((await shelfLevels({ limit: 100 })).items.find((i) => i.variantId === s.variantId)?.available).toBe(3);
    expect(await planTakes([{ orderLineId: "shop-line", variantId: s.variantId, quantity: 4 }])).toBeNull();
    // Positive control: the shop moves, and the lots at the location that is now active become the sellable ones.
    await db().dispatchLocation.update({ where: { id: current.id }, data: { isActive: false } });
    await db().dispatchLocation.update({ where: { id: retired.id }, data: { isActive: true } });
    expect(await available(s.variantId)).toBe(7);
    expect((await shelfLevels({ limit: 100 })).items.find((i) => i.variantId === s.variantId)?.available).toBe(7);
    const takes = await planTakes([{ orderLineId: "shop-line", variantId: s.variantId, quantity: 7 }]);
    expect(takes).toMatchObject([{ quantity: 7 }]);
    expect((await db().inventoryLot.findUniqueOrThrow({ where: { id: takes![0]!.lotId } })).locationId).toBe(retired.id);
  });

  it("does not sell a shop's lot from a location that belongs to another seller", async () => {
    const s = await pilotShop();
    // Another approved, visible shop with no location of its own (a seller has one active location at a time).
    const other = await db().seller.create({ data: {
      type: "THIRD_PARTY", status: "APPROVED", isActive: true, visibleToShoppers: true, name: "Other shop", slug: "other-shop",
    } });
    expect(await available(s.variantId)).toBe(3);
    // The lot trigger refuses such a lot, so the location itself is handed to the other shop here.
    await ownerQuery(`UPDATE commerce.dispatch_locations SET seller_id = $1 WHERE id = $2`, [other.id, s.vendor.locationId]);
    expect(await lotOf(s.variantId)).toMatchObject({ locationId: s.vendor.locationId, quantityOnHand: 3 });
    expect(await available(s.variantId)).toBe(0);
    expect(await planTakes([{ orderLineId: "shop-line", variantId: s.variantId, quantity: 1 }])).toBeNull();
  });

  it("reads BeautyBOX stock at the active location only, wherever the shops keep theirs", async () => {
    const s = await pilotShop();
    const branch = await db().dispatchLocation.create({ data: {
      sellerId: shop.seller.id, label: "BeautyBOX second point", addressText: "Synthetic second point", lat: shop.location.lat, lng: shop.location.lng,
      isActive: false, approvalState: "APPROVED", dataOrigin: "SYNTHETIC_DEMO", parcelRules: {},
    } });
    await receiveStock({
      variantId: shop.cleanser.id, locationId: branch.id, quantity: 9, ownership: "OWNED", supplierId: null,
      costBasisRwf: null, expiryDate: null, batchReference: "C-BRANCH", dataOrigin: "SYNTHETIC_DEMO",
    });
    // A BeautyBOX location that is not the active one adds nothing.
    expect(await available(shop.cleanser.id)).toBe(10);
    expect(await planTakes([{ orderLineId: "own-line", variantId: shop.cleanser.id, quantity: 11 }])).toBeNull();
    // Positive control: making it the active location swaps BeautyBOX's sellable stock; the shop's does not move.
    await db().dispatchLocation.update({ where: { id: shop.location.id }, data: { isActive: false } });
    await db().dispatchLocation.update({ where: { id: branch.id }, data: { isActive: true } });
    await setMarketplaceForTests(true, { activeLocationId: branch.id });
    expect(await available(shop.cleanser.id)).toBe(9);
    expect(await available(s.variantId)).toBe(3);
  });
});
