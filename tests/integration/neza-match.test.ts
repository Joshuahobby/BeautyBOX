import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { now, setClockForTests } from "@/modules/shared/clock";
import { getProductBySlug, listProducts } from "@/modules/catalog/catalog";
import { createCategory, createProduct, seedBaseConfiguration } from "@/modules/dev/fixtures";
import { findOptions } from "@/modules/neza/match";
import type { ClaimEvidence } from "@/content/neza/claims";
import { resetDatabase } from "./harness";

// Neza task 2: shelf matching on the real catalog reads. Synthetic fixtures only.

type Fixture = Awaited<ReturnType<typeof seedShelf>>;
let shelf: Fixture;

const under = (rwf: number, inclusive = false) => ({ rwf, inclusive });

async function seedShelf() {
  const base = await seedBaseConfiguration();
  await createCategory({ slug: "hair", title: "Hair care" });
  await createCategory({ slug: "makeup", title: "Makeup" });
  const common = {
    sellerId: base.seller.id,
    locationId: base.location.id,
    dataOrigin: "SYNTHETIC_DEMO" as const,
    brand: "Neza Test",
    description: "Synthetic test product.",
  };
  const oilCheap = await createProduct({
    ...common, categorySlug: "hair", slug: "argan-hair-oil", title: "Argan Hair Oil",
    variants: [{ sku: "NZ-ARGAN", priceRwf: 9_999, lots: [{ quantity: 4 }] }],
  });
  const oilAtCeiling = await createProduct({
    ...common, categorySlug: "hair", slug: "coconut-hair-oil", title: "Coconut Hair Oil",
    variants: [{ sku: "NZ-COCONUT", priceRwf: 10_000, lots: [{ quantity: 4 }] }],
  });
  const oilOnOffer = await createProduct({
    ...common, categorySlug: "hair", slug: "rose-hair-oil", title: "Rose Hair Oil",
    variants: [{ sku: "NZ-ROSE", priceRwf: 12_000, lots: [{ quantity: 4 }] }],
  });
  const oilExpiredOffer = await createProduct({
    ...common, categorySlug: "hair", slug: "jojoba-hair-oil", title: "Jojoba Hair Oil",
    variants: [{ sku: "NZ-JOJOBA", priceRwf: 12_000, lots: [{ quantity: 4 }] }],
  });
  const plainOil = await createProduct({
    ...common, categorySlug: "hair", slug: "plain-hair-oil", title: "Plain Hair Oil", brand: "Calme",
    description: "A light oil. Fragrance-free formula for sensitive scalps.",
    packSize: "100 ml",
    variants: [
      { sku: "NZ-PLAIN-100", priceRwf: 15_000, lots: [{ quantity: 2 }] },
    ],
  });
  const lip = await createProduct({
    ...common, categorySlug: "makeup", slug: "velvet-lipstick", title: "Velvet Lipstick", optionLabel: "Shade",
    variants: [
      { sku: "NZ-LIP-BROWNIE", attributes: { shade: "Brownie" }, priceRwf: 8_000, lots: [] },
      { sku: "NZ-LIP-ROYAL", attributes: { shade: "Royal" }, priceRwf: 14_000, lots: [{ quantity: 2 }] },
    ],
  });
  const draftOil = await createProduct({
    ...common, categorySlug: "hair", slug: "draft-hair-oil", title: "Draft Hair Oil", publish: false,
    variants: [{ sku: "NZ-DRAFT", priceRwf: 1_000, lots: [{ quantity: 4 }] }],
  });
  const at = now().getTime();
  await db().offer.create({
    data: {
      productId: oilOnOffer.product.id, campaign: "Synthetic live", percentOff: 20,
      startsAt: new Date(at - 3_600_000), endsAt: new Date(at + 86_400_000), dataOrigin: "SYNTHETIC_DEMO",
    },
  });
  await db().offer.create({
    data: {
      productId: oilExpiredOffer.product.id, campaign: "Synthetic expired", percentOff: 20,
      startsAt: new Date(at - 172_800_000), endsAt: new Date(at - 3_600_000), dataOrigin: "SYNTHETIC_DEMO",
    },
  });
  return { base, oilCheap, oilAtCeiling, oilOnOffer, oilExpiredOffer, plainOil, lip, draftOil };
}

async function evidenceFor(
  fixture: { product: { id: string } },
  extra: Partial<ClaimEvidence> = {},
): Promise<ClaimEvidence> {
  const product = await db().product.findUniqueOrThrow({ where: { id: fixture.product.id }, include: { variants: true } });
  return {
    claim: "fragrance-free",
    productId: product.id,
    productVersion: product.version,
    contentVersion: product.contentVersion,
    coversVariantIds: product.variants.filter((v) => v.isActive).map((v) => v.id),
    sourceText: "Fragrance-free formula",
    reviewedBy: "Synthetic reviewer",
    reviewedOn: "2026-12-11",
    ...extra,
  };
}

