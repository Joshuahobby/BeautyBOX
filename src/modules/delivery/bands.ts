// Distance-band delivery routing (DEL-08).
//
// Pure straight-line pricing from the dispatch point (Silverback Mall, -1.968846,
// 30.102513) to the customer's confirmed pin, mapped to fixed RWF bands. No road
// routing, no Google keys, no billing account, no live provider calls.
//
// Band edges are lower-inclusive: exactly N km falls in the band that starts at N.
// A destination beyond 20 km has no automatic fee - it goes to staff review, where
// Staff -> Orders can set an order-level delivery-fee override.

import type { GeoPoint } from "@/adapters/routing/types";

export const SILVERBACK_MALL_KM_FROM = 0;

/** Fee bands in kilometres and RWF. The last band is staff review only. */
export type DeliveryBand = {
  km: { min: number; max: number | null }; // min inclusive, max exclusive when set
  feeRwf: number;
  label: string; // "0-2 km" style, for customer-facing copy
  staffReview: boolean;
};

export const DELIVERY_BANDS: DeliveryBand[] = [
  { km: { min: 0, max: 2 }, feeRwf: 1500, label: "0-2 km", staffReview: false },
  { km: { min: 2, max: 4 }, feeRwf: 2000, label: "2-4 km", staffReview: false },
  { km: { min: 4, max: 6 }, feeRwf: 2500, label: "4-6 km", staffReview: false },
  { km: { min: 6, max: 8 }, feeRwf: 3000, label: "6-8 km", staffReview: false },
  { km: { min: 8, max: 12 }, feeRwf: 3500, label: "8-12 km", staffReview: false },
  { km: { min: 12, max: 20 }, feeRwf: 4500, label: "12-20 km", staffReview: false },
  { km: { min: 20, max: null }, feeRwf: 0, label: "over 20 km", staffReview: true },
];

/** Haversine great-circle distance in metres (mean Earth radius 6,371 km). */
export function haversineMetres(a: GeoPoint, b: GeoPoint): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(Math.min(1, h)));
}

export type BandedFee = {
  band: DeliveryBand;
  distanceKm: number;
  feeRwf: number;
};

/**
 * Resolves the band and fee for a straight-line distance. Returns null only for
 * non-finite input; beyond 20 km the band is the staff-review band with no fee.
 */
export function bandForDistanceKm(distanceKm: number): BandedFee | null {
  if (!Number.isFinite(distanceKm) || distanceKm < 0) return null;
  const band = DELIVERY_BANDS.find(
    (b) => distanceKm >= b.km.min && (b.km.max === null || distanceKm < b.km.max),
  );
  if (!band) return null;
  return { band, distanceKm, feeRwf: band.staffReview ? 0 : band.feeRwf };
}

/** Band label for a charged fee, used in quote descriptions (fees are unique per band). */
export function bandLabelForFee(feeRwf: number): string | null {
  const band = DELIVERY_BANDS.find((b) => !b.staffReview && b.feeRwf === feeRwf);
  return band ? band.label : null;
}

/** Dispatch point configured for BeautyBOX Kigali delivery (DR-050). */
export const DISPATCH_POINT: GeoPoint = { lat: -1.968846, lng: 30.102513 };
