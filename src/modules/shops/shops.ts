import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { ratingAverage } from "@/lib/rating";
import type { WeeklyHours } from "@/lib/weekly-hours";
import { listProducts, stockScope, type PublicProduct } from "@/modules/catalog/catalog";
import { isSellerSellable, sellableSellerWhere, visibleProductCondition } from "@/modules/inventory/eligibility";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { notFound } from "@/modules/shared/errors";
import { ALWAYS_OPEN, shopOpenStates } from "./hours";

// Public shop pages (Phase 2 M3b-2, contract CC-55).
//
// Which shops a shopper may see is decided by isSellerSellable and nothing else: BeautyBOX's own
// shop, and a marketplace shop only while the marketplace is open and the shop's own
// visibleToShoppers switch is on (DR-183). With the marketplace off no marketplace shop is ever
// listed, opened or announced as paused.
//
// Zero leak. A shop is known to shoppers by its slug and name. Nothing here selects or returns
// its id, its contacts, its tax number, its identity documents, its payout account or any other
// internal field. Shop branding (logo and banner) is stored privately and has no reviewed public
// copy yet, so its storage keys are not even selected and both links are null.

export type PublicShop = {
  slug: string;
  name: string;
  isFirstParty: boolean;
  neighborhood: string | null;
  bio: string | null;
  logoUrl: string | null;
  bannerUrl: string | null;
  /** Customers whose review counts (DR-204). 0 and null without one, and while reviews are switched off. */
  ratingCount: number;
  /** One decimal place. */
  ratingAverage: number | null;
  /** Products a shopper can see now that have at least one active option. */
  productCount: number;
  openNow: boolean;
  /** "Opens tomorrow at 08:00" while the shop is closed; null while it is open. */
  nextOpenLabel: string | null;
  hours: WeeklyHours | null;
};

export type PublicShopSummaryResult =
  | { kind: "OPEN"; shop: PublicShop }
  /** The owner paused the shop: its name and page address only. */
  | { kind: "PAUSED"; shopName: string; slug: string };

export type PublicShopResult =
  | { kind: "OPEN"; shop: PublicShop; products: PublicProduct[] }
  /** The owner paused the shop: its name and page address only. */
  | { kind: "PAUSED"; shopName: string; slug: string };

/** The pilot has a handful of shops; the list is not paged. */
const MAX_SHOPS = 200;
const MAX_SLUG_LENGTH = 120;

// What a shop page is built from, and the five fields isSellerSellable reads.
const SHOP_SELECT = {
  id: true, slug: true, name: true, type: true, status: true, isActive: true, isPaused: true, visibleToShoppers: true,
  neighborhood: true, bio: true, shopRatingSum: true, shopRatingCount: true,
} satisfies Prisma.SellerSelect;
type ShopRow = Prisma.SellerGetPayload<{ select: typeof SHOP_SELECT }>;

async function shopViews(rows: readonly ShopRow[], scope: Awaited<ReturnType<typeof stockScope>>): Promise<PublicShop[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const counts = await db().$queryRaw<{ seller_id: string; products: bigint }[]>`
    SELECT p.seller_id, COUNT(*) AS products
      FROM commerce.products p
     WHERE p.seller_id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
       AND ${visibleProductCondition("p", scope)}
       AND EXISTS (SELECT 1 FROM commerce.variants v WHERE v.product_id = p.id AND v.is_active)
     GROUP BY p.seller_id`;
  const productCount = new Map(counts.map((row) => [row.seller_id, Number(row.products)]));
  const open = await shopOpenStates(db(), rows.filter((row) => row.type === "THIRD_PARTY").map((row) => row.id), now());
  return rows.map((row) => {
    const state = row.type === "THIRD_PARTY" ? (open.get(row.id) ?? ALWAYS_OPEN) : ALWAYS_OPEN;
    return {
      slug: row.slug!,
      name: row.name,
      isFirstParty: row.type === "FIRST_PARTY",
      neighborhood: row.neighborhood,
      bio: row.bio,
      logoUrl: null,
      bannerUrl: null,
      ratingCount: scope.reviewsEnabled ? row.shopRatingCount : 0,
      ratingAverage: scope.reviewsEnabled ? ratingAverage(row.shopRatingSum, row.shopRatingCount) : null,
      productCount: productCount.get(row.id) ?? 0,
      openNow: state.openNow,
      nextOpenLabel: state.nextOpenLabel,
      hours: state.hours,
    };
  });
}

