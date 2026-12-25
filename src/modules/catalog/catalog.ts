import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { db, transaction, type Db, type Tx } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { toRwf } from "@/modules/shared/money";
import { DomainError } from "@/modules/shared/errors";
import { currentSettings, kigaliToday } from "@/modules/settings/settings";
import {
  isPublicProduct,
  productVisibilitySelect,
  sellableLotCondition,
  sellableSellerCondition,
  visibleProductCondition,
  type StockScope,
  type MarketplaceVisibilitySettings,
} from "@/modules/inventory/eligibility";
import { mediaUrl } from "./media";
import { liveOffers, livePercentSql, offerPriceSql } from "./offers";
import { offerUnitPrice } from "@/lib/offer-price";
import { ratingAverage } from "@/lib/rating";

// Public catalog reads (FSD CAT-01..04). Only published, visible products; prices
// and availability are discovery snapshots. Every cart/checkout write revalidates.

export type PublicVariant = {
  id: string;
  sku: string;
  attributes: Record<string, string>;
  /** What the shopper pays now: the live offer price when there is one (DR-073). */
  priceRwf: number;
  /** The regular price when a live offer lowers it, else null. */
  regularPriceRwf: number | null;
  isAvailable: boolean;
  imageUrl: string | null;
};

export type PublicProduct = {
  id: string;
  slug: string;
  title: string;
  brand: string;
  categorySlug: string;
  categoryTitle: string;
  description: string;
  packSize: string | null;
  optionLabel: string | null;
  isDemo: boolean;
  images: { url: string; alt: string }[];
  variants: PublicVariant[];
  /** The live offer on this product (all its variants), if any (DR-073). */
  offer: { percentOff: number; campaign: string; endsAt: string } | null;
  /** Who sells it (M3b-2). `slug` is the shop page's address, or null when the seller has no shop page. */
  seller?: { name: string; slug: string | null; isFirstParty: boolean };
  /** Customers whose review counts (DR-204). 0 and null without one, and while reviews are switched off. */
  ratingCount: number;
  /** One decimal place. */
  ratingAverage: number | null;
};

export type PublicCategory = {
  id: string;
  slug: string;
  title: string;
  parentId: string | null;
};

export type ProductSort = "RELEVANCE" | "PRICE_ASC" | "PRICE_DESC" | "NEWEST";

export type ProductQuery = {
  q?: string;
  category?: string;
  brand?: string;
  /** One shop's products, by the shop's slug (M3b-2). A shop shoppers cannot see has none. */
  shop?: string;
  minPriceRwf?: number;
  maxPriceRwf?: number;
  availableOnly?: boolean;
  // Internal merchandising filter; not a public catalog API query parameter.
  standardDeliveryOnly?: boolean;
  sort?: ProductSort;
  limit?: number;
  cursor?: string | null;
};

export const DEFAULT_PAGE_SIZE = 24;

type CatalogScope = StockScope & MarketplaceVisibilitySettings & { reviewsEnabled: boolean };

export async function stockScope(client: Db | Tx = db(), at = now()): Promise<CatalogScope> {
  const settings = await currentSettings(client);
  return {
    marketplaceEnabled: settings.marketplaceEnabled,
    reviewsEnabled: settings.reviewsEnabled,
    locationId: settings.activeLocationId,
    todayKigali: kigaliToday(at),
  };
}

function decodeCursor(cursor: string | null | undefined): number {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as { o?: unknown };
    if (
      typeof parsed.o === "number" &&
      Number.isSafeInteger(parsed.o) &&
      parsed.o >= 0 &&
      parsed.o <= 100_000
    ) {
      return parsed.o;
    }
  } catch {
    // fall through
  }
  throw new DomainError("VALIDATION_ERROR", "Invalid page cursor.", {
    httpStatus: 400,
  });
}

const encodeCursor = (offset: number) =>
  Buffer.from(JSON.stringify({ o: offset })).toString("base64url");

function escapeLike(text: string) {
  return text.replace(/[\\%_]/g, (m) => `\\${m}`);
}

