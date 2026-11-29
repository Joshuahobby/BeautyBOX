import "server-only";
import { db } from "@/server/db";
import { createCategory, createProduct } from "./fixtures";
import { SYNTHETIC_NOTE } from "./synthetic-catalog";
import { BUNDLES, CAMPAIGNS, DAYS, MERCH } from "@/content/marketplace";
import { seasonWindows } from "@/lib/season-calendar";

// The 27 products of the 28 November 2026 marketplace design, as SYNTHETIC_DEMO records
// (founder decision on 29 November 2026, DR-070). They exist so the homepage can match the
// design on staging. None is BeautyBOX stock, pricing or a confirmed brand, and the
// database refuses to publish them in production.
//
// Slugs start with "demo-" and SKUs with "DEMO-MK-" so they can never collide with the
// real catalogue import (which stops on an existing slug or SKU) and are easy to withdraw.
// The design's "[Brand]" and "[Local maker]" placeholders become the synthetic names
// "Sample Studio" and "Sample Makers Kigali".

export const DESIGN_CATEGORIES: [slug: string, title: string, parentSlug?: string][] = [
  ["braiding-hair-wigs", "Braiding Hair & Wigs"],
  ["nails-lashes", "Nails & Lashes"],
  ["serums", "Serums", "skincare"],
  ["moisturisers", "Moisturisers", "skincare"],
  ["conditioners", "Conditioners", "haircare"],
  ["shampoos", "Shampoos", "haircare"],
  ["styling", "Styling", "haircare"],
  ["oils-treatments", "Oils & treatments", "haircare"],
  ["braiding-hair", "Braiding hair", "braiding-hair-wigs"],
  ["bonnets-wraps", "Bonnets & wraps", "braiding-hair-wigs"],
  ["body-butters-oils", "Body butters & oils", "bath-body"],
  ["wash-soap", "Wash & soap", "bath-body"],
  ["lip-care", "Lip care", "bath-body"],
  ["mens-grooming", "Men’s grooming", "bath-body"],
  ["perfume", "Perfume", "fragrance"],
  ["press-on-nails", "Press-on nails", "nails-lashes"],
  ["lashes", "Lashes", "nails-lashes"],
  ["bags-cases", "Bags & cases", "tools-accessories"],
  ["makeup-tools", "Makeup tools", "tools-accessories"],
  ["hair-tools", "Hair tools", "tools-accessories"],
];

const STUDIO = "Sample Studio";
const LABS = "Sample Labs";
const MAKERS = "Sample Makers Kigali";

type DesignProduct = {
  slug: string;
  title: string;
  brand: string;
  category: string;
  packSize: string;
  priceRwf: number;
  qty: number;
  shades?: string[];
};

