import { describe, expect, it } from "vitest";
import { offerUnitPrice } from "@/lib/offer-price";

// DR-073: the one rule for an offer price, shared by checkout and every display.
describe("offerUnitPrice", () => {
  it("takes the percentage off and rounds to the nearest RWF 100", () => {
    expect(offerUnitPrice(18000, 25)).toBe(13500);
    expect(offerUnitPrice(35000, 20)).toBe(28000);
    expect(offerUnitPrice(14000, 15)).toBe(11900);
    expect(offerUnitPrice(8500, 15)).toBe(7200); // 7,225 -> 7,200
  });
  it("leaves the price alone without an offer, or when rounding would not lower it", () => {
    expect(offerUnitPrice(15000, 0)).toBe(15000);
    expect(offerUnitPrice(500, 5)).toBe(500);
    expect(offerUnitPrice(100, 40)).toBe(100);
  });
});
