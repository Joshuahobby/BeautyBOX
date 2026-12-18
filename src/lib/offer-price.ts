// The one rule for an offer price (DR-073), shared by checkout and every display so they can
// never disagree: the regular price less the percentage, rounded to the nearest RWF 100 (as
// in the marketplace design). An offer that would not lower the price has no effect.
// The SQL in src/modules/catalog/offers.ts (offerPriceSql) computes the same value.

export function offerUnitPrice(regularRwf: number, percentOff: number): number {
  if (!percentOff) return regularRwf;
  const discounted = Math.round((regularRwf * (100 - percentOff)) / 10000) * 100;
  return discounted >= 1 && discounted < regularRwf ? discounted : regularRwf;
}

export type DiscountBand = "NORMAL" | "WARN" | "STEP_UP";

// Seller discount guard rails (spec §1.2 goal 4): above 20% the seller confirms the RWF preview;
// at or above 50% they also confirm with a Step-Up code. The staff offer list flags the same bands.
export function discountBand(percentOff: number): DiscountBand {
  return percentOff >= 50 ? "STEP_UP" : percentOff > 20 ? "WARN" : "NORMAL";
}
