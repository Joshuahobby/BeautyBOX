import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { beforeEach, expect, it } from "vitest";
import { mediaStorage } from "@/adapters/registry";
import type { LocalMediaStorage } from "@/adapters/storage/local";
import { GET as getMedia } from "@/app/media/[...key]/route";
import { evaluateBasket } from "@/modules/cart/basket";
import { getCartView, syncCartLine } from "@/modules/cart/cart";
import { liveBundles, planBundles } from "@/modules/catalog/bundles";
import {
  availableQuantities,
  getProductBySlug,
  listCategories,
  listProducts,
  readShelfSnapshot,
  stockScope,
} from "@/modules/catalog/catalog";
import { liveOffers, livePercentSql } from "@/modules/catalog/offers";
import { Prisma } from "@/generated/prisma/client";
import { planSeasonOffers } from "@/modules/catalog/season-offers";
import { createCategory, createProduct, seedBaseConfiguration } from "@/modules/dev/fixtures";
import { reconcilePublicCopy, wantsPublic } from "@/modules/media/publication";
import { createUploadIntent, finalizeUpload, receiveUploadContent } from "@/modules/media/uploads";
import { currentSettings } from "@/modules/settings/settings";
import { db } from "@/server/db";
import { addToCart, key, newCustomer, ownerQuery, resetDatabase } from "./harness";

const slug = "third-party-cream";
const categorySlug = "vendor-shelf";
const plans = [{ name: "Other set", percentOff: 10, slugs: [slug, "vendor-oil"] }];

async function enableMarketplace() {
  const settings = await currentSettings();
  await db().settingsVersion.create({
    data: {
      ...settings,
      id: randomUUID(),
      version: settings.version + 1,
      createdAt: new Date(),
      supportContact: settings.supportContact ?? undefined,
      marketplaceEnabled: true,
      pwaCart: true,
      reason: "Test marketplace and cart sync",
    },
  });
}

async function fixture() {
  // Convert the empty shop before creating any products or lots. Both shops are visible to shoppers
  // (DR-183) and keep their stock at their own approved location, so the checks below turn on the
  // marketplace switch, seller state and moderation alone.
  const { seller, location } = await seedBaseConfiguration();
  await ownerQuery(
    `UPDATE commerce.sellers SET type = 'THIRD_PARTY', status = 'APPROVED',
      is_paused = false, visible_to_shoppers = true, slug = 'kigali-glow' WHERE id = $1`,
    [seller.id],
  );
  await db().dispatchLocation.update({ where: { id: location.id }, data: { approvalState: "APPROVED" } });
  const inactive = await db().seller.create({
    data: { name: "Inactive", slug: "inactive", type: "THIRD_PARTY", status: "APPROVED", isActive: false, visibleToShoppers: true },
  });
  const otherLocation = await db().dispatchLocation.create({
    data: { ...location, id: randomUUID(), sellerId: inactive.id, approvalState: "APPROVED", hours: undefined, parcelRules: {} },
  });
  await createCategory({ slug: categorySlug, title: "Vendor shelf" });
  async function item(name: string, sellerId = seller.id, moderationState: "APPROVED" | "PENDING_REVIEW" = "APPROVED") {
    const { product, variants } = await createProduct({
      sellerId,
      locationId: sellerId === seller.id ? location.id : otherLocation.id,
      moderationState,
      publish: moderationState === "APPROVED",
      categorySlug,
      slug: name,
      title: name,
      brand: "Test",
      description: "Fixture",
      dataOrigin: "VERIFIED",
      variants: [{ sku: name.toUpperCase(), priceRwf: 10000, lots: [{ quantity: 5, isVendorManaged: true }] }],
    });
    return { id: product.id, variantId: variants[0]!.id };
  }
  const cream = await item(slug);
  const oil = await item("vendor-oil");
  // Since M2c the database refuses a PUBLISHED third-party product that is not APPROVED (migration
  // 20261216200000, products_third_party_moderation), so this product stays a DRAFT. The "pending" assertions
  // below therefore pass on the publish state; the app-level moderation filter is covered by the parity test.
  const pending = await item("pending-cream", seller.id, "PENDING_REVIEW");
  const hidden = await item("inactive-cream", inactive.id);
  const inactiveOil = await item("inactive-oil", inactive.id);
  const startsAt = new Date(Date.now() - 60000);
  await db().offer.createMany({
    data: [cream, pending, hidden].map(({ id }) => ({
      productId: id,
      startsAt,
      endsAt: new Date(Date.now() + 86400000),
      campaign: "Test",
      percentOff: 20,
      dataOrigin: "VERIFIED" as const,
    })),
  });
  for (const { sellerId, name, items } of [
    { sellerId: seller.id, name: "Eligible pair", items: [cream, oil] },
    { sellerId: seller.id, name: "Pending pair", items: [cream, pending] },
    { sellerId: inactive.id, name: "Inactive shop pair", items: [hidden, inactiveOil] },
  ]) {
    await db().bundle.create({
      data: {
        sellerId,
        name,
        startsAt,
        percentOff: 10,
        dataOrigin: "VERIFIED",
        items: { create: items.map(({ id }, position) => ({ productId: id, position })) },
      },
    });
  }
  return { seller, cream, pending, hidden, otherLocation };
}