const SEARCH_SYNONYMS: Record<string, readonly string[]> = {
  amavuta: ["oil", "lotion", "cream", "butter", "body"],
  huile: ["oil", "lotion", "cream", "butter", "body"],
  isabune: ["soap", "wash", "shower", "cleanser"],
  savon: ["soap", "wash", "shower", "cleanser"],
  iminwa: ["lip", "lipstick"],
  levres: ["lip", "lipstick"],
  "lèvres": ["lip", "lipstick"],
  "rouge a levres": ["lip", "lipstick"],
  "rouge à lèvres": ["lip", "lipstick"],
  isura: ["face", "skin", "facial", "cleanser", "serum"],
  visage: ["face", "skin", "facial", "cleanser", "serum"],
  amaso: ["eye", "liner", "mascara", "brow", "makeup"],
  yeux: ["eye", "liner", "mascara", "brow", "makeup"],
  maquillage: ["eye", "liner", "mascara", "brow", "makeup"],
  imisatsi: ["hair", "braid", "shampoo", "conditioner"],
  cheveux: ["hair", "braid", "shampoo", "conditioner"],
  impumuro: ["fragrance", "perfume", "deodorant", "antiperspirant", "roll on"],
  parfum: ["fragrance", "perfume", "deodorant", "antiperspirant", "roll on"],
  deodorant: ["fragrance", "perfume", "deodorant", "antiperspirant", "roll on"],
  "déodorant": ["fragrance", "perfume", "deodorant", "antiperspirant", "roll on"],
  brosse: ["brush", "sponge", "tool"],
  pinceau: ["brush", "sponge", "tool"],
};

export function searchTermsForQuery(rawQuery: string): string[] {
  const q = rawQuery.trim().toLowerCase().slice(0, 100);
  if (!q) return [];
  const terms = new Set<string>([q]);
  const direct = SEARCH_SYNONYMS[q];
  if (direct) {
    for (const s of direct) terms.add(s);
  }
  for (const word of q.split(/\s+/)) {
    const mapped = SEARCH_SYNONYMS[word];
    if (mapped) {
      for (const s of mapped) terms.add(s);
    }
  }
  return [...terms];
}

/** Any search term in the product title, brand, category or parent category (aliases p, c, pc). */
function termsCondition(terms: readonly string[]): Prisma.Sql {
  const clauses = terms.map((term) => {
    const pattern = `%${escapeLike(term)}%`;
    return Prisma.sql`(lower(p.title) LIKE ${pattern} OR lower(p.brand) LIKE ${pattern} OR lower(c.title) LIKE ${pattern}
      OR lower(coalesce(pc.title, '')) LIKE ${pattern})`;
  });
  return Prisma.sql`(${Prisma.join(clauses, " OR ")})`;
}

