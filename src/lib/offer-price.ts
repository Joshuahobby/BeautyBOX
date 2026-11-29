// The one rule for an offer price (DR-073), shared by checkout and every display so they can
// never disagree: the regular price less the percentage, rounded to the nearest RWF 100 (as
// in the marketplace design). An offer that would not lower the price has no effect.
// The SQL in src/modules/catalog/offers.ts (offerPriceSql) computes the same value.

export function offerUnitPrice(regularRwf: number, percentOff: number): number {
  if (!percentOff) return regularRwf;
  const discounted = Math.round((regularRwf * (100 - percentOff)) / 10000) * 100;
  return discounted >= 1 && discounted < regularRwf ? discounted : regularRwf;
}
