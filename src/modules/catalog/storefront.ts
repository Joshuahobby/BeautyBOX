import "server-only";
import { cache } from "react";
import { productImage } from "@/lib/product-imagery";
import { BUNDLES, DEPARTMENTS, MERCH, type Tint } from "@/content/marketplace";
import { deptLabel, type MarketBundle, type MarketItem, type MarketVariant } from "@/lib/marketplace";
import { db } from "@/server/db";
import { liveBundles } from "./bundles";
import { listCategories, listProducts, type PublicCategory, type PublicProduct } from "./catalog";

// One read of the stocked shelf per request, shared by the shop header (menus) and the
// homepage. React's cache() deduplicates the call within a single server render.

export const loadStorefront = cache(async () => {
  // Every stocked product, newest first: the catalogue pages at 100, so read every page
  // (bounded) now that the shelf holds more than one page.
  const categories = listCategories();
  const products: PublicProduct[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const result = await listProducts({
      availableOnly: true,
      standardDeliveryOnly: true,
      limit: 100,
      sort: "NEWEST",
      cursor,
    });
    products.push(...result.items);
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return { categories: await categories, products };
});

// ---- Marketplace design (DR-070) -------------------------------------------------------

const TINTS: Tint[] = ["peach", "lilac", "mint", "butter", "pink"];

function chooseLabelOf(p: PublicProduct) {
  const label = (p.optionLabel ?? "").toLowerCase();
  if (label.includes("shade")) return "Choose shade";
  if (label.includes("colour") || label.includes("color")) return "Choose colour";
  return "Choose option";
}

function marketVariants(p: PublicProduct, swatches?: Record<string, string>): MarketVariant[] {
  return p.variants.map((v) => {
    const shade = v.attributes.shade;
    return {
      id: v.id,
      label: Object.values(v.attributes).join(" / "),
      shade,
      hex: shade ? swatches?.[shade] : undefined,
      colour: v.attributes.colour,
      length: v.attributes.length,
      available: v.isAvailable,
      priceRwf: v.priceRwf,
    };
  });
}

/** The homepage's products (DR-070, DR-073): first the design's products, in its featured
 * order and with its tints and badges; then every other real (verified) published product,
 * newest first, with plain defaults. Demo records outside the design are left out. Prices
 * are regular prices; offerPct carries the product's live offer. */
export function buildMarket(products: PublicProduct[], categories: PublicCategory[] = []): MarketItem[] {
  const bySlug = new Map(products.map((p) => [p.slug, p]));
  const items: MarketItem[] = [];
  const regularOf = (p: PublicProduct, available: MarketVariant[]) =>
    Math.min(
      ...available.map((v) => {
        const pv = p.variants.find((x) => x.id === v.id)!;
        return pv.regularPriceRwf ?? pv.priceRwf;
      }),
    );
  MERCH.forEach((m, index) => {
    const p = bySlug.get(m.slug);
    if (!p) return;
    const variants = marketVariants(p, m.swatches);
    const available = variants.filter((v) => v.available);
    if (available.length === 0) return;
    const image = productImage(p);
    items.push({
      id: m.id,
      slug: p.slug,
      href: "/products/" + p.slug,
      name: p.title,
      brand: p.brand,
      dept: m.dept,
      deptLabel: deptLabel(m.dept),
      type: m.type,
      categorySlug: p.categorySlug,
      size: p.packSize ?? "",
      price: regularOf(p, available),
      offerPct: p.offer?.percentOff ?? 0,
      offerCampaign: p.offer?.campaign ?? null,
      img: image?.url ?? null,
      tint: m.tint,
      rank: index + 1,
      age: m.age,
      isNew: Boolean(m.isNew),
      low: Boolean(m.low),
      local: Boolean(m.local),
      variants,
      shaded: Boolean(m.swatches) && variants.some((v) => v.shade),
      chooseLabel: "Choose colour",
    });
  });

  // Real products: department from the top-level category (when it is one of the design's
  // eight), type from their own category.
  const designSlugs = new Set(MERCH.map((m) => m.slug));
  const catBySlug = new Map(categories.map((c) => [c.slug, c]));
  const catById = new Map(categories.map((c) => [c.id, c]));
  const topOf = (slug: string) => {
    const c = catBySlug.get(slug);
    return c?.parentId ? (catById.get(c.parentId) ?? c) : c;
  };
  let extra = 0;
  for (const p of products) {
    if (designSlugs.has(p.slug) || p.isDemo) continue;
    const variants = marketVariants(p);
    const available = variants.filter((v) => v.available);
    if (available.length === 0) continue;
    const top = topOf(p.categorySlug);
    const dept = DEPARTMENTS.find((d) => d.categorySlug === top?.slug)?.id ?? null;
    const image = productImage(p);
    items.push({
      id: p.slug,
      slug: p.slug,
      href: "/products/" + p.slug,
      name: p.title,
      brand: p.brand,
      dept,
      deptLabel: dept ? deptLabel(dept) : (top?.title ?? p.categoryTitle),
      type: p.categoryTitle,
      categorySlug: p.categorySlug,
      size: p.packSize ?? "",
      price: regularOf(p, available),
      offerPct: p.offer?.percentOff ?? 0,
      offerCampaign: p.offer?.campaign ?? null,
      img: image?.url ?? null,
      tint: TINTS[extra % TINTS.length]!,
      rank: MERCH.length + 1 + extra,
      age: MERCH.length + 1 + extra,
      isNew: false,
      low: false,
      local: false,
      variants,
      shaded: false,
      chooseLabel: chooseLabelOf(p),
    });
    extra++;
  }
  return items;
}

export const loadMarket = cache(async () => {
  const { products, categories } = await loadStorefront();
  return buildMarket(products, categories);
});

/** The homepage's "Bundle & save" (DR-075): live bundles whose products are all on the
 * homepage, real bundles first, at most four (the design's grid). A demo bundle keeps the
 * design's tint; others take one in turn. */
export const loadMarketBundles = cache(async (): Promise<MarketBundle[]> => {
  const [{ products }, items, bundles] = await Promise.all([loadStorefront(), loadMarket(), liveBundles(db(), null)]);
  const slugOfId = new Map(products.map((p) => [p.id, p.slug]));
  const itemOfSlug = new Map(items.map((i) => [i.slug, i]));
  const designTint = new Map(BUNDLES.map((b) => [b.name, b.tint]));
  const shown = bundles
    .map((b) => ({ b, list: b.productIds.map((id) => itemOfSlug.get(slugOfId.get(id) ?? "")) }))
    .filter((x): x is { b: (typeof bundles)[number]; list: MarketItem[] } => x.list.every(Boolean))
    .sort((x, y) => Number(x.b.isDemo) - Number(y.b.isDemo))
    .slice(0, 4);
  return shown.map(({ b, list }, i) => ({
    id: b.id,
    name: b.name,
    percentOff: b.percentOff,
    itemIds: list.map((item) => item.id),
    tint: (b.isDemo ? designTint.get(b.name) : undefined) ?? TINTS[i % TINTS.length]!,
  }));
});

/** The request's clock, read once so the header and the homepage agree on the campaign. */
export const requestNow = cache((): number => Date.now());