export async function listProducts(query: ProductQuery): Promise<{
  items: PublicProduct[];
  nextCursor: string | null;
  total: number;
}> {
  const scope = await stockScope();
  const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE_SIZE, 1), 100);
  const offset = decodeCursor(query.cursor);
  const q = query.q?.trim().toLowerCase().slice(0, 100) ?? "";
  const like = `%${escapeLike(q)}%`;
  const terms = searchTermsForQuery(q);

  const where: Prisma.Sql[] = [visibleProductCondition("p", scope)];
  if (query.standardDeliveryOnly) {
    // Do not promote an item whose active options can strand a standard basket.
    where.push(Prisma.sql`NOT EXISTS (
      SELECT 1 FROM commerce.variants unsupported
       WHERE unsupported.product_id = p.id AND unsupported.is_active
         AND unsupported.parcel_class <> 'STANDARD'
    )`);
  }
  if (terms.length > 0) where.push(termsCondition(terms));
  if (query.category) {
    where.push(
      Prisma.sql`(c.slug = ${query.category} OR pc.slug = ${query.category})`,
    );
  }
  if (query.brand)
    where.push(Prisma.sql`lower(p.brand) = ${query.brand.toLowerCase()}`);
  if (query.shop) {
    // The seller is checked again here, by the same rule as isSellerSellable: a hidden, paused or
    // unknown shop's slug finds nothing, exactly like a slug nobody has.
    where.push(Prisma.sql`EXISTS (SELECT 1 FROM commerce.sellers shop
      WHERE shop.id = p.seller_id AND shop.slug = ${query.shop} AND ${sellableSellerCondition("shop", scope)})`);
  }
  const min = query.minPriceRwf ?? null;
  const max = query.maxPriceRwf ?? null;
  // Price filters and sorting use what the shopper pays now (live offers applied, DR-073).
  const at = now();
  const pricePv = offerPriceSql(Prisma.sql`pv.price_rwf`, livePercentSql(Prisma.sql`p.id`, at, scope));
  if (min !== null || max !== null) {
    where.push(Prisma.sql`EXISTS (SELECT 1 FROM commerce.variants pv WHERE pv.product_id = p.id AND pv.is_active
      AND (${min}::bigint IS NULL OR ${pricePv} >= ${min}::bigint)
      AND (${max}::bigint IS NULL OR ${pricePv} <= ${max}::bigint)
      ${query.availableOnly ? Prisma.sql`AND EXISTS (SELECT 1 FROM avail pa WHERE pa.variant_id = pv.id AND pa.available > 0)` : Prisma.empty})`);
  }

  const relevance = q
    ? Prisma.sql`CASE WHEN lower(p.title) = ${q} THEN 0 WHEN lower(p.title) LIKE ${`${escapeLike(q)}%`} THEN 1
        WHEN lower(p.brand) LIKE ${like} THEN 2 ELSE 3 END`
    : Prisma.sql`0`;
  const order = {
    RELEVANCE: Prisma.sql`relevance ASC, lower(title) ASC, id ASC`,
    PRICE_ASC: Prisma.sql`min_price ASC, lower(title) ASC, id ASC`,
    PRICE_DESC: Prisma.sql`min_price DESC, lower(title) ASC, id ASC`,
    NEWEST: Prisma.sql`published_at DESC NULLS LAST, id ASC`,
  }[query.sort ?? (q ? "RELEVANCE" : "RELEVANCE")];

  const rows = await db().$queryRaw<{ id: string; total: bigint }[]>`
    WITH avail AS (
      SELECT l.variant_id, SUM(l.quantity_on_hand - l.reserved_qty - l.committed_qty) AS available
        FROM commerce.inventory_lots l
       WHERE ${sellableLotCondition("l", scope)}
       GROUP BY l.variant_id
    ), candidates AS (
      SELECT p.id, p.title, p.published_at, ${relevance} AS relevance,
             (SELECT MIN(${offerPriceSql(Prisma.sql`v.price_rwf`, livePercentSql(Prisma.sql`p.id`, at, scope))})
                FROM commerce.variants v WHERE v.product_id = p.id AND v.is_active) AS min_price,
             COALESCE((SELECT SUM(GREATEST(a.available, 0)) FROM commerce.variants v
                         JOIN avail a ON a.variant_id = v.id
                        WHERE v.product_id = p.id AND v.is_active), 0) AS available
        FROM commerce.products p
        JOIN commerce.categories c ON c.id = p.category_id
        LEFT JOIN commerce.categories pc ON pc.id = c.parent_id
       WHERE ${Prisma.join(where, " AND ")}
    )
    SELECT id, COUNT(*) OVER () AS total
      FROM candidates
     WHERE min_price IS NOT NULL ${query.availableOnly ? Prisma.sql`AND available > 0` : Prisma.empty}
     ORDER BY ${order}
     LIMIT ${limit + 1} OFFSET ${offset}`;

  const pageIds = rows.slice(0, limit).map((r) => r.id);
  const total = rows.length > 0 ? Number(rows[0]!.total) : 0;
  const items = await loadProducts(pageIds, scope);
  return {
    items,
    nextCursor: rows.length > limit ? encodeCursor(offset + limit) : null,
    total,
  };
}

/** The id behind /products/<slug>, or null when shoppers cannot see it. */
export async function visibleProductId(
  slug: string,
  scope: CatalogScope,
): Promise<string | null> {
  const found = await db().$queryRaw<{ id: string }[]>`
    SELECT p.id FROM commerce.products p WHERE p.slug = ${slug} AND ${visibleProductCondition("p", scope)}`;
  return found[0]?.id ?? null;
}

