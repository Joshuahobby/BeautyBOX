import { describe, expect, it, vi } from "vitest";
import { computeAddedDelta, runGroupedCartAdd } from "@/app/(shop)/home/cart";
import type { BagDropPayload } from "@/lib/bag-drop";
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
});
