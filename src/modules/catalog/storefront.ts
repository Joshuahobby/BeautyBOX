import "server-only";
import { cache } from "react";
import { productImage } from "@/lib/product-imagery";
import { MERCH } from "@/content/marketplace";
import { deptLabel, type MarketItem, type MarketVariant } from "@/lib/marketplace";
import { listCategories, listProducts, type PublicProduct } from "./catalog";

// One read of the stocked shelf per request, shared by the shop header (menus) and the
// homepage. React's cache() deduplicates the call within a single server render.

export const loadStorefront = cache(async () => {
  const [categories, catalogue] = await Promise.all([
    listCategories(),
    listProducts({
      availableOnly: true,
      standardDeliveryOnly: true,
      limit: 100,
      sort: "NEWEST",
    }),
  ]);
  return { categories, products: catalogue.items };
});

// ---- Marketplace design (DR-070) -------------------------------------------------------

/** The design's products, in its featured order, built from the stocked shelf. Products
 * that are missing (not seeded) or have no available variant are left out. */
export function buildMarket(products: PublicProduct[]): MarketItem[] {
  const bySlug = new Map(products.map((p) => [p.slug, p]));
  const items: MarketItem[] = [];
  MERCH.forEach((m, index) => {
    const p = bySlug.get(m.slug);
    if (!p) return;
    const variants: MarketVariant[] = p.variants.map((v) => {
      const shade = v.attributes.shade;
      const colour = v.attributes.colour;
      const length = v.attributes.length;
      return {
        id: v.id,
        label: Object.values(v.attributes).join(" / "),
        shade,
        hex: shade ? m.swatches?.[shade] : undefined,
        colour,
        length,
        available: v.isAvailable,
        priceRwf: v.priceRwf,
      };
    });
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
      price: Math.min(...available.map((v) => v.priceRwf)),
      img: image?.url ?? null,
      tint: m.tint,
      rank: index + 1,
      age: m.age,
      isNew: Boolean(m.isNew),
      low: Boolean(m.low),
      local: Boolean(m.local),
      variants,
      shaded: Boolean(m.swatches) && variants.some((v) => v.shade),
    });
  });
  return items;
}

export const loadMarket = cache(async () => {
  const { products } = await loadStorefront();
  return buildMarket(products);
});

/** The request's clock, read once so the header and the homepage agree on the campaign. */
export const requestNow = cache((): number => Date.now());