export async function getProductBySlug(
  slug: string,
): Promise<PublicProduct | null> {
  const scope = await stockScope();
  const id = await visibleProductId(slug, scope);
  if (!id) return null; // drafts/archived are not reachable by direct URL (CAT-01)
  const [product] = await loadProducts([id], scope);
  return product ?? null;
}

/** Whether /products/<slug> would show a product, with the same visibility as getProductBySlug. */
export async function isPublicProductSlug(slug: string): Promise<boolean> {
  return (await visibleProductId(slug, await stockScope())) !== null;
}

/** The products among `ids` that the shop shows now, in the same order. For saved lists such as favourites. */
export async function publicProductsByIds(ids: string[]): Promise<PublicProduct[]> {
  if (ids.length === 0) return [];
  // Like listProducts: without an option to buy there is no price to show.
  return (await loadProducts(ids, await stockScope())).filter((product) => product.variants.length > 0);
}

async function availabilityByVariant(
  variantIds: string[],
  scope: CatalogScope,
  client: Db | Tx = db(),
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const rows = await client.$queryRaw<
    { variant_id: string; available: bigint }[]
  >`
    SELECT l.variant_id, SUM(l.quantity_on_hand - l.reserved_qty - l.committed_qty) AS available
      FROM commerce.inventory_lots l
      JOIN commerce.variants v ON v.id = l.variant_id AND v.is_active
      JOIN commerce.products p ON p.id = v.product_id
     WHERE l.variant_id IN (${Prisma.join(variantIds.map((id) => Prisma.sql`${id}::uuid`))})
       AND ${sellableLotCondition("l", scope)}
       AND ${visibleProductCondition("p", scope)}
     GROUP BY l.variant_id`;
  return new Map(
    rows.map((r) => [r.variant_id, Math.max(0, Number(r.available))]),
  );
}

export async function availableQuantities(
  variantIds: string[],
): Promise<Map<string, number>> {
  return availabilityByVariant(variantIds, await stockScope());
}

async function loadProducts(
  ids: string[],
  scope: CatalogScope,
): Promise<PublicProduct[]> {
  return (await loadProductRecords(db(), ids, scope)).map((r) => r.product);
}

/**
 * A public product plus the record versions that reviewed evidence binds to. The versions
 * stay internal: the public catalog response is only `product`.
 */
export type ShelfRecord = {
  product: PublicProduct;
  version: number;
  contentVersion: number;
  variantVersions: Readonly<Record<string, number>>;
};

async function loadProductRecords(
  client: Db | Tx,
  ids: string[],
  scope: CatalogScope,
  at = now(),
): Promise<ShelfRecord[]> {
  if (ids.length === 0) return [];
  const products = await client.product.findMany({
    where: { id: { in: ids } },
    include: {
      seller: { select: { ...productVisibilitySelect.seller.select, name: true, slug: true } },
      category: true,
      variants: {
        where: { isActive: true },
        orderBy: [{ sortOrder: "asc" }, { sku: "asc" }],
      },
      media: {
        where: { reviewState: "APPROVED" },
        orderBy: { sortOrder: "asc" },
      },
    },
  });
  const available = await availabilityByVariant(
    products.flatMap((p) => p.variants.map((v) => v.id)),
    scope,
    client,
  );
  const offers = await liveOffers(
    client,
    products.map((p) => p.id),
    at,
    scope,
  );
  // Recheck the hydrated rows in case eligibility changed after the ID query.
  const byId = new Map(products.filter((p) => isPublicProduct(p, scope)).map((p) => [p.id, p]));
  return ids
    .map((id) => byId.get(id))
    .filter((p): p is NonNullable<typeof p> => Boolean(p))
    .map((p) => ({
      version: p.version,
      contentVersion: p.contentVersion,
      variantVersions: Object.fromEntries(
        p.variants.map((v) => [v.id, v.version]),
      ),
      product: {
        id: p.id,
        slug: p.slug,
        title: p.title,
        brand: p.brand,
        categorySlug: p.category.slug,
        categoryTitle: p.category.title,
        description: p.description,
        packSize: p.packSize,
        optionLabel:
          p.optionLabel ??
          (p.variants.some((v) =>
            Object.keys((v.attributes as Record<string, string>) ?? {}).some(
              (k) => k.toLowerCase() === "shade",
            ),
          )
            ? "Shade"
            : null),
        isDemo: p.dataOrigin !== "VERIFIED",
        images: p.media
          .filter((m) => !m.variantId)
          .map((m) => ({
            url: mediaUrl(m.storageKey),
            alt: m.alt.trim() || p.title,
          })),
        offer: (() => {
          const o = offers.get(p.id);
          return o
            ? {
                percentOff: o.percentOff,
                campaign: o.campaign,
                endsAt: o.endsAt.toISOString(),
              }
            : null;
        })(),
        seller: { name: p.seller.name, slug: p.seller.slug, isFirstParty: p.seller.type === "FIRST_PARTY" },
        ratingCount: scope.reviewsEnabled ? p.productRatingCount : 0,
        ratingAverage: scope.reviewsEnabled ? ratingAverage(p.productRatingSum, p.productRatingCount) : null,
        variants: p.variants.map((v) => {
          const media = p.media.find((m) => m.variantId === v.id);
          const regular = toRwf(v.priceRwf);
          const o = offers.get(p.id);
          const price = o ? offerUnitPrice(regular, o.percentOff) : regular;
          return {
            id: v.id,
            sku: v.sku,
            attributes: v.attributes as Record<string, string>,
            priceRwf: price,
            regularPriceRwf: price < regular ? regular : null,
            isAvailable: (available.get(v.id) ?? 0) > 0,
            imageUrl: media ? mediaUrl(media.storageKey) : null,
          };
        }),
      },
    }));
}

