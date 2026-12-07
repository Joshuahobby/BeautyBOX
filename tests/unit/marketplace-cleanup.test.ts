import { describe, expect, it } from "vitest";
import { activeDepartments, DEPARTMENTS, FAQS } from "@/content/marketplace";
import { campaignState, type MarketItem } from "@/lib/marketplace";
import { buildNav } from "@/lib/market-nav";

function sampleItem(overrides: Partial<MarketItem>): MarketItem {
  return {
    id: "real-1",
    slug: "chroma-beauty-lipstick",
    href: "/products/chroma-beauty-lipstick",
    name: "Chroma Beauty Lipstick",
    brand: "Her Majesty",
    dept: "makeup",
    deptLabel: "Makeup",
    type: "Makeup",
    categorySlug: "makeup",
    size: "4 g",
    price: 15000,
    offerPct: 0,
    offerCampaign: null,
    img: null,
    tint: "butter",
    rank: 1,
    age: 1,
    isNew: false,
    low: false,
    local: false,
    variants: [{ id: "v-1", label: "Default", priceRwf: 15000, available: true }],
    shaded: false,
    chooseLabel: "Choose option",
    ...overrides,
  };
}

describe("storefront post-withdrawal cleanup", () => {
  it("hides unstocked departments and withdrawn demo filters while keeping stocked departments", () => {
    const items = [
      sampleItem({ id: "real-1", dept: "makeup", categorySlug: "makeup" }),
      sampleItem({ id: "real-2", dept: "skin", deptLabel: "Skincare", categorySlug: "skincare" }),
    ];
    expect(activeDepartments(items).map((d) => d.id)).toEqual(["skin", "makeup"]);
    expect(activeDepartments([])).toEqual(DEPARTMENTS);

    const nav = buildNav(items, campaignState(Date.UTC(2026, 11, 7, 10, 0, 0)));
    const ids = nav.entries.map((e) => e.id);
    expect(ids).toContain("skin");
    expect(ids).toContain("makeup");
    expect(ids).not.toContain("hair");
    expect(ids).not.toContain("braids");
    expect(ids).not.toContain("nails");
    expect(ids).not.toContain("local");
  });

  it("describes Kigali straight-line distance-band fees instead of road distance in homepage FAQs", () => {
    const feeFaq = FAQS.find((f) => f.q.includes("delivery fee"));
    expect(feeFaq?.a).toContain("straight-line distance band");
    expect(feeFaq?.a).not.toContain("road distance");
  });
});
