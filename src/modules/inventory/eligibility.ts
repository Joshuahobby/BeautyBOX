import "server-only";
import { Prisma, type ProductModerationState, type SellerStatus, type SellerType } from "@/generated/prisma/client";
import { serverEnv } from "@/server/env";

// One definition of "sellable stock" shared by availability reads and reservation
// locks (handoff Data-and-State-Model "Stock invariant"): active, reviewed,
// unexpired lots at the dispatch point of the seller whose product they hold (DR-183):
// - BeautyBOX's own (first-party) lots at the active BeautyBOX location, scope.locationId
//   (settings.activeLocationId);
// - a third-party shop's lots at a dispatch location that shop owns, while that location
//   is active and approved.
// Demo lots are never sellable where the demo catalog is hidden (always in production).
// This is about the lot and where it sits only. Whether shoppers may see the seller at all
// is isSellerSellable below; every shopper read applies both.

/** `locationId` is the active BeautyBOX location; it does not bound third-party stock. */
export type StockScope = { locationId: string; todayKigali: string };

/**
 * SQL condition on an inventory_lots row (`alias`). The seller is found through the lot's own
 * variant, so callers need no join of their own. The lot_* aliases are internal to the subquery.
 * Every reference to the lot row sits in the subquery's WHERE clause (none in a JOIN ... ON), so
 * PostgreSQL plans it as a semi-join instead of running the subquery once per lot.
 */
export function sellableLotCondition(alias: string, scope: StockScope): Prisma.Sql {
  const l = Prisma.raw(alias);
  const demoClause = serverEnv().DEMO_CATALOG_VISIBLE ? Prisma.empty : Prisma.sql`AND ${l}.data_origin = 'VERIFIED'`;
  return Prisma.sql`${l}.is_active
    AND ${l}.review_state = 'VERIFIED'
    AND (${l}.expiry_date IS NULL OR ${l}.expiry_date > ${scope.todayKigali}::date)
    ${demoClause}
    AND EXISTS (
      SELECT 1
        FROM commerce.variants lot_v
        JOIN commerce.products lot_p ON lot_p.id = lot_v.product_id
        JOIN commerce.sellers lot_s ON lot_s.id = lot_p.seller_id
        CROSS JOIN commerce.dispatch_locations lot_d
       WHERE lot_v.id = ${l}.variant_id
         AND lot_d.id = ${l}.location_id
         AND CASE WHEN lot_s.type = 'THIRD_PARTY'
                  THEN lot_d.seller_id = lot_p.seller_id AND lot_d.is_active = true AND lot_d.approval_state = 'APPROVED'
                  ELSE ${l}.location_id = ${scope.locationId}::uuid END)`;
}

export type SellerVisibilitySubject = {
  type: SellerType;
  status: SellerStatus;
  isActive: boolean;
  isPaused: boolean;
  /** The pilot switch (DR-183). Only read for a third-party shop. */
  visibleToShoppers: boolean;
};
export type MarketplaceVisibilitySettings = { marketplaceEnabled: boolean };

/**
 * Whether shoppers may see and buy from this seller. A third-party shop needs the marketplace open
 * and its own visibleToShoppers switch on; BeautyBOX's own shop needs neither (DR-183).
 */
export function isSellerSellable(seller: SellerVisibilitySubject, settings: MarketplaceVisibilitySettings): boolean {
  return (
    seller.isActive &&
    !seller.isPaused &&
    seller.status === "APPROVED" &&
    (seller.type === "FIRST_PARTY" ||
      (seller.type === "THIRD_PARTY" && settings.marketplaceEnabled && seller.visibleToShoppers === true))
  );
}

/** Moderation states a shopper may see: first-party records and approved third-party ones. */
const VISIBLE_MODERATION_STATES = ["NOT_REQUIRED", "APPROVED"] as const satisfies readonly ProductModerationState[];

// The same list as SQL literals, so the storefront query keeps the plan of a constant list. The values are
// the enum constants above, never input.
const VISIBLE_MODERATION_SQL = Prisma.raw(VISIBLE_MODERATION_STATES.map((state) => `'${state}'`).join(", "));

export function isProductModerationVisible(state: ProductModerationState): boolean {
  return (VISIBLE_MODERATION_STATES as readonly ProductModerationState[]).includes(state);
}

// Only load the seller fields needed for visibility, including on bulk promotion reads.
export const productVisibilitySelect = {
  publishState: true,
  dataOrigin: true,
  moderationState: true,
  seller: { select: { type: true, status: true, isActive: true, isPaused: true, visibleToShoppers: true } },
} satisfies Prisma.ProductSelect;

type VisibilityProduct = Prisma.ProductGetPayload<{ select: typeof productVisibilitySelect }>;

export function isProductEligible(product: VisibilityProduct, settings: MarketplaceVisibilitySettings): boolean {
  return isSellerSellable(product.seller, settings) && isProductModerationVisible(product.moderationState);
}

export function isPublicProduct(product: VisibilityProduct, settings: MarketplaceVisibilitySettings): boolean {
  return (
    product.publishState === "PUBLISHED" &&
    isProductEligible(product, settings) &&
    (product.dataOrigin === "VERIFIED" || serverEnv().DEMO_CATALOG_VISIBLE)
  );
}

/** SQL twin of isSellerSellable. Aliases are internal SQL identifiers. */
export function sellableSellerCondition(alias: string, settings: MarketplaceVisibilitySettings): Prisma.Sql {
  const s = Prisma.raw(alias);
  return Prisma.sql`${s}.is_active = true AND ${s}.is_paused = false AND ${s}.status = 'APPROVED'
    AND (${s}.type = 'FIRST_PARTY'
         OR (${s}.type = 'THIRD_PARTY' AND ${settings.marketplaceEnabled} AND ${s}.visible_to_shoppers = true))`;
}

/** SQL twin of isPublicProduct. */
export function visibleProductCondition(alias: string, settings: MarketplaceVisibilitySettings): Prisma.Sql {
  const p = Prisma.raw(alias);
  const demoClause = serverEnv().DEMO_CATALOG_VISIBLE ? Prisma.empty : Prisma.sql`AND ${p}.data_origin = 'VERIFIED'`;
  return Prisma.sql`${p}.publish_state = 'PUBLISHED' ${demoClause}
    AND ${p}.moderation_state IN (${VISIBLE_MODERATION_SQL})
    AND EXISTS (SELECT 1 FROM commerce.sellers s
                 WHERE s.id = ${p}.seller_id AND ${sellableSellerCondition("s", settings)})`;
}

/** Prisma twin of isSellerSellable. */
export function sellableSellerWhere(settings: MarketplaceVisibilitySettings): Prisma.SellerWhereInput {
  return {
    isActive: true,
    isPaused: false,
    status: "APPROVED",
    ...(settings.marketplaceEnabled
      ? { OR: [{ type: "FIRST_PARTY" }, { type: "THIRD_PARTY", visibleToShoppers: true }] }
      : { type: "FIRST_PARTY" }),
  };
}

/**
 * Variants staff may pick for the shelf levels and a new staff order: active variants of published
 * products that pass the same seller and moderation checks as the storefront (isProductEligible), so a
 * blocked or not-yet-visible third-party shop's goods, or any third-party goods while the marketplace is off,
 * are not offered.
 */
export function staffSellableVariantWhere(settings: MarketplaceVisibilitySettings): Prisma.VariantWhereInput {
  return {
    isActive: true,
    product: {
      publishState: "PUBLISHED",
      moderationState: { in: [...VISIBLE_MODERATION_STATES] },
      seller: sellableSellerWhere(settings),
    },
  };
}