export type ShelfPage = { records: ShelfRecord[]; nextAfter: string | null };
export type ShelfPageReader = (input: {
  terms: readonly string[];
  after: string | null;
  limit: number;
}) => Promise<ShelfPage>;

/**
 * Internal (Neza, task 2): read the publicly visible shelf page by page inside one
 * read-only REPEATABLE READ snapshot, so a walk to the last page sees one consistent
 * shelf. Pages are keyed by product ID. Products without an active option are skipped,
 * as in `listProducts`. Prices are the live offer prices at the snapshot time.
 */
export async function readShelfSnapshot<T>(
  fn: (readPage: ShelfPageReader) => Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  return transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const at = now();
      const scope = await stockScope(tx, at);
      const readPage: ShelfPageReader = async ({ terms, after, limit }) => {
        const size = Math.min(Math.max(Math.trunc(limit), 1), 100);
        const where: Prisma.Sql[] = [
          visibleProductCondition("p", scope),
          Prisma.sql`EXISTS (SELECT 1 FROM commerce.variants v WHERE v.product_id = p.id AND v.is_active)`,
        ];
        if (terms.length > 0) where.push(termsCondition(terms));
        if (after) where.push(Prisma.sql`p.id > ${after}::uuid`);
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT p.id
            FROM commerce.products p
            JOIN commerce.categories c ON c.id = p.category_id
            LEFT JOIN commerce.categories pc ON pc.id = c.parent_id
           WHERE ${Prisma.join(where, " AND ")}
           ORDER BY p.id ASC
           LIMIT ${size + 1}`;
        const ids = rows.slice(0, size).map((r) => r.id);
        return {
          records: await loadProductRecords(tx, ids, scope, at),
          nextAfter: rows.length > size ? ids[ids.length - 1]! : null,
        };
      };
      return fn(readPage);
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      attempts: 1,
      timeoutMs: options.timeoutMs ?? 10_000,
    },
  );
}

export async function listCategories(): Promise<PublicCategory[]> {
  const settings = await currentSettings(db());
  // Published, non-empty categories only: no empty departments in navigation.
  const rows = await db().$queryRaw<
    { id: string; slug: string; title: string; parent_id: string | null }[]
  >`
    SELECT c.id, c.slug, c.title, c.parent_id
      FROM commerce.categories c
     WHERE c.is_published
       AND EXISTS (
         SELECT 1 FROM commerce.products p
          JOIN commerce.categories pc ON pc.id = p.category_id
         WHERE (pc.id = c.id OR pc.parent_id = c.id) AND ${visibleProductCondition("p", settings)})
     ORDER BY c.sort_order, c.title`;
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    title: r.title,
    parentId: r.parent_id,
  }));
}
