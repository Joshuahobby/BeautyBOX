import type { StaffOfferableProduct } from "@/modules/catalog/offers";
import { offerUnitPrice } from "@/lib/offer-price";
import { bundleSetPrice } from "@/lib/bundle-price";
import { formatRwf } from "@/modules/shared/money";

export function priceRange(min: number, max: number) {
  return min === max ? formatRwf(min) : `${formatRwf(min)} – ${formatRwf(max)}`;
}

/** A one-set estimate at one instant, using the checkout's rounding and better-offer rule. */
export function bundlePreview(
  ids: string[],
  products: StaffOfferableProduct[],
  percent: number,
  at: string,
) {
  const byId = new Map(products.map((p) => [p.id, p]));
  const selected = ids.map((id) => byId.get(id));
  const flags: string[] = [];
  if (selected.some((p) => !p))
    flags.push("Contains an archived or unavailable product");
  const found = selected.filter((p): p is StaffOfferableProduct => Boolean(p));
  if (found.some((p) => !p.published)) flags.push("Contains a draft product");
  if (found.some((p) => p.availableStock === 0))
    flags.push("A product is out of stock");
  if (found.some((p) => p.minPriceRwf <= 0))
    flags.push("A product has no active price");
  if (percent > 20) flags.push("Above 20% · check margins");
  const instant = Date.parse(at);
  const priced = found.map((p) => {
    const offer = p.activeOffers.find(
      (o) =>
        Date.parse(o.startsAt) <= instant && Date.parse(o.endsAt) > instant,
    );
    return { p, percent: offer?.percentOff ?? 0 };
  });
  const minItems = priced.map(({ p, percent: off }) => ({
    regularUnitPriceRwf: p.minPriceRwf,
    unitPriceRwf: offerUnitPrice(p.minPriceRwf, off),
  }));
  const maxItems = priced.map(({ p, percent: off }) => ({
    regularUnitPriceRwf: p.maxPriceRwf,
    unitPriceRwf: offerUnitPrice(p.maxPriceRwf, off),
  }));
  const complete =
    ids.length >= 2 &&
    found.length === ids.length &&
    found.every((p) => p.minPriceRwf > 0);
  return {
    flags,
    complete,
    regularMin: found.reduce((sum, p) => sum + p.minPriceRwf, 0),
    regularMax: found.reduce((sum, p) => sum + p.maxPriceRwf, 0),
    setMin: bundleSetPrice(minItems, percent),
    setMax: bundleSetPrice(maxItems, percent),
    availableSets:
      complete && found.every((p) => p.published)
        ? Math.min(...found.map((p) => p.availableStock))
        : 0,
    hasBetterOffer: priced.some((p) => p.percent > percent),
  };
}
