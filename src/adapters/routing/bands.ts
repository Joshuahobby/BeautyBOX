import type { GeoPoint, RouteResult, RoutingAdapter } from "./types";
import {
  DISPATCH_POINT,
  bandForDistanceKm,
  haversineMetres,
} from "@/modules/delivery/bands";

// Distance-band routing (ROUTING_PROVIDER=bands): a straight-line fee from
// Silverback Mall with no road routing, no Google keys and no live calls.
// Destinations beyond 20 km require a staff-set delivery fee (Staff -> Orders)
// and cannot be paid for through self-service checkout.
export class BandsRoutingAdapter implements RoutingAdapter {
  readonly provider = "BANDS" as const;

  async route(origin: GeoPoint, destination: GeoPoint): Promise<RouteResult> {
    const distanceMetres = Math.round(haversineMetres(DISPATCH_POINT, destination));
    const banded = bandForDistanceKm(distanceMetres / 1000);
    if (!banded) {
      return {
        kind: "UNAVAILABLE",
        reason: "Invalid destination",
      };
    }
    if (banded.band.staffReview) {
      return { kind: "REQUIRES_REVIEW", distanceMetres };
    }
    return {
      kind: "OK",
      distanceMetres,
      durationSeconds: null,
      attribution: null,
      evidenceRef: null,
    };
  }
}