/** In the design's featured order. Shade names match src/content/marketplace.ts. */
export const DESIGN_PRODUCTS: DesignProduct[] = [
  { slug: "demo-pure-zen-cleanser", title: "Pure Zen Cleanser", brand: "Pure Zen", category: "cleansers", packSize: "200 ml", priceRwf: 15000, qty: 12 },
  { slug: "demo-lip-hue", title: "Lip Hue", brand: "Lip Hue", category: "lips", packSize: "Liquid lip colour", priceRwf: 12000, qty: 8, shades: ["Rose", "Berry", "Coral", "Nude"] },
  { slug: "demo-glow-c-serum", title: "Glow C Serum", brand: STUDIO, category: "serums", packSize: "30 ml", priceRwf: 18000, qty: 10 },
  { slug: "demo-warm-eyeshadow-palette", title: "Warm Eyeshadow Palette", brand: STUDIO, category: "eyes", packSize: "9 shades", priceRwf: 14000, qty: 9 },
  { slug: "demo-radishield-sun-cream", title: "Radishield Sun Cream SPF 50", brand: "Radishield", category: "sun-care", packSize: "50 ml", priceRwf: 15000, qty: 3 },
  { slug: "demo-whipped-shea-body-butter", title: "Whipped Shea Body Butter", brand: STUDIO, category: "body-butters-oils", packSize: "250 ml", priceRwf: 9500, qty: 14 },
  { slug: "demo-pre-stretched-braiding-hair", title: "Pre-stretched Braiding Hair", brand: STUDIO, category: "braiding-hair", packSize: "1 pack", priceRwf: 3500, qty: 6 },
  { slug: "demo-amber-eau-de-parfum", title: "Amber Eau de Parfum", brand: STUDIO, category: "perfume", packSize: "50 ml", priceRwf: 35000, qty: 5 },
  { slug: "demo-leave-in-conditioner", title: "Leave-in Conditioner", brand: LABS, category: "conditioners", packSize: "400 ml", priceRwf: 10500, qty: 9 },
  { slug: "demo-press-on-nails-nude", title: "Press-on Nails, Nude", brand: STUDIO, category: "press-on-nails", packSize: "24 pieces", priceRwf: 6000, qty: 12 },
  { slug: "demo-makeup-bag", title: "Makeup Bag", brand: STUDIO, category: "bags-cases", packSize: "One size", priceRwf: 10000, qty: 7 },
  { slug: "demo-liquid-foundation", title: "Liquid Foundation", brand: STUDIO, category: "face", packSize: "30 ml", priceRwf: 16000, qty: 6, shades: ["Espresso", "Mocha", "Caramel", "Honey"] },
  { slug: "demo-edge-control-gel", title: "Edge Control Gel", brand: LABS, category: "styling", packSize: "100 ml", priceRwf: 5000, qty: 15 },
  { slug: "demo-clear-lip-gloss", title: "Clear Lip Gloss", brand: LABS, category: "lips", packSize: "8 ml", priceRwf: 7000, qty: 11 },
  { slug: "demo-moisture-shampoo", title: "Moisture Shampoo", brand: STUDIO, category: "shampoos", packSize: "500 ml", priceRwf: 9000, qty: 10 },
  { slug: "demo-night-repair-cream", title: "Night Repair Cream", brand: STUDIO, category: "moisturisers", packSize: "50 ml", priceRwf: 17000, qty: 6 },
  { slug: "demo-wispy-false-lashes", title: "Wispy False Lashes", brand: STUDIO, category: "lashes", packSize: "1 pair", priceRwf: 5000, qty: 13 },
  { slug: "demo-hair-growth-oil", title: "Hair Growth Oil", brand: STUDIO, category: "oils-treatments", packSize: "120 ml", priceRwf: 8500, qty: 3 },
  { slug: "demo-brow-pencil", title: "Brow Pencil", brand: LABS, category: "eyes", packSize: "1 pencil", priceRwf: 6500, qty: 9, shades: ["Medium brown", "Dark brown", "Taupe"] },
  { slug: "demo-shea-body-wash", title: "Shea Body Wash", brand: STUDIO, category: "wash-soap", packSize: "400 ml", priceRwf: 8000, qty: 10 },
  { slug: "demo-makeup-sponge-pair", title: "Makeup Sponge Pair", brand: LABS, category: "makeup-tools", packSize: "Set of 2", priceRwf: 4000, qty: 16 },
  { slug: "demo-detangling-comb", title: "Detangling Comb", brand: LABS, category: "hair-tools", packSize: "One size", priceRwf: 3000, qty: 18 },
  { slug: "demo-satin-sleep-bonnet", title: "Satin Sleep Bonnet", brand: STUDIO, category: "bonnets-wraps", packSize: "One size", priceRwf: 4500, qty: 12 },
  { slug: "demo-beard-oil", title: "Beard Oil", brand: STUDIO, category: "mens-grooming", packSize: "30 ml", priceRwf: 9000, qty: 8 },
  { slug: "demo-avocado-body-oil", title: "Avocado Body Oil", brand: MAKERS, category: "body-butters-oils", packSize: "100 ml", priceRwf: 7500, qty: 9 },
  { slug: "demo-honey-lip-balm", title: "Honey Lip Balm", brand: MAKERS, category: "lip-care", packSize: "15 g", priceRwf: 3000, qty: 20 },
  { slug: "demo-natural-black-soap", title: "Natural Black Soap", brand: MAKERS, category: "wash-soap", packSize: "120 g", priceRwf: 2500, qty: 20 },
];

/** Braiding hair: every colour in every length, as separate variants. */
export const BRAID_COLOURS = [
  "1 · Jet black",
  "1B · Off black",
  "2 · Darkest brown",
  "4 · Medium brown",
  "30 · Auburn",
  "27 · Honey blonde",
  "99J · Burgundy",
  "613 · Light blonde",
  "Grey",
];
export const BRAID_LENGTHS = ['20"', '26"', '30"'];

function variantsOf(product: DesignProduct, index: number) {
  const base = `DEMO-MK-${String(index + 1).padStart(2, "0")}`;
  const lots = (qty: number) => (qty > 0 ? [{ quantity: qty }] : []);
  if (product.slug === "demo-pre-stretched-braiding-hair") {
    return BRAID_COLOURS.flatMap((colour, c) =>
      BRAID_LENGTHS.map((length, l) => ({
        sku: `${base}-C${c + 1}-L${l + 1}`,
        attributes: { colour, length },
        priceRwf: product.priceRwf,
        lots: lots(product.qty),
      })),
    );
  }
  if (product.shades) {
    return product.shades.map((shade, s) => ({
      sku: `${base}-S${s + 1}`,
      attributes: { shade },
      priceRwf: product.priceRwf,
      lots: lots(product.qty),
    }));
  }
  return [{ sku: base, priceRwf: product.priceRwf, lots: lots(product.qty) }];
}

/**
 * Adds whatever of the design catalogue is missing (both seeds call it, so a run that
 * stopped part-way is finished by the next one). Existing rows are never changed.
 */
