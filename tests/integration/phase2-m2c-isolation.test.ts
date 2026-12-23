import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAdaptersForTests } from "@/adapters/registry";
import { GET as getMedia } from "@/app/media/[...key]/route";
import { GET as getCatalogProduct } from "@/app/api/v1/catalog/products/[slug]/route";
import { POST as postOffer } from "@/app/api/v1/vendor/promotions/offers/route";
import { POST as postBundle } from "@/app/api/v1/vendor/promotions/bundles/route";
import { liveBundles } from "@/modules/catalog/bundles";
import { evaluateBasket } from "@/modules/cart/basket";
import { getCartView } from "@/modules/cart/cart";
import { getProductBySlug, listCategories, listProducts, stockScope } from "@/modules/catalog/catalog";
import { liveOffers } from "@/modules/catalog/offers";
import { createCategory } from "@/modules/dev/fixtures";
import { enqueuePublicSyncBatch } from "@/modules/media/publication";
import { liveKnowledgeFacts, searchShelf } from "@/modules/neza/service";
import { now } from "@/modules/shared/clock";
import { shelfLevels, staffOrderVariants } from "@/modules/staff/overview";
import { db, transaction } from "@/server/db";
import { addToCart, drainJobs, newCustomer, resetDatabase, seedShop, type Shop } from "./harness";
import {
  approveProduct, approvedVendor, installFakeStorage, params, setMarketplaceForTests, submitVendorProduct, uploadVendorPhoto,
  vendorRequest, vendorStockProduct,
} from "./vendor-helpers";

// Release gate (Phase 2 M2c, Task 8): while marketplaceEnabled = false, a third-party shop's approved,
// published, photographed and stocked product, its live offer and its same-shop bundle are absent from
// every shopper surface, from the staff pickers and from the public bucket. Each test then sets the flag
// to true straight in the database (updateSettings refuses to, CC-50) and shows the very same rows appear,
// so no assertion can pass vacuously. The shop is visible to shoppers (DR-183), so the flag is the only
// thing in the way. The BeautyBOX shop's own products stay listed throughout.
// Synthetic data only; an in-memory fake stands in for the public bucket (no real storage, no network).

let shop: Shop;
let storage: ReturnType<typeof installFakeStorage>;
type Vendor = Awaited<ReturnType<typeof approvedVendor>>;

const TITLE = "Isolation Glow Cream";
const CATEGORY = "vendor-shelf";
const marketplaceOn = () => setMarketplaceForTests(true);
const marketplaceOff = () => setMarketplaceForTests(false);

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  await createCategory({ slug: CATEGORY, title: "Vendor shelf" });
  storage = installFakeStorage();
});
afterEach(() => setAdaptersForTests({}));

const dates = () => ({ startsAt: now().toISOString(), endsAt: new Date(+now() + 86_400_000).toISOString() });

async function vendorPost(vendor: Vendor, route: typeof postOffer, path: string, body: unknown) {
  const response = await route(vendorRequest(vendor.session, "POST", `/api/v1/vendor/promotions/${path}`, body), params({}));
  expect(response.status, path).toBe(201);
  return (await response.json()) as { id: string };
}

/**
 * A third-party shop with everything a shopper could see: a product the shop submitted with its own
 * photo and stock, approved by staff (and so published), a second approved product, a live 20% offer
 * and a same-shop bundle of the two. The shop is visible to shoppers and its stock sits at its own
 * approved location (DR-183), so the marketplace flag is the only difference between the two runs.
 */
async function thirdPartyShelf(opts: { marketplaceEnabled?: boolean } = {}) {
  const vendor = await approvedVendor();
  await db().seller.update({ where: { id: vendor.sellerId }, data: { visibleToShoppers: true } });
  await setMarketplaceForTests(opts.marketplaceEnabled ?? false);
  const photoUploadId = await uploadVendorPhoto(vendor);
  const productId = await submitVendorProduct(vendor, [photoUploadId], { title: TITLE, categorySlug: CATEGORY });
  await approveProduct(productId);
  const product = await db().product.findUniqueOrThrow({ where: { id: productId }, include: { variants: true, media: true } });
  const second = await vendorStockProduct(vendor, 4);
  const offer = await vendorPost(vendor, postOffer, "offers", { productId, percentOff: 20, ...dates() });
  const bundle = await vendorPost(vendor, postBundle, "bundles", {
    name: "Isolation pair", productIds: [productId, second.productId], percentOff: 15, ...dates(),
  });
  // The fixture is what the release gate describes: approved, published, photographed, stocked, promoted.
  expect(product).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED" });
  expect(product.media).toMatchObject([{ reviewState: "APPROVED" }]);
  expect(await db().inventoryLot.findMany({ where: { variantId: product.variants[0]!.id } })).toMatchObject([
    { isVendorManaged: true, locationId: vendor.locationId, quantityOnHand: 3, supplierId: null },
  ]);
  expect(await db().offer.findUniqueOrThrow({ where: { id: offer.id } })).toMatchObject({ productId, createdByMembershipId: vendor.membershipId, endedAt: null });
  expect(await db().bundle.findUniqueOrThrow({ where: { id: bundle.id } })).toMatchObject({ sellerId: vendor.sellerId, endedAt: null });
  return {
    vendor,
    productId,
    slug: product.slug,
    variantId: product.variants[0]!.id,
    second,
    storageKey: product.media[0]!.storageKey,
    offerId: offer.id,
    bundleId: bundle.id,
  };
}

