import "server-only";
import { routingAdapter } from "@/adapters/registry";
import type { GeoPoint } from "@/adapters/routing/types";
import { operatingContext } from "@/modules/settings/settings";
import { bandForDistanceKm } from "./bands";
import { isInsideCoverage, parseCoverage } from "./coverage";

// Delivery location check (CC-31, DR-093) for the shop's "Deliver to" picker. It answers
// "do you deliver here, and what does it cost?" before there is a checkout, with the same
// coverage polygon, routing adapter and limits as the checkout quote (quote.ts), so the
// header and checkout agree. Only distance bands are priced here: they are local maths
// with no provider call. Nothing is stored, and it is not a quote: checkout still prices
// the confirmed pin before payment.

export type DeliveryCheckStatus =
  "DELIVERABLE" | "STAFF_REVIEW" | "OUTSIDE_COVERAGE";

export type DeliveryCheck = {
  status: DeliveryCheckStatus;
  /** The distance-band fee when the shop prices by bands (DR-076); otherwise null. */
  feeRwf: number | null;
  /** The band's customer-facing label ("2-4 km"), with feeRwf. */
  bandLabel: string | null;
};

const OUTSIDE: DeliveryCheck = {
  status: "OUTSIDE_COVERAGE",
  feeRwf: null,
  bandLabel: null,
};

export async function checkDeliveryLocation(
  point: GeoPoint,
): Promise<DeliveryCheck> {
  const ctx = await operatingContext();
  if (!isInsideCoverage(point, parseCoverage(ctx.tariff.coverageRules))) {
    return OUTSIDE;
  }
  const adapter = routingAdapter();
  // Road-distance pricing (Google, or the fake test router) needs a route call, which
  // is made only for a real checkout quote. The fee is then shown at checkout.
  if (adapter.provider !== "BANDS") {
    return { status: "DELIVERABLE", feeRwf: null, bandLabel: null };
  }
  const origin = {
    lat: Number(ctx.location.lat),
    lng: Number(ctx.location.lng),
  };
  const route = await adapter.route(origin, point);
  if (route.kind === "REQUIRES_REVIEW") {
    return { status: "STAFF_REVIEW", feeRwf: null, bandLabel: null };
  }
  if (
    route.kind !== "OK" ||
    route.distanceMetres > ctx.tariff.maxDistanceMetres
  ) {
    return OUTSIDE;
  }
  const banded = bandForDistanceKm(route.distanceMetres / 1000);
  if (!banded || banded.band.staffReview) return OUTSIDE;
  return {
    status: "DELIVERABLE",
    feeRwf: banded.feeRwf,
    bandLabel: banded.band.label,
  };
}