async function approvedPhoto(productId: string) {
  const staff = await db().staffMember.create({
    data: { authUserId: randomUUID(), email: "ops@example.test", displayName: "Operations", role: "OPERATIONS" },
  });
  const ops = { ...staff, staffId: staff.id };
  const bytes = await sharp({ create: { width: 400, height: 400, channels: 3, background: "white" } })
    .webp()
    .toBuffer();
  const { uploadId } = await createUploadIntent(
    ops,
    {
      purpose: "PRODUCT_PHOTO",
      mimeType: "image/webp",
      sizeBytes: bytes.length,
    },
    key(),
    null,
  );
  await receiveUploadContent(ops, uploadId, "image/webp", bytes);
  const { storageKey } = await finalizeUpload(ops, uploadId, "Cream", null);
  await db().productMedia.create({
    data: { productId, storageKey, alt: "Cream", width: 400, height: 400, reviewState: "APPROVED" },
  });
  const read = (preview = false) =>
    getMedia(
      new NextRequest(`${process.env.APP_ORIGIN}/media/${storageKey}`, {
        headers: preview ? { "x-test-staff": `${staff.authUserId}:aal2` } : {},
      }),
      { params: Promise.resolve({ key: storageKey.split("/") }) },
    );
  return { storageKey, read };
}

beforeEach(resetDatabase);

it("rejects a different shop's product even in an otherwise eligible bundle", async () => {
  const { seller, hidden } = await fixture();
  const bundle = await db().bundle.findFirstOrThrow({ where: { name: "Eligible pair" } });
  await expect(db().bundleItem.create({
    data: { bundleId: bundle.id, sellerId: seller.id, productId: hidden.id, position: 2 },
  })).rejects.toMatchObject({ code: "P2003" });
});

it("withholds stock counts for hidden variants even when queried directly by ID", async () => {
  const { cream, pending, hidden, otherLocation } = await fixture();
  const ids = [cream.variantId, pending.variantId, hidden.variantId];
  expect((await availableQuantities(ids)).size).toBe(0);
  await enableMarketplace();
  expect(await availableQuantities(ids)).toEqual(new Map([[cream.variantId, 5]]));
  // Each shop's stock is read at its own location, so only seller activity hides the second shop's five units.
  expect((await availableQuantities([hidden.variantId])).size).toBe(0);
  await db().seller.update({ where: { id: otherLocation.sellerId }, data: { isActive: true } });
  expect(await availableQuantities([hidden.variantId])).toEqual(new Map([[hidden.variantId, 5]]));
  expect((await liveBundles(db(), [hidden.id])).map((b) => b.name)).toEqual(["Inactive shop pair"]);
});