type Shelf = Awaited<ReturnType<typeof thirdPartyShelf>>;
const thirdPartyVariants = (s: Shelf) => [s.variantId, s.second.variantId];

describe("listProducts (the storefront shelf)", () => {
  it("leaves out the third-party product while the marketplace is off", async () => {
    const s = await thirdPartyShelf();
    const slugs = async () => (await listProducts({ limit: 100 })).items.map((p) => p.slug);
    expect(await slugs()).toContain("test-cleanser");
    expect(await slugs()).not.toContain(s.slug);
    expect((await listProducts({ category: CATEGORY })).total).toBe(0);
    await marketplaceOn();
    expect(await slugs()).toContain(s.slug);
    expect((await listProducts({ category: CATEGORY })).items).toMatchObject([{ id: s.productId, offer: { percentOff: 20 } }]);
  });
});

describe("listCategories (shop menus)", () => {
  it("does not list a category that holds only third-party products while the marketplace is off", async () => {
    await thirdPartyShelf();
    const categories = async () => (await listCategories()).map((c) => c.slug);
    expect(await categories()).toContain("skincare");
    expect(await categories()).not.toContain(CATEGORY);
    await marketplaceOn();
    expect(await categories()).toContain(CATEGORY);
  });
});

describe("the product page", () => {
  it("is not found while the marketplace is off", async () => {
    const s = await thirdPartyShelf();
    const page = () => getCatalogProduct(new NextRequest(`${process.env.APP_ORIGIN}/api/v1/catalog/products/${s.slug}`), params({ slug: s.slug }));
    expect((await page()).status).toBe(404);
    expect(await getProductBySlug(s.slug)).toBeNull();
    await marketplaceOn();
    expect((await page()).status).toBe(200);
    expect(await getProductBySlug(s.slug)).toMatchObject({ id: s.productId });
  });
});

describe("cart add", () => {
  it("is refused while the marketplace is off", async () => {
    const s = await thirdPartyShelf();
    const session = await newCustomer();
    await expect(addToCart(session, s.variantId, 1)).rejects.toMatchObject({ code: "STOCK_CHANGED" });
    await marketplaceOn();
    expect(await addToCart(session, s.variantId, 1)).toMatchObject({ canCheckout: true });
  });
});

describe("a basket line added before the marketplace closes", () => {
  it("cannot be checked out once the marketplace is off, and can be while it is open", async () => {
    const s = await thirdPartyShelf({ marketplaceEnabled: true });
    const session = await newCustomer();
    // Positive control: with the marketplace open the line is added and can be checked out.
    const cart = await addToCart(session, s.variantId, 1);
    expect(cart).toMatchObject({ canCheckout: true });
    expect((await evaluateBasket(db(), cart.id, await stockScope())).lines).toMatchObject([{ variantId: s.variantId, purchasable: true }]);
    await marketplaceOff();
    const closed = await evaluateBasket(db(), cart.id, await stockScope());
    expect(closed.canCheckout).toBe(false);
    expect(closed.lines).toMatchObject([{ variantId: s.variantId, purchasable: false, offer: null }]);
    expect((await getCartView(session)).canCheckout).toBe(false);
  });
});

describe("live offers", () => {
  it("does not apply the shop's offer while the marketplace is off", async () => {
    const s = await thirdPartyShelf();
    expect((await liveOffers(db(), [s.productId])).size).toBe(0);
    await marketplaceOn();
    expect((await liveOffers(db(), [s.productId])).get(s.productId)).toMatchObject({ percentOff: 20 });
  });
});

describe("live bundles", () => {
  it("does not offer the shop's same-shop bundle while the marketplace is off", async () => {
    const s = await thirdPartyShelf();
    expect(await liveBundles(db(), null)).toEqual([]);
    expect(await liveBundles(db(), [s.productId])).toEqual([]);
    await marketplaceOn();
    expect((await liveBundles(db(), null)).map((b) => b.id)).toEqual([s.bundleId]);
    expect((await liveBundles(db(), [s.productId])).map((b) => b.id)).toEqual([s.bundleId]);
  });
});

