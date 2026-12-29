import { describe, expect, it } from "vitest";
import {
  remainingIndexes,
  filterAvailableDropItems,
} from "@/app/(shop)/home/cart";
import { pickVisibleOriginRect } from "@/lib/bag-drop";
import type { Cart } from "@/lib/types";

function makeCart(quantities: Record<string, number>): Cart {
  return {
    id: "cart-1",
    version: 1,
    lines: Object.entries(quantities).map(([variantId, quantity]) => ({
      variantId,
      productSlug: variantId,
      title: variantId,
      sku: variantId,
      attributes: {},
      quantity,
      unitPriceRwf: 5000,
      regularUnitPriceRwf: null,
      offerPercentOff: null,
      previousUnitPriceRwf: null,
      bundleSavingRwf: 0,
      bundleNames: [],
      lineTotalRwf: 5000 * quantity,
      availableQuantity: 10,
      issues: [],
    })),
    subtotalRwf: 5000,
    currency: "RWF",
    expiresAt: "2026-12-27T00:00:00Z",
    canCheckout: true,
    paymentPending: false,
    checkoutId: null,
    savedForLater: null,
  };
}

describe("storefront add-to-cart bag-drop grouping", () => {
  it("retries missing units only, accounting for an undo between attempts", () => {
    const ids = ["a", "a", "b"];
    expect(remainingIndexes(ids, [2, 3], makeCart({ a: 3 }))).toEqual([2]);
    expect(remainingIndexes(ids, [2, 3], makeCart({ a: 2 }))).toEqual([1, 2]);
    expect(remainingIndexes(ids, [2, 3], makeCart({ a: 1 }))).toEqual([
      0, 1, 2,
    ]);
  });

  it("filters multi-item dropItems strictly to entries with an available variant", () => {
    const entries = [
      { id: "p1", name: "Cleanser", variantId: "v1", img: "/c.webp" },
      { id: "p2", name: "Out of stock", variantId: null, img: "/o.webp" },
      { id: "p3", name: "Lip Hue", variantId: "v3", img: "/l.webp" },
    ];
    const filtered = filterAvailableDropItems(
      entries,
      (e) => e.variantId,
      (e) => ({ title: e.name, imageUrl: e.img }),
    );
    expect(filtered).toEqual([
      { title: "Cleanser", imageUrl: "/c.webp" },
      { title: "Lip Hue", imageUrl: "/l.webp" },
    ]);
  });

  it("falls back to the visible element rect when the primary image is hidden (0x0)", () => {
    const hiddenImg = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
    } as unknown as Element;
    const visibleButton = {
      getBoundingClientRect: () => ({
        left: 40,
        top: 420,
        width: 160,
        height: 48,
      }),
    } as unknown as Element;

    expect(pickVisibleOriginRect(hiddenImg, visibleButton)).toEqual({
      left: 40,
      top: 420,
      width: 160,
      height: 48,
    });
  });
});