it("keeps third-party products off the shelf, menus, promotions and cart while disabled", async () => {
  const { cream } = await fixture();
  expect((await currentSettings()).marketplaceEnabled).toBe(false);
  expect((await listProducts({})).total).toBe(0);
  expect(await getProductBySlug(slug)).toBeNull();
  expect(await listCategories()).toEqual([]);
  expect(await readShelfSnapshot((page) => page({ terms: [], after: null, limit: 20 }))).toMatchObject({ records: [] });
  expect((await liveOffers(db(), [cream.id])).size).toBe(0);
  const percent = livePercentSql(Prisma.sql`${cream.id}::uuid`, new Date(), await currentSettings());
  expect(await db().$queryRaw`SELECT ${percent} AS discount`).toEqual([{ discount: 0 }]);
  expect(await liveBundles(db(), null)).toEqual([]);
  expect(await planBundles(plans)).toMatchObject([{ status: "NOT_FOUND", products: [{ id: null }, { id: null }] }]);
  const season = await planSeasonOffers({ "black-friday": { [slug]: 20 } }, new Date("2030-11-01T00:00:00Z"));
  expect(season).toMatchObject([{ status: "NOT_FOUND", productId: null }]);

  const session = await newCustomer();
  await expect(addToCart(session, cream.variantId, 1)).rejects.toMatchObject({ code: "STOCK_CHANGED" });
  const cart = await getCartView(session);
  await db().cartLine.create({
    data: { cartId: cart.id, variantId: cream.variantId, quantity: 1, seenPriceRwf: 10000 },
  });
  const basket = await evaluateBasket(db(), cart.id, await stockScope());
  expect(basket.canCheckout).toBe(false);
  expect(basket.lines[0]).toMatchObject({
    purchasable: false,
    availableQuantity: 0,
    offer: null,
    issues: ["UNAVAILABLE"],
  });
});

it("requires every product in an offer or bundle to pass moderation and seller checks when enabled", async () => {
  const { seller, cream, pending, hidden } = await fixture();
  await enableMarketplace();
  expect(await getProductBySlug(slug)).toMatchObject({ id: cream.id });
  expect(await getProductBySlug("pending-cream")).toBeNull();
  expect(await getProductBySlug("inactive-cream")).toBeNull();
  expect((await listProducts({ category: categorySlug, maxPriceRwf: 8000 })).items.map((p) => p.slug)).toEqual([slug]);
  expect([...(await liveOffers(db(), [cream.id, pending.id, hidden.id])).keys()]).toEqual([cream.id]);
  expect((await liveBundles(db(), [cream.id, hidden.id])).map((b) => b.name)).toEqual(["Eligible pair"]);
  expect((await planBundles(plans))[0]?.status).toBe("NEW");
  const session = await newCustomer();
  const cart = await addToCart(session, cream.variantId, 1);
  expect(cart.canCheckout).toBe(true);
  await db().seller.update({ where: { id: seller.id }, data: { isPaused: true } });
  expect(await liveBundles(db(), [cream.id])).toEqual([]);
  expect(await getProductBySlug(slug)).toBeNull();
  expect((await getCartView(session)).canCheckout).toBe(false);
  expect(
    await syncCartLine(
      session,
      {
        cartId: cart.id,
        variantId: cream.variantId,
        expectedVersion: cart.version,
        quantity: 2,
        seenPrice: 8000,
      },
      key(),
    ),
  ).toMatchObject({ review: { reason: "stock", available: 0 } });
  await db().seller.update({ where: { id: seller.id }, data: { isPaused: false, status: "SUSPENDED" } });
  expect(await getProductBySlug(slug)).toBeNull();
});

it("media-visibility-isolation keeps anonymous reads and public copies in sync while preserving staff previews", async () => {
  const { seller, cream } = await fixture();
  const { read, storageKey } = await approvedPhoto(cream.id);
  async function checkPhoto(visible: boolean) {
    expect((await read()).status).toBe(visible ? 200 : 401);
    expect(await wantsPublic(storageKey)).toBe(visible);
    expect(await reconcilePublicCopy(storageKey)).toBe(true);
    expect(await (mediaStorage() as LocalMediaStorage).isPublic(storageKey)).toBe(visible);
  }
  await checkPhoto(false);
  const preview = await read(true);
  expect(preview.status).toBe(200);
  expect(preview.headers.get("cache-control")).toBe("private, no-store");
  await enableMarketplace();
  await checkPhoto(true);
  await db().seller.update({ where: { id: seller.id }, data: { isPaused: true } });
  await checkPhoto(false);
  await db().seller.update({ where: { id: seller.id }, data: { isPaused: false, status: "SUSPENDED" } });
  await checkPhoto(false);
  await db().seller.update({ where: { id: seller.id }, data: { status: "APPROVED" } });
  await db().product.update({
    where: { id: cream.id },
    data: { moderationState: "PENDING_REVIEW", publishState: "DRAFT", publishedAt: null },
  });
  await checkPhoto(false);
  await db().product.update({
    where: { id: cream.id },
    data: { moderationState: "APPROVED", publishState: "ARCHIVED" },
  });
  await checkPhoto(false);
});
