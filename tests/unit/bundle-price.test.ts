import { describe, expect, it } from "vitest";
import { applyBundles, bundleSetPrice, type BundleLine } from "@/lib/bundle-price";

// DR-075: the one rule for bundle savings, shared by the checkout and the homepage.
const line = (key: string, productId: string, quantity: number, regular: number, unit = regular): BundleLine => ({
  key,
  productId,
  quantity,
  unitPriceRwf: unit,
  regularUnitPriceRwf: regular,
});
const glow = { id: "glow", name: "Glow", percentOff: 10, productIds: ["cleanser", "cream"] };

describe("applyBundles", () => {
  it("takes the percentage off each product in a complete set, rounded to RWF 100", () => {
    const r = applyBundles([line("a", "cleanser", 1, 15450), line("b", "cream", 1, 16480)], [glow]);
    expect(r.sets.get("glow")).toBe(1);
    expect(r.lines.get("a")!.savingRwf).toBe(15450 - 13900);
    expect(r.lines.get("b")!.savingRwf).toBe(16480 - 14800);
    expect(r.lines.get("a")!.bundles).toEqual([{ id: "glow", name: "Glow", units: 1 }]);
  });

  it("needs every product, and counts complete sets only", () => {
    expect(applyBundles([line("a", "cleanser", 3, 15000)], [glow]).lines.size).toBe(0);
    const r = applyBundles([line("a", "cleanser", 3, 15000), line("b", "cream", 2, 10000)], [glow]);
    expect(r.sets.get("glow")).toBe(2);
    expect(r.lines.get("a")!.savingRwf).toBe(2 * 1500); // the third cleanser pays full price
    expect(r.lines.get("b")!.savingRwf).toBe(2 * 1000);
  });

  it("gives each unit the better of its offer price and its bundle price, never both", () => {
    // The cleanser is on a 20% offer (12,000), better than 10% in the bundle (13,500).
    const r = applyBundles([line("a", "cleanser", 1, 15000, 12000), line("b", "cream", 1, 10000)], [glow]);
    expect(r.lines.get("a")?.savingRwf ?? 0).toBe(0);
    expect(r.lines.get("b")!.savingRwf).toBe(1000);
    // A 5% offer (14,300) is worse than the bundle: the bundle price wins.
    const r2 = applyBundles([line("a", "cleanser", 1, 15000, 14300), line("b", "cream", 1, 10000)], [glow]);
    expect(r2.lines.get("a")!.savingRwf).toBe(14300 - 13500);
  });

  it("uses a unit in one set only, filling the higher percentage first", () => {
    const lipSet = { id: "lips", name: "Lips", percentOff: 20, productIds: ["cleanser", "lip"] };
    const r = applyBundles(
      [line("a", "cleanser", 1, 10000), line("b", "cream", 1, 10000), line("c", "lip", 1, 10000)],
      [glow, lipSet],
    );
    expect(r.sets.get("lips")).toBe(1);
    expect(r.sets.has("glow")).toBe(false);
    expect(r.lines.get("a")!.savingRwf).toBe(2000);
    expect(r.lines.has("b")).toBe(false);
  });

  it("uses the dearest option of a product first", () => {
    const r = applyBundles(
      [line("cheap", "cleanser", 1, 8000), line("dear", "cleanser", 1, 12000), line("b", "cream", 1, 10000)],
      [glow],
    );
    expect(r.lines.get("dear")!.savingRwf).toBe(1200);
    expect(r.lines.has("cheap")).toBe(false);
  });
});

describe("bundleSetPrice", () => {
  it("prices one set as the cart does", () => {
    expect(
      bundleSetPrice(
        [
          { unitPriceRwf: 15450, regularUnitPriceRwf: 15450 },
          { unitPriceRwf: 13200, regularUnitPriceRwf: 16480 }, // on a 20% offer: keeps 13,200
          { unitPriceRwf: 15450, regularUnitPriceRwf: 15450 },
        ],
        10,
      ),
    ).toBe(13900 + 13200 + 13900);
  });
});
