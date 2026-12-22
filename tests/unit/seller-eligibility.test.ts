import { describe, expect, it } from "vitest";
import { ProductModerationState, SellerStatus, SellerType } from "@/generated/prisma/enums";
import { isProductModerationVisible, isSellerSellable } from "@/modules/inventory/eligibility";

const live = { status: "APPROVED", isActive: true, isPaused: false } as const;

describe("seller eligibility", () => {
  for (const type of Object.values(SellerType)) {
    for (const status of Object.values(SellerStatus)) {
      for (const isActive of [false, true]) {
        for (const isPaused of [false, true]) {
          for (const visibleToShoppers of [false, true]) {
            it.each([false, true])(
              `${type} ${status} active=${isActive} paused=${isPaused} visible=${visibleToShoppers} marketplace=%s`,
              (marketplaceEnabled) => {
                const seller = { type, status, isActive, isPaused, visibleToShoppers };
                // DR-183: a third-party shop needs both switches; BeautyBOX's own shop needs neither.
                const typeAllowed = type === "FIRST_PARTY" || (marketplaceEnabled && visibleToShoppers);
                expect(isSellerSellable(seller, { marketplaceEnabled })).toBe(
                  typeAllowed && status === "APPROVED" && isActive && !isPaused,
                );
              },
            );
          }
        }
      }
    }
  }

  it("keeps a third-party shop hidden until it is made visible to shoppers, even with the marketplace open", () => {
    const shop = { ...live, type: "THIRD_PARTY" } as const;
    expect(isSellerSellable({ ...shop, visibleToShoppers: false }, { marketplaceEnabled: true })).toBe(false);
    expect(isSellerSellable({ ...shop, visibleToShoppers: true }, { marketplaceEnabled: true })).toBe(true);
    expect(isSellerSellable({ ...shop, visibleToShoppers: true }, { marketplaceEnabled: false })).toBe(false);
  });

  it("keeps BeautyBOX's own shop sellable whatever its visibleToShoppers value", () => {
    const own = { ...live, type: "FIRST_PARTY" } as const;
    for (const marketplaceEnabled of [false, true]) {
      for (const visibleToShoppers of [false, true]) {
        expect(isSellerSellable({ ...own, visibleToShoppers }, { marketplaceEnabled })).toBe(true);
      }
    }
  });

  it.each(Object.values(ProductModerationState))("moderation %s", (state) => {
    expect(isProductModerationVisible(state)).toBe(["NOT_REQUIRED", "APPROVED"].includes(state));
  });
});
