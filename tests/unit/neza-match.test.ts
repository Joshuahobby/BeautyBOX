import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicProduct, ShelfPage, ShelfRecord } from "@/modules/catalog/catalog";

// Neza task 2, logic only: a synthetic in-memory shelf stands in for the catalog snapshot.
// The integration suite (tests/integration/neza-match.test.ts) covers the real reads.

let pages: ShelfRecord[][] = [];
let failAt: number | null = null;

vi.mock("@/modules/catalog/catalog", () => ({
  searchTermsForQuery: (q: string) => [q.trim().toLowerCase()],
  readShelfSnapshot: async <T,>(fn: (read: (input: { after: string | null }) => Promise<ShelfPage>) => Promise<T>) => {
    let index = 0;
    return fn(async () => {
      if (failAt === index) throw new Error("synthetic read failure");
      const records = pages[index] ?? [];
      index += 1;
      return { records, nextAfter: index < pages.length ? `page-${index}` : null };
    });
  },
}));

const { findOptions, optionHref } = await import("@/modules/neza/match");

function record(
  id: string,
  title: string,
  variants: { id: string; priceRwf: number; isAvailable?: boolean; attributes?: Record<string, string> }[],
  extra: Partial<PublicProduct> = {},
): ShelfRecord {
  return {
    version: 1,
    contentVersion: 1,
    variantVersions: Object.fromEntries(variants.map((v) => [v.id, 1])),
    product: {
      id,
      slug: title.toLowerCase().replace(/\s+/g, "-"),
      title,
      brand: "Synthetic",
      categorySlug: "hair",
      categoryTitle: "Hair care",
      description: "Synthetic.",
      packSize: null,
      optionLabel: null,
      isDemo: true,
      images: [],
      offer: null,
      variants: variants.map((v) => ({
        id: v.id,
        sku: v.id,
        attributes: v.attributes ?? {},
        priceRwf: v.priceRwf,
        regularPriceRwf: null,
        isAvailable: v.isAvailable ?? true,
        imageUrl: null,
      })),
      ...extra,
    },
  };
}

beforeEach(() => {
  pages = [];
  failAt = null;
});