/** The shops a shopper may open: BeautyBOX's own first, then the others by name. A shop without a slug has no page. */
export async function listPublicShops(): Promise<PublicShop[]> {
  const scope = await stockScope();
  const rows = await db().seller.findMany({
    where: { ...sellableSellerWhere(scope), slug: { not: null } },
    select: SHOP_SELECT,
    // FIRST_PARTY precedes THIRD_PARTY in SellerType, keeping BeautyBOX inside the slice before JS sort.
    orderBy: [{ type: "asc" }, { name: "asc" }, { id: "asc" }],
    take: MAX_SHOPS,
  });
  // Checked again on the loaded rows by the rule itself, not only by its Prisma twin.
  const sellable = rows.filter((row) => isSellerSellable(row, scope));
  const shops = await shopViews(sellable, scope);
  return shops.sort((a, b) => Number(b.isFirstParty) - Number(a.isFirstParty) || a.name.localeCompare(b.name, "en") || a.slug.localeCompare(b.slug, "en"));
}

/**
 * One shop's summary by its slug (without loading its products), or the fact that its owner has
 * paused it. Everything else is NOT_FOUND, with no difference between a hidden shop, a suspended
 * one and a slug nobody has.
 */
export async function getPublicShopSummary(slug: string): Promise<PublicShopSummaryResult> {
  if (slug.length === 0 || slug.length > MAX_SLUG_LENGTH) throw notFound();
  const scope = await stockScope();
  const row = await db().seller.findUnique({ where: { slug }, select: SHOP_SELECT });
  if (!row || row.slug === null) throw notFound();
  if (isSellerSellable(row, scope)) {
    const [shop] = await shopViews([row], scope);
    return { kind: "OPEN", shop: shop! };
  }
  // Paused is announced only for a shop that would otherwise be open to shoppers.
  const pausedByOwner =
    scope.marketplaceEnabled && row.type === "THIRD_PARTY" && row.visibleToShoppers && row.status === "APPROVED" && row.isActive && row.isPaused;
  if (pausedByOwner) return { kind: "PAUSED", shopName: row.name, slug: row.slug };
  throw notFound();
}

/**
 * Whether /shops/<slug> would show a page: an open marketplace shop or one its owner has paused,
 * and false whenever the marketplace is off (matching src/app/(shop)/shops/[slug]/page.tsx,
 * DR-189). Reads only minimal seller visibility fields, never product counts or opening hours.
 */
export async function isPublicShopSlug(slug: string): Promise<boolean> {
  if (slug.length === 0 || slug.length > MAX_SLUG_LENGTH) return false;
  const { marketplaceEnabled } = await currentSettings();
  if (!marketplaceEnabled) return false;
  const row = await db().seller.findUnique({
    where: { slug },
    select: { slug: true, type: true, status: true, isActive: true, isPaused: true, visibleToShoppers: true },
  });
  if (!row || row.slug === null) return false;
  if (isSellerSellable(row, { marketplaceEnabled: true })) return true;
  return row.type === "THIRD_PARTY" && row.visibleToShoppers && row.status === "APPROVED" && row.isActive && row.isPaused;
}

/**
 * One shop page by its slug: the shop and the first page of its products, or the fact that its
 * owner has paused it. Everything else is NOT_FOUND, with no difference between a hidden shop, a
 * suspended one and a slug nobody has.
 */
export async function getPublicShop(slug: string): Promise<PublicShopResult> {
  const summary = await getPublicShopSummary(slug);
  if (summary.kind === "PAUSED") return summary;
  return { kind: "OPEN", shop: summary.shop, products: (await listProducts({ shop: summary.shop.slug })).items };
}