const ids = (cards: { productId: string; variantId: string }[]) => cards.map((c) => [c.productId, c.variantId]);

beforeEach(async () => {
  await resetDatabase();
  shelf = await seedShelf();
});

describe("budget and price", () => {
  it("treats an exclusive ceiling strictly: 9,999 qualifies, 10,000 does not", async () => {
    const result = await findOptions({ type: "hair oil", maxPrice: under(10_000) });
    expect(result.status).toBe("MATCHES");
    const byProduct = new Map(result.cards.map((c) => [c.productId, c]));
    expect(byProduct.get(shelf.oilCheap.product.id)).toMatchObject({
      variantId: shelf.oilCheap.variants[0]!.id,
      priceRwf: 9_999,
      title: "Argan Hair Oil",
      brand: "Neza Test",
      href: `/products/argan-hair-oil?option=${shelf.oilCheap.variants[0]!.id}`,
      isDemo: true,
    });
    expect(byProduct.has(shelf.oilAtCeiling.product.id)).toBe(false);
  });

  it("includes the ceiling when it is inclusive", async () => {
    const result = await findOptions({ type: "hair oil", maxPrice: under(10_000, true) });
    const byProduct = new Map(result.cards.map((c) => [c.productId, c.priceRwf]));
    expect(byProduct.get(shelf.oilAtCeiling.product.id)).toBe(10_000);
    expect(byProduct.get(shelf.oilCheap.product.id)).toBe(9_999);
  });

  it("uses the live offer price and ignores an expired offer", async () => {
    const result = await findOptions({ type: "huile pour cheveux", maxPrice: under(10_000) });
    const byProduct = new Map(result.cards.map((c) => [c.productId, c.priceRwf]));
    expect(byProduct.get(shelf.oilOnOffer.product.id)).toBe(9_600);
    expect(byProduct.has(shelf.oilExpiredOffer.product.id)).toBe(false);
    expect(byProduct.has(shelf.draftOil.product.id)).toBe(false);
  });

  it("returns at most three cards in a stable relevance and ID order", async () => {
    const first = await findOptions({ type: "hair oil" });
    const second = await findOptions({ type: "hair oil" });
    expect(first.cards).toHaveLength(3);
    expect(ids(second.cards)).toEqual(ids(first.cards));
    const sorted = [...first.cards].sort((a, b) => (a.productId < b.productId ? -1 : 1));
    expect(ids(first.cards)).toEqual(ids(sorted)); // equal title relevance: product ID order
  });
});

describe("one available option meets every condition", () => {
  it("never matches the cheap sold-out shade or substitutes another shade", async () => {
    const result = await findOptions({ type: "lipstick", shade: "Brownie", maxPrice: under(10_000) });
    expect(result).toEqual({ status: "EMPTY", cards: [] });
    const anyShade = await findOptions({ type: "rouge à lèvres", maxPrice: under(10_000) });
    expect(anyShade).toEqual({ status: "EMPTY", cards: [] }); // Royal is in stock but over budget
  });

  it("returns the exact in-stock shade when it qualifies", async () => {
    const result = await findOptions({ type: "lipstick", shade: "royal", maxPrice: under(15_000, true) });
    expect(result.status).toBe("MATCHES");
    expect(ids(result.cards)).toEqual([[shelf.lip.product.id, shelf.lip.variants[1]!.id]]);
    expect(result.cards[0]).toMatchObject({ optionLabel: "Royal", priceRwf: 14_000 });
  });

  it("checks brand and size on the same option", async () => {
    expect((await findOptions({ type: "hair oil", brand: "calme", size: "100ML" })).cards.map((c) => c.variantId))
      .toEqual([shelf.plainOil.variants[0]!.id]);
    expect(await findOptions({ type: "hair oil", brand: "Calme", size: "50 ml" })).toEqual({ status: "EMPTY", cards: [] });
  });
});

