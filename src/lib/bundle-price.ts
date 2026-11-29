// The one rule for bundle savings (DR-075), shared by the checkout and the homepage so they can
// never disagree. A bundle is a set of products; each complete set in a cart takes the bundle's
// percentage off each product's regular price (rounded to the nearest RWF 100, as offers are).
// Each unit pays the better of its offer price and its bundle price: savings never stack
// (founder decision, 29 November 2026). A unit counts towards one set only. Bundles with a
// higher percentage are filled first, then in the order given; within a product, the dearest
// option is used first, so the shopper gets the larger saving.
import { offerUnitPrice } from "./offer-price";

export type BundleRule = { id: string; name: string; percentOff: number; productIds: string[] };

export type BundleLine = {
  /** A unique key per line (the variant id in a cart). */
  key: string;
  productId: string;
  quantity: number;
  /** What one unit costs without the bundle: its offer price, or its regular price. */
  unitPriceRwf: number;
  regularUnitPriceRwf: number;
};

export type BundleResult = {
  /** Saving per line key, and the bundles that gave it (with the units of the line in each). */
  lines: Map<string, { savingRwf: number; bundles: { id: string; name: string; units: number }[] }>;
  /** Complete sets per bundle that applied. */
  sets: Map<string, number>;
};

export function applyBundles(lines: BundleLine[], bundles: BundleRule[]): BundleResult {
  const remaining = new Map(lines.map((l) => [l.key, l.quantity]));
  const result: BundleResult = { lines: new Map(), sets: new Map() };
  const ordered = bundles
    .map((b, i) => ({ b, i }))
    .filter(({ b }) => b.productIds.length > 0)
    .sort((x, y) => y.b.percentOff - x.b.percentOff || x.i - y.i)
    .map(({ b }) => b);
  for (const bundle of ordered) {
    const products = [...new Set(bundle.productIds)];
    const linesOf = (productId: string) =>
      lines
        .filter((l) => l.productId === productId && (remaining.get(l.key) ?? 0) > 0)
        .sort((a, b) => b.unitPriceRwf - a.unitPriceRwf || (a.key < b.key ? -1 : 1));
    const sets = Math.min(
      ...products.map((p) => linesOf(p).reduce((n, l) => n + (remaining.get(l.key) ?? 0), 0)),
    );
    if (!(sets > 0)) continue;
    result.sets.set(bundle.id, sets);
    for (const productId of products) {
      let need = sets;
      for (const line of linesOf(productId)) {
        if (need === 0) break;
        const units = Math.min(need, remaining.get(line.key) ?? 0);
        need -= units;
        remaining.set(line.key, (remaining.get(line.key) ?? 0) - units);
        const bundleUnit = offerUnitPrice(line.regularUnitPriceRwf, bundle.percentOff);
        const saving = Math.max(0, line.unitPriceRwf - bundleUnit) * units;
        const entry = result.lines.get(line.key) ?? { savingRwf: 0, bundles: [] };
        entry.savingRwf += saving;
        entry.bundles.push({ id: bundle.id, name: bundle.name, units });
        result.lines.set(line.key, entry);
      }
    }
  }
  return result;
}

/** The price of one set: each product at the better of its current price and its bundle price. */
export function bundleSetPrice(
  items: { unitPriceRwf: number; regularUnitPriceRwf: number }[],
  percentOff: number,
): number {
  return items.reduce(
    (sum, i) => sum + Math.min(i.unitPriceRwf, offerUnitPrice(i.regularUnitPriceRwf, percentOff)),
    0,
  );
}
