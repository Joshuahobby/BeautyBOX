import { beforeEach, expect, it } from "vitest";
import { ProductModerationState, PublishState, SellerStatus, SellerType } from "@/generated/prisma/client";
import {
  isProductEligible,
  isPublicProduct,
  isSellerSellable,
  sellableSellerCondition,
  sellableSellerWhere,
  staffSellableVariantWhere,
  visibleProductCondition,
} from "@/modules/inventory/eligibility";
import { db } from "@/server/db";
import { resetDatabase } from "./harness";

beforeEach(resetDatabase);

type VisibilityRow = {
  sellable: boolean;
  visible: boolean;
  moderationState: ProductModerationState;
  publishState: PublishState;
};

const flags = [false, true];
// Every seller state, with the pilot switch (DR-183) both ways: 2 types x 6 statuses x 2 x 2 x 2.
const sellers = Object.values(SellerType).flatMap((type) =>
  Object.values(SellerStatus).flatMap((status) =>
    flags.flatMap((isActive) =>
      flags.flatMap((isPaused) => flags.map((visibleToShoppers) => ({ type, status, isActive, isPaused, visibleToShoppers }))),
    ),
  ),
);

it.each(flags)("matches PostgreSQL for 96 seller and 1,440 product states with marketplaceEnabled=%s", async (marketplaceEnabled) => {
  const settings = { marketplaceEnabled };
  // The product predicate looks up the seller by ID. Keep a real seller and
  // enumerate the product variants in SQL without creating a full catalogue.
  const { id } = await db().seller.create({ data: { name: "Parity shop", isActive: false } });
  expect(sellers).toHaveLength(96);
  for (const seller of sellers) {
    await db().seller.update({ where: { id }, data: seller });
    const rows = await db().$queryRaw<VisibilityRow[]>`
      SELECT (${sellableSellerCondition("shop", settings)}) AS sellable,
             (${visibleProductCondition("p", settings)}) AS visible,
             p.moderation_state AS "moderationState", p.publish_state AS "publishState"
      FROM commerce.sellers shop
      CROSS JOIN LATERAL (
        SELECT shop.id AS seller_id, 'VERIFIED'::commerce."DataOrigin" AS data_origin,
               moderation_state, publish_state
        FROM unnest(enum_range(NULL::commerce."ProductModerationState")) AS moderation_state
        CROSS JOIN unnest(enum_range(NULL::commerce."PublishState")) AS publish_state
      ) p
      WHERE shop.id = ${id}::uuid`;
    expect(rows).toHaveLength(15);
    expect(rows[0]!.sellable, JSON.stringify(seller)).toBe(isSellerSellable(seller, settings));
    for (const { visible, moderationState, publishState } of rows) {
      const product = { seller, moderationState, publishState, dataOrigin: "VERIFIED" as const };
      expect(visible, JSON.stringify(product)).toBe(isPublicProduct(product, settings));
    }
  }
});

it.each(flags)("the staff pickers' Prisma filter matches isSellerSellable for all 96 seller states with marketplaceEnabled=%s", async (marketplaceEnabled) => {
  const settings = { marketplaceEnabled };
  const { id } = await db().seller.create({ data: { name: "Parity shop", isActive: false } });
  for (const seller of sellers) {
    await db().seller.update({ where: { id }, data: seller });
    const matched = await db().seller.count({ where: { id, ...sellableSellerWhere(settings) } });
    expect(matched === 1, JSON.stringify(seller)).toBe(isSellerSellable(seller, settings));
  }
});

it.each(flags)("the staff pickers' variant filter matches isProductEligible for 96 seller and 15 product states with marketplaceEnabled=%s", async (marketplaceEnabled) => {
  const settings = { marketplaceEnabled };
  const { id: sellerId } = await db().seller.create({ data: { name: "Parity shop", isActive: false } });
  const category = await db().category.create({ data: { slug: "parity", title: "Parity" } });
  const product = await db().product.create({ data: {
    sellerId, categoryId: category.id, slug: "parity-product", brand: "Parity", title: "Parity product", description: "Synthetic.",
    dataOrigin: "VERIFIED", variants: { create: { sku: "PARITY-1", attributes: {}, priceRwf: 1_000n } },
  }, include: { variants: true } });
  const variantId = product.variants[0]!.id;
  let checked = 0;
  for (const moderationState of Object.values(ProductModerationState)) {
    for (const publishState of Object.values(PublishState)) {
      // The product changes while the seller is first-party, so the third-party moderation trigger lets
      // every state through; the seller states below then change only the seller row.
      await db().seller.update({ where: { id: sellerId }, data: { type: "FIRST_PARTY" } });
      await db().product.update({ where: { id: product.id }, data: { moderationState, publishState } });
      for (const seller of sellers) {
        await db().seller.update({ where: { id: sellerId }, data: seller });
        const matched = await db().variant.count({ where: { id: variantId, ...staffSellableVariantWhere(settings) } });
        const expected = publishState === "PUBLISHED" && isProductEligible({ seller, moderationState, publishState, dataOrigin: "VERIFIED" }, settings);
        expect(matched === 1, JSON.stringify({ seller, moderationState, publishState })).toBe(expected);
        checked++;
      }
    }
  }
  expect(checked).toBe(1440);
}, 240_000);
