import "server-only";
import { Prisma, type ProductModerationState, type SellerStatus, type SellerType } from "@/generated/prisma/client";
import { serverEnv } from "@/server/env";

// One definition of "sellable stock" shared by availability reads and reservation
// locks (handoff Data-and-State-Model "Stock invariant"): active, reviewed,
// unexpired lots at the approved active BeautyBOX location. Demo lots are never
// sellable where the demo catalog is hidden (always in production).

export type StockScope = { locationId: string; todayKigali: string };

export function sellableLotCondition(alias: string, scope: StockScope): Prisma.Sql {
  const l = Prisma.raw(alias);
  const demoClause = serverEnv().DEMO_CATALOG_VISIBLE ? Prisma.empty : Prisma.sql`AND ${l}.data_origin = 'VERIFIED'`;
  return Prisma.sql`${l}.is_active
    AND ${l}.review_state = 'VERIFIED'
    AND ${l}.location_id = ${scope.locationId}::uuid
    AND (${l}.expiry_date IS NULL OR ${l}.expiry_date > ${scope.todayKigali}::date)
    ${demoClause}`;
}

export type SellerVisibilitySubject = {
  type: SellerType;
  status: SellerStatus;
  isActive: boolean;
  isPaused: boolean;
};
export type MarketplaceVisibilitySettings = { marketplaceEnabled: boolean };

export function isSellerSellable(seller: SellerVisibilitySubject, settings: MarketplaceVisibilitySettings): boolean {
  return (
    seller.isActive &&
    !seller.isPaused &&
    seller.status === "APPROVED" &&
    (seller.type === "FIRST_PARTY" || (seller.type === "THIRD_PARTY" && settings.marketplaceEnabled))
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
  seller: { select: { type: true, status: true, isActive: true, isPaused: true } },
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
    AND (${s}.type = 'FIRST_PARTY' OR (${s}.type = 'THIRD_PARTY' AND ${settings.marketplaceEnabled}))`;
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
    type: settings.marketplaceEnabled ? { in: ["FIRST_PARTY", "THIRD_PARTY"] } : "FIRST_PARTY",
  };
}

/**
 * Variants staff may pick for the shelf levels and a new staff order: active variants of published
 * products that pass the same seller and moderation checks as the storefront (isProductEligible), so a
 * blocked third-party shop's goods, or any third-party goods while the marketplace is off, are not offered.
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
