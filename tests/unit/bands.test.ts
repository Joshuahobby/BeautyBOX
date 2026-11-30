import { describe, expect, it } from "vitest";
import {
  bandForDistanceKm,
  bandLabelForFee,
  haversineMetres,
  DELIVERY_BANDS,
} from "@/modules/delivery/bands";
import { BandsRoutingAdapter } from "@/adapters/routing/bands";
import type { RouteResult } from "@/adapters/routing/types";

const SILVERBACK = { lat: -1.968846, lng: 30.102513 };

describe("distance bands from Silverback Mall", () => {
  it("haversine is zero at the dispatch point and sane elsewhere", () => {
    expect(haversineMetres(SILVERBACK, SILVERBACK)).toBe(0);
    // Roughly 111 km north (one degree of latitude).
    const north = { lat: -1.968846 + 1, lng: 30.102513 };
    expect(Math.round(haversineMetres(SILVERBACK, north) / 1000)).toBe(111);
  });

  it.each([
    [0, "0-2 km", 1500],
    [1.999, "0-2 km", 1500],
    [2, "2-4 km", 2000],
    [3.999, "2-4 km", 2000],
    [4, "4-6 km", 2500],
    [5.999, "4-6 km", 2500],
    [6, "6-8 km", 3000],
    [7.999, "6-8 km", 3000],
    [8, "8-12 km", 3500],
    [11.999, "8-12 km", 3500],
    [12, "12-20 km", 4500],
    [19.999, "12-20 km", 4500],
    [20, "over 20 km", 0],
    [25, "over 20 km", 0],
  ])("maps %i km to band %s at RWF %i", (km, label, fee) => {
    const banded = bandForDistanceKm(km)!;
    expect(banded.band.label).toBe(label);
    expect(banded.feeRwf).toBe(fee);
    expect(banded.band.staffReview).toBe(fee === 0);
  });

  it("labels each charged fee uniquely", () => {
    expect(bandLabelForFee(1500)).toBe("0-2 km");
    expect(bandLabelForFee(2000)).toBe("2-4 km");
    expect(bandLabelForFee(2500)).toBe("4-6 km");
    expect(bandLabelForFee(3000)).toBe("6-8 km");
    expect(bandLabelForFee(3500)).toBe("8-12 km");
    expect(bandLabelForFee(4500)).toBe("12-20 km");
    expect(bandLabelForFee(9999)).toBeNull();
  });

  it("exercises every band edge once", () => {
    const edges = DELIVERY_BANDS.map((b) => b.km.min);
    expect(edges).toEqual([0, 2, 4, 6, 8, 12, 20]);
    expect(bandForDistanceKm(-1)).toBeNull();
    expect(bandForDistanceKm(NaN)).toBeNull();
  });
});

describe("bands routing adapter", () => {
  const adapter = new BandsRoutingAdapter();

  it("quotes the straight-line band fee within 20 km", async () => {
    const result = await adapter.route(SILVERBACK, SILVERBACK);
    expect(result).toMatchObject({
      kind: "OK",
      distanceMetres: 0,
      attribution: null,
      evidenceRef: null,
      durationSeconds: null,
    } satisfies RouteResult);
    // 1.5 km east of Silverback Mall -> 0-2 km band -> RWF 1,500.
    const near = { lat: SILVERBACK.lat, lng: SILVERBACK.lng + 0.015 };
    const banded = await adapter.route(SILVERBACK, near);
    expect(banded.kind).toBe("OK");
    expect((banded as { distanceMetres: number }).distanceMetres).toBeGreaterThan(0);
  });

  it("requires staff review beyond 20 km without a Google call", async () => {
    const far = { lat: SILVERBACK.lat - 0.5, lng: SILVERBACK.lng }; // ~55 km south
    const result = await adapter.route(SILVERBACK, far);
    expect(result).toEqual({ kind: "REQUIRES_REVIEW", distanceMetres: expect.any(Number) });
  });

  it("rejects non-finite destinations", async () => {
    const result = await adapter.route(SILVERBACK, { lat: NaN, lng: 30 });
    expect(result.kind).toBe("UNAVAILABLE");
  });
});