export async function ensureDesignCatalog(base: {
  sellerId: string;
  locationId: string;
}): Promise<{ categoriesAdded: number; productsAdded: number }> {
  let categoriesAdded = 0;
  const offset = await db().category.count();
  for (const [i, [slug, title, parentSlug]] of DESIGN_CATEGORIES.entries()) {
    if (await db().category.findUnique({ where: { slug } })) continue;
    if (parentSlug && !(await db().category.findUnique({ where: { slug: parentSlug } }))) continue;
    await createCategory({ slug, title, parentSlug, sortOrder: offset + i });
    categoriesAdded++;
  }
  let productsAdded = 0;
  for (const [i, product] of DESIGN_PRODUCTS.entries()) {
    if (await db().product.findUnique({ where: { slug: product.slug } })) continue;
    if (!(await db().category.findUnique({ where: { slug: product.category } }))) continue;
    await createProduct({
      ...base,
      brand: product.brand,
      dataOrigin: "SYNTHETIC_DEMO",
      description: SYNTHETIC_NOTE,
      categorySlug: product.category,
      slug: product.slug,
      title: product.title,
      packSize: product.packSize,
      optionLabel: product.shades
        ? "Shade"
        : product.slug === "demo-pre-stretched-braiding-hair"
          ? "Colour and length"
          : null,
      variants: variantsOf(product, i),
    });
    productsAdded++;
  }
  return { categoriesAdded, productsAdded };
}

/**
 * The design's season calendar as real offers on the design's demo products (DR-073), so the
 * homepage's offers band is driven by the same offers the checkout charges. Kigali time;
 * the season that includes the current date (late November to 10 January); windows already
 * over are skipped. Adds only what is missing: an offer with the same product, campaign and
 * start is left alone.
 */
export async function ensureDesignOffers(at: Date = new Date()): Promise<{ offersAdded: number }> {
  // The demo deals per window: the campaigns' sample percentages and the 12 Days calendar.
  const dealsOf = (key: string): Record<string, number> | undefined => {
    const day = /^12-days-(\d+)$/.exec(key);
    if (day) {
      const d = DAYS[Number(day[1]) - 1]!;
      return Object.fromEntries(d.ids.map((id) => [id, d.pct]));
    }
    return CAMPAIGNS[key as keyof typeof CAMPAIGNS]?.deals;
  };
  const windows = seasonWindows(at).flatMap((w) => {
    const deals = dealsOf(w.key);
    return deals ? [{ campaign: w.campaign, start: w.startsAt, end: w.endsAt, deals }] : [];
  });

  const slugOf = new Map(MERCH.map((m) => [m.id, m.slug]));
  const products = await db().product.findMany({
    where: { slug: { in: MERCH.map((m) => m.slug) } },
    select: { id: true, slug: true },
  });
  const idOfSlug = new Map(products.map((p) => [p.slug, p.id]));
  let offersAdded = 0;
  for (const w of windows) {
    if (w.end <= at) continue;
    for (const [designId, pct] of Object.entries(w.deals)) {
      const productId = idOfSlug.get(slugOf.get(designId) ?? "");
      if (!productId) continue;
      const exists = await db().offer.findFirst({
        where: { productId, campaign: w.campaign, startsAt: w.start },
        select: { id: true },
      });
      if (exists) continue;
      await db().offer.create({
        data: {
          productId,
          campaign: w.campaign,
          percentOff: pct,
          startsAt: w.start,
          endsAt: w.end,
          dataOrigin: "SYNTHETIC_DEMO",
        },
      });
      offersAdded++;
    }
  }
  return { offersAdded };
}

/**
 * The design's four bundles (Glow Routine, Lip Trio, Braid Day Kit, Body Glow Set) as real
 * bundles on the design's demo products (DR-075), with the design's percentages and no end.
 * Adds only what is missing: a demo bundle with the same name is left alone, even if staff
 * ended it.
 */
export async function ensureDesignBundles(at: Date = new Date()): Promise<{ bundlesAdded: number }> {
  const slugOf = new Map(MERCH.map((m) => [m.id, m.slug]));
  const products = await db().product.findMany({
    where: { slug: { in: MERCH.map((m) => m.slug) } },
    select: { id: true, slug: true },
  });
  const idOfSlug = new Map(products.map((p) => [p.slug, p.id]));
  let bundlesAdded = 0;
  for (const b of BUNDLES) {
    const productIds = b.ids.map((id) => idOfSlug.get(slugOf.get(id) ?? ""));
    if (productIds.some((id) => !id)) continue;
    const exists = await db().bundle.findFirst({ where: { name: b.name, dataOrigin: "SYNTHETIC_DEMO" }, select: { id: true } });
    if (exists) continue;
    await db().bundle.create({
      data: {
        name: b.name,
        percentOff: b.off,
        startsAt: at,
        dataOrigin: "SYNTHETIC_DEMO",
        items: { create: productIds.map((productId, position) => ({ productId: productId!, position })) },
      },
    });
    bundlesAdded++;
  }
  return { bundlesAdded };
}
