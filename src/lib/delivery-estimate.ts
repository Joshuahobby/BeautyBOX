import {
  bandForDistanceKm,
  DISPATCH_POINT,
  haversineMetres,
} from "@/modules/delivery/bands";
import type { Point } from "@/lib/types";

export type DeliveryEstimate = {
  feeRwf: number;
  bandLabel: string;
  distanceKm: number;
  staffReview: boolean;
};

/**
 * Computes the straight-line distance-band delivery estimate from Silverback Mall
 * for a given point, or returns null for non-finite coordinates.
 */
export function estimateDeliveryFee(point: Point): DeliveryEstimate | null {
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) {
    return null;
  }
  const distanceKm = haversineMetres(DISPATCH_POINT, point) / 1000;
  const resolved = bandForDistanceKm(distanceKm);
  if (!resolved) return null;
  return {
    feeRwf: resolved.feeRwf,
    bandLabel: resolved.band.label,
    distanceKm,
    staffReview: resolved.band.staffReview,
  };
}