describe("Neza product search", () => {
  it("never finds or names the third-party product while the marketplace is off", async () => {
    const s = await thirdPartyShelf();
    // The shop facts Neza is given name the shop's categories.
    const nezaCategories = async () => ((await liveKnowledgeFacts()).categories ?? []).map((c) => c.slug);
    expect(await searchShelf({ query: "isolation" })).toEqual([]);
    expect(await searchShelf({ category: CATEGORY })).toEqual([]);
    expect(await nezaCategories()).toContain("skincare");
    expect(await nezaCategories()).not.toContain(CATEGORY);
    await marketplaceOn();
    expect(await searchShelf({ query: "isolation" })).toMatchObject([{ productId: s.productId, title: TITLE }]);
    expect(await searchShelf({ category: CATEGORY })).toMatchObject([{ productId: s.productId }]);
    expect(await nezaCategories()).toContain(CATEGORY);
  });
});

describe("staff shelf levels", () => {
  it("shelf levels exclude third-party variants while the marketplace is off", async () => {
    const s = await thirdPartyShelf();
    const listed = async () => (await shelfLevels({ limit: 100 })).items.map((i) => i.variantId);
    expect(await listed()).toContain(shop.cleanser.id);
    for (const id of thirdPartyVariants(s)) expect(await listed()).not.toContain(id);
    await marketplaceOn();
    for (const id of thirdPartyVariants(s)) expect(await listed()).toContain(id);
  });
});

describe("staff new-order picker", () => {
  it("the staff new-order picker excludes them", async () => {
    const s = await thirdPartyShelf();
    const listed = async () => (await staffOrderVariants()).map((v) => v.id);
    expect(await listed()).toContain(shop.cleanser.id);
    for (const id of thirdPartyVariants(s)) expect(await listed()).not.toContain(id);
    await marketplaceOn();
    for (const id of thirdPartyVariants(s)) expect(await listed()).toContain(id);
  });
});

describe("/media/<key>", () => {
  it("is not found for an anonymous request while the marketplace is off, and still previews for the owner", async () => {
    const s = await thirdPartyShelf();
    const read = (session?: string) =>
      getMedia(
        new NextRequest(`${process.env.APP_ORIGIN}/media/${s.storageKey}`, { headers: session ? { "x-test-vendor": session } : {} }),
        params({ key: s.storageKey.split("/") }),
      );
    expect((await read()).status).toBe(404);
    const preview = await read(s.vendor.session);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("cache-control")).toBe("private, no-store");
    // Another shop cannot preview it either.
    expect((await read((await approvedVendor()).session)).status).toBe(404);
    await marketplaceOn();
    const shown = await read();
    expect(shown.status).toBe(200);
    expect(shown.headers.get("cache-control")).toMatch(/^public, max-age=/);
  });
});

describe("public copies (the CDN)", () => {
  const publishes = (storageKey: string) => storage.log.filter((c) => c.op === "publish" && c.storageKey === storageKey).length;
  const runMarketplaceSync = async () => {
    // What the settings switch queues when the flag moves (src/modules/settings/admin.ts).
    await transaction((tx) => enqueuePublicSyncBatch(tx, { kind: "MARKETPLACE" }, "TEST"));
    await drainJobs();
  };

  it("never publishes the photo while the marketplace is off, and withdraws a copy that existed", async () => {
    const s = await thirdPartyShelf();
    await drainJobs();
    await runMarketplaceSync();
    expect(publishes(s.storageKey)).toBe(0);
    expect(storage.publicKeys.has(s.storageKey)).toBe(false);

    // Positive control: the same photo is published once the flag is on.
    await marketplaceOn();
    await runMarketplaceSync();
    expect(publishes(s.storageKey)).toBeGreaterThan(0);
    expect(storage.publicKeys.has(s.storageKey)).toBe(true);

    // Closing the marketplace again takes the existing public copy away, and never publishes it.
    await marketplaceOff();
    const before = storage.log.length;
    await runMarketplaceSync();
    const after = storage.log.slice(before).filter((c) => c.storageKey === s.storageKey);
    expect(after.map((c) => c.op)).toContain("unpublish");
    expect(after.map((c) => c.op)).not.toContain("publish");
    expect(storage.publicKeys.has(s.storageKey)).toBe(false);
  });
});

describe("a third-party approval while the marketplace is off (DR-041 carried item)", () => {
  it("publishes nothing public: no public copy is made and no shopper surface shows the product", async () => {
    const s = await thirdPartyShelf();
    await drainJobs();
    expect(publishes()).toEqual([]);
    expect(storage.publicKeys.size).toBe(0);
    expect(await getProductBySlug(s.slug)).toBeNull();
    expect((await listProducts({ category: CATEGORY })).total).toBe(0);
    expect(await searchShelf({ query: "isolation" })).toEqual([]);
  });

  it("positive control: the same approval with the marketplace on publishes the photo and shows the product", async () => {
    const s = await thirdPartyShelf({ marketplaceEnabled: true });
    expect(publishes()).toContain(s.storageKey);
    expect(storage.publicKeys.has(s.storageKey)).toBe(true);
    expect(await getProductBySlug(s.slug)).toMatchObject({ id: s.productId });
    expect(await searchShelf({ query: "isolation" })).toMatchObject([{ productId: s.productId }]);
  });

  function publishes() {
    return storage.log.filter((c) => c.op === "publish").map((c) => c.storageKey);
  }
});