describe("reviewed claims", () => {
  it("reports fragrance as unknown without reviewed evidence", async () => {
    const result = await findOptions({ type: "huile pour cheveux", exclusions: ["fragrance"], maxPrice: under(10_000) });
    expect(result).toEqual({ status: "MISSING_EVIDENCE", cards: [] });
    const claimed = await findOptions({ type: "hair oil", claims: ["fragrance-free"] }, { evidence: [] });
    expect(claimed).toEqual({ status: "MISSING_EVIDENCE", cards: [] });
  });

  it("matches a claim bound to the current product version and label wording", async () => {
    const evidence = [await evidenceFor(shelf.plainOil)];
    const result = await findOptions({ type: "hair oil", exclusions: ["fragrance"] }, { evidence });
    expect(result.status).toBe("MATCHES");
    expect(ids(result.cards)).toEqual([[shelf.plainOil.product.id, shelf.plainOil.variants[0]!.id]]);
  });

  it("withdraws the claim after any product save, including a price-only change", async () => {
    const evidence = [await evidenceFor(shelf.plainOil)];
    await db().product.update({ where: { id: shelf.plainOil.product.id }, data: { version: { increment: 1 } } });
    expect(await findOptions({ type: "hair oil", claims: ["fragrance-free"] }, { evidence }))
      .toEqual({ status: "MISSING_EVIDENCE", cards: [] });
  });

  it("withdraws the claim after a content change or when the wording is gone", async () => {
    const evidence = [await evidenceFor(shelf.plainOil)];
    await db().product.update({
      where: { id: shelf.plainOil.product.id },
      data: { description: "A light oil for sensitive scalps." },
    });
    expect((await findOptions({ type: "hair oil", claims: ["fragrance-free"] }, { evidence })).status).toBe("MISSING_EVIDENCE");
  });

  it("withdraws the claim after a content version bump with the wording unchanged", async () => {
    const evidence = [await evidenceFor(shelf.plainOil)];
    await db().product.update({ where: { id: shelf.plainOil.product.id }, data: { contentVersion: { increment: 1 } } });
    expect((await findOptions({ type: "hair oil", claims: ["fragrance-free"] }, { evidence })).status).toBe("MISSING_EVIDENCE");
  });

  it("binds option evidence to the option version", async () => {
    const variant = shelf.plainOil.variants[0]!;
    const evidence = [await evidenceFor(shelf.plainOil, { coversVariantIds: undefined, variantId: variant.id, variantVersion: 1 })];
    expect((await findOptions({ type: "hair oil", claims: ["fragrance-free"] }, { evidence })).status).toBe("MATCHES");
    await db().variant.update({ where: { id: variant.id }, data: { version: { increment: 1 } } });
    expect((await findOptions({ type: "hair oil", claims: ["fragrance-free"] }, { evidence })).status).toBe("MISSING_EVIDENCE");
  });

  it("uses product-wide evidence only while it covers every active option", async () => {
    const evidence = [await evidenceFor(shelf.plainOil)];
    await db().variant.create({
      data: { productId: shelf.plainOil.product.id, sku: "NZ-PLAIN-50", attributes: { size: "50 ml" }, priceRwf: 9_000n },
    });
    expect((await findOptions({ type: "hair oil", claims: ["fragrance-free"] }, { evidence })).status).toBe("MISSING_EVIDENCE");
  });

  it("does not expose versions through the public catalog response", async () => {
    const product = await getProductBySlug("plain-hair-oil");
    expect(product).not.toBeNull();
    expect(product).not.toHaveProperty("version");
    expect(product).not.toHaveProperty("contentVersion");
    expect(product).not.toHaveProperty("variantVersions");
    const page = await listProducts({ q: "hair oil" });
    for (const item of page.items) expect(item).not.toHaveProperty("contentVersion");
  });
});

describe("walking the shelf", () => {
  it("uses the scan start time for offer prices on every page", async () => {
    // Put the discounted oil on a known later page regardless of generated UUID order.
    const at = now().getTime();
    const oils = [shelf.oilCheap, shelf.oilAtCeiling].sort((a, b) => a.product.id.localeCompare(b.product.id));
    const later = oils[1]!;
    await db().offer.create({ data: {
      productId: later.product.id, campaign: "Page boundary", percentOff: 50,
      startsAt: new Date(at - 60_000), endsAt: new Date(at + 60_000), dataOrigin: "SYNTHETIC_DEMO",
    } });
    let time = at;
    const restore = setClockForTests(() => new Date(time));
    try {
      const result = await findOptions({ type: "hair oil", maxPrice: under(6_000) }, {
        pageSize: 1,
        wrapReader: (read) => async (input) => {
          if (input.after) time = at + 120_000;
          return read(input);
        },
      });
      expect(ids(result.cards)).toEqual([[later.product.id, later.variants[0]!.id]]);
    } finally {
      restore();
    }
  });

  it("walks every page to exhaustion and finds a match wherever it sits", async () => {
    let pages = 0;
    const result = await findOptions(
      { shade: "Royal" },
      { pageSize: 1, wrapReader: (read) => async (input) => { pages += 1; return read(input); } },
    );
    expect(pages).toBe(6); // six visible products, one per page; the draft is never read
    expect(ids(result.cards)).toEqual([[shelf.lip.product.id, shelf.lip.variants[1]!.id]]);
  });

  it("reports a failed second page as a read failure, not an empty shelf", async () => {
    let pages = 0;
    const result = await findOptions(
      { type: "hair oil", maxPrice: under(10_000) },
      {
        pageSize: 1,
        wrapReader: (read) => async (input) => {
          pages += 1;
          if (pages === 2) throw new Error("synthetic page failure");
          return read(input);
        },
      },
    );
    expect(result).toEqual({ status: "READ_FAILED", cards: [] });
  });

  it("reports a scan that exceeds its bound as incomplete", async () => {
    const result = await findOptions({ type: "hair oil" }, { pageSize: 1, maxPages: 2 });
    expect(result).toEqual({ status: "INCOMPLETE", cards: [] });
  });
});
