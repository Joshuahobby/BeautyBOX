import { describe, expect, it, vi } from "vitest";
import {
  computeAddedDelta,
  filterAvailableDropItems,
  runGroupedCartAdd,
} from "@/app/(shop)/home/cart";
import { pickVisibleOriginRect, type BagDropPayload } from "@/lib/bag-drop";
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
  it("emits one grouped bag drop for a 3-item bundle after all lines succeed", async () => {
    const emitted: BagDropPayload[] = [];
    const counts: Record<string, number> = {};
    const setLine = vi.fn(async (variantId: string, qty: number) => {
      counts[variantId] = qty;
      return makeCart(counts);
    });

    const ok = await runGroupedCartAdd({
      cart: makeCart({}),
      variantIds: ["v1", "v2", "v3"],
      setLine,
      dropItems: [
        { title: "Cleanser", imageUrl: "/c.webp" },
        { title: "Lip Hue", imageUrl: "/l.webp" },
        { title: "Sun Cream", imageUrl: "/s.webp" },
      ],
      emit: (payload) => emitted.push(payload),
    });

    expect(ok).toBe(true);
    expect(setLine).toHaveBeenCalledTimes(3);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.addedCount).toBe(3);
    expect(emitted[0]!.items).toHaveLength(3);
  });

  it("suppresses bag drop when item 2 of a 3-item bundle fails (partial failure)", async () => {
    const emitted: BagDropPayload[] = [];
    const setLine = vi.fn(async (variantId: string, qty: number) => {
      if (variantId === "v2") throw new Error("out of stock");
      return makeCart({ [variantId]: qty });
    });

    await expect(
      runGroupedCartAdd({
        cart: makeCart({}),
        variantIds: ["v1", "v2", "v3"],
        setLine,
        dropItems: [
          { title: "Cleanser", imageUrl: "/c.webp" },
          { title: "Lip Hue", imageUrl: "/l.webp" },
          { title: "Sun Cream", imageUrl: "/s.webp" },
        ],
        emit: (payload) => emitted.push(payload),
      }),
    ).rejects.toThrow("out of stock");

    expect(emitted).toHaveLength(0);
  });

  it("computes positive added delta only for increases and 0 for decrements or unchanged quantities", () => {
    expect(computeAddedDelta(1, 2)).toBe(1);
    expect(computeAddedDelta(0, 3)).toBe(3);
    expect(computeAddedDelta(2, 1)).toBe(0);
    expect(computeAddedDelta(1, 0)).toBe(0);
    expect(computeAddedDelta(2, 2)).toBe(0);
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
      getBoundingClientRect: () => ({ left: 40, top: 420, width: 160, height: 48 }),
    } as unknown as Element;

    expect(pickVisibleOriginRect(hiddenImg, visibleButton)).toEqual({
      left: 40,
      top: 420,
      width: 160,
      height: 48,
    });
  });
});
