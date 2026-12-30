import { describe, expect, it } from "vitest";
import { mayHandlePaidOrders, takesNewOrders, type ShopStanding } from "@/modules/vendors/standing";

// The two questions asked of a marketplace shop (DR-214, DR-219): may it still be given an order, and may it
// still handle the orders shoppers have already paid for.

const shop = (over: Partial<ShopStanding> = {}): ShopStanding => ({ type: "THIRD_PARTY", status: "APPROVED", isActive: true, isPaused: false, ownerPausedAt: null, ...over });
const PAUSED_AT = new Date("2026-12-30T08:00:00Z");

describe("takesNewOrders", () => {
  it("is true only for an approved, switched-on shop that is not paused", () => {
    expect(takesNewOrders(shop())).toBe(true);
    for (const status of ["CLOSED", "SUSPENDED", "REJECTED", "PENDING_APPROVAL", "DRAFT"]) expect(takesNewOrders(shop({ status }))).toBe(false);
    expect(takesNewOrders(shop({ isActive: false }))).toBe(false);
    // Paused by BeautyBOX and paused by its owner alike: a paused shop takes no new orders.
    expect(takesNewOrders(shop({ isPaused: true }))).toBe(false);
    expect(takesNewOrders(shop({ isPaused: true, ownerPausedAt: PAUSED_AT }))).toBe(false);
    // A suspension also pauses the shop.
    expect(takesNewOrders(shop({ status: "SUSPENDED", isPaused: true }))).toBe(false);
  });

  it("differs from handling paid orders only for a shop its owner paused", () => {
    const ownerPaused = shop({ isPaused: true, ownerPausedAt: PAUSED_AT });
    expect(mayHandlePaidOrders(ownerPaused)).toBe(true);
    expect(takesNewOrders(ownerPaused)).toBe(false);
    for (const other of [shop(), shop({ isPaused: true }), shop({ status: "SUSPENDED", isPaused: true }), shop({ status: "CLOSED" }), shop({ isActive: false })]) {
      expect(takesNewOrders(other)).toBe(mayHandlePaidOrders(other));
    }
  });
});
