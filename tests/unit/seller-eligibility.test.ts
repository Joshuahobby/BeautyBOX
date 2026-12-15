import { describe, expect, it } from "vitest";
import { ProductModerationState, SellerStatus, SellerType } from "@/generated/prisma/enums";
import { isProductModerationVisible, isSellerSellable } from "@/modules/inventory/eligibility";

describe("seller eligibility", () => {
  for (const type of Object.values(SellerType)) {
    for (const status of Object.values(SellerStatus)) {
      for (const isActive of [false, true]) {
        for (const isPaused of [false, true]) {
          it.each([false, true])(
            `${type} ${status} active=${isActive} paused=${isPaused} marketplace=%s`,
            (marketplaceEnabled) => {
              const seller = { type, status, isActive, isPaused };
              const allowedTypes = marketplaceEnabled ? ["FIRST_PARTY", "THIRD_PARTY"] : ["FIRST_PARTY"];
              expect(isSellerSellable(seller, { marketplaceEnabled })).toBe(
                allowedTypes.includes(type) && status === "APPROVED" && isActive && !isPaused,
              );
            },
          );
        }
      }
    }
  }

  it.each(Object.values(ProductModerationState))("moderation %s", (state) => {
    expect(isProductModerationVisible(state)).toBe(["NOT_REQUIRED", "APPROVED"].includes(state));
  });
});