describe("findOptions", () => {
  it("matches oil and oils without treating oily as a product type", async () => {
    pages = [[
      record("p-1", "Cleanser for Oily Hair", [{ id: "v-1", priceRwf: 500 }]),
      record("p-2", "Hair Oils", [{ id: "v-2", priceRwf: 500 }]),
    ]];
    expect((await findOptions({ type: "huile" })).cards.map((c) => c.variantId)).toEqual(["v-2"]);
  });

  it("preserves decimal sizes and accepts French decimal commas", async () => {
    pages = [[record("p-1", "Serum", [
      { id: "large", priceRwf: 900, attributes: { size: "15 ml" } },
      { id: "small", priceRwf: 400, attributes: { size: "1.5 ml" } },
    ])]];
    for (const size of ["1.5 ml", "1,5ML"]) {
      expect((await findOptions({ size })).cards.map((c) => c.variantId)).toEqual(["small"]);
    }
  });

  it("finds the only match on page two after walking to exhaustion", async () => {
    pages = [
      [record("p-1", "Hair Oil", [{ id: "v-1", priceRwf: 10_000 }])],
      [record("p-2", "Hair Oil", [{ id: "v-2", priceRwf: 9_999 }])],
    ];
    const result = await findOptions({ type: "hair oil", maxPrice: { rwf: 10_000, inclusive: false } });
    expect(result).toEqual({
      status: "MATCHES",
      cards: [
        {
          productId: "p-2",
          variantId: "v-2",
          title: "Hair Oil",
          brand: "Synthetic",
          optionLabel: "Standard",
          href: "/products/hair-oil?option=v-2",
          priceRwf: 9_999,
          isDemo: true,
        },
      ],
    });
  });

  it("fails closed when the second page cannot be read", async () => {
    pages = [[record("p-1", "Hair Oil", [{ id: "v-1", priceRwf: 5_000 }])], []];
    failAt = 1;
    expect(await findOptions({ type: "hair oil" })).toEqual({ status: "READ_FAILED", cards: [] });
  });

  it("orders equally relevant options by product then option ID and caps at three", async () => {
    pages = [
      [
        record("p-d", "Hair Oil", [{ id: "v-d", priceRwf: 1_000 }]),
        record("p-b", "Hair Oil", [{ id: "v-b", priceRwf: 1_000 }]),
      ],
      [
        record("p-c", "Hair Oil", [{ id: "v-c", priceRwf: 1_000 }]),
        record("p-a", "Hair Oil", [{ id: "v-a", priceRwf: 1_000 }]),
      ],
    ];
    const result = await findOptions({ type: "hair oil" });
    expect(result.cards.map((c) => c.productId)).toEqual(["p-a", "p-b", "p-c"]);
  });

  it("ranks a title match above a category-only match", async () => {
    pages = [[
      record("p-a", "Argan Treatment", [{ id: "v-a", priceRwf: 1_000 }]),
      record("p-z", "Hair Serum", [{ id: "v-z", priceRwf: 1_000 }]),
    ]];
    const result = await findOptions({ type: "hair" });
    expect(result.cards.map((c) => c.productId)).toEqual(["p-z", "p-a"]);
  });

  it("selects the shade that is available within budget, never a sold-out one", async () => {
    pages = [[
      record("p-lip", "Lipstick", [
        { id: "v-cheap", priceRwf: 5_000, isAvailable: false, attributes: { shade: "Brownie" } },
        { id: "v-dear", priceRwf: 14_000, attributes: { shade: "Brownie" } },
      ]),
    ]];
    expect(await findOptions({ type: "lipstick", maxPrice: { rwf: 10_000, inclusive: true } }))
      .toEqual({ status: "EMPTY", cards: [] });
    const result = await findOptions({ type: "rouge à lèvres", shade: "brownie" });
    expect(result.cards.map((c) => [c.variantId, c.optionLabel, c.priceRwf])).toEqual([["v-dear", "Brownie", 14_000]]);
  });

  it("honours inclusive and exclusive floors", async () => {
    pages = [[record("p-1", "Hair Oil", [{ id: "v-1", priceRwf: 5_000 }])]];
    expect((await findOptions({ type: "hair oil", minPrice: { rwf: 5_000, inclusive: true } })).status).toBe("MATCHES");
    expect((await findOptions({ type: "hair oil", minPrice: { rwf: 5_000, inclusive: false } })).status).toBe("EMPTY");
  });

  it("keeps an unknown claim or exclusion unknown", async () => {
    pages = [[record("p-1", "Hair Oil", [{ id: "v-1", priceRwf: 5_000 }])]];
    expect(await findOptions({ type: "hair oil", claims: ["miracle"] })).toEqual({ status: "MISSING_EVIDENCE", cards: [] });
    expect(await findOptions({ type: "hair oil", exclusions: ["silicone"] })).toEqual({ status: "MISSING_EVIDENCE", cards: [] });
  });

  it("reports an over-long scan as incomplete", async () => {
    pages = [[], [], []];
    expect(await findOptions({ type: "hair oil" }, { maxPages: 2 })).toEqual({ status: "INCOMPLETE", cards: [] });
  });

  it("does not treat a widened synonym as the requested type", async () => {
    pages = [[record("p-1", "Body Cream", [{ id: "v-1", priceRwf: 5_000 }], { categoryTitle: "Body" })]];
    expect(await findOptions({ type: "huile" })).toEqual({ status: "EMPTY", cards: [] });
  });

  it("finds a printed French product name from the English or French type word", async () => {
    pages = [[
      record("p-1", "Eau de Parfum Nuit", [{ id: "v-1", priceRwf: 30_000 }], { categoryTitle: "Fragrance" }),
      record("p-2", "Raw Shea Butter", [{ id: "v-2", priceRwf: 6_000 }], { categoryTitle: "Body" }),
      record("p-3", "Body Lotion", [{ id: "v-3", priceRwf: 4_000 }], { categoryTitle: "Body" }),
    ]];
    expect((await findOptions({ type: "perfume" })).cards.map((c) => c.variantId)).toEqual(["v-1"]);
    expect((await findOptions({ type: "beurre de karité" })).cards.map((c) => c.variantId)).toEqual(["v-2"]);
    expect((await findOptions({ type: "shea butter" })).cards.map((c) => c.variantId)).toEqual(["v-2"]);
  });

  it("encodes the exact option link", () => {
    expect(optionHref("a b", "v/1")).toBe("/products/a%20b?option=v%2F1");
  });
});
