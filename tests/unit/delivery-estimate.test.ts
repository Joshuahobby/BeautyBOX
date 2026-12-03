import { describe, expect, it } from "vitest";
import { estimateDeliveryFee } from "@/lib/delivery-estimate";
import { KIGALI_ZONES } from "@/lib/kigali-zones";

describe("estimateDeliveryFee", () => {
  it("computes RWF 1,500 / 0-2 km for the Kicukiro zone point", () => {
    const kicukiro = KIGALI_ZONES.find((z) => z.id === "kicukiro")!;
    const estimate = estimateDeliveryFee(kicukiro.point);
    expect(estimate).not.toBeNull();
    expect(estimate!.feeRwf).toBe(1500);
    expect(estimate!.bandLabel).toBe("0-2 km");
    expect(estimate!.staffReview).toBe(false);
  });

  it("matches KIGALI_ZONES Kimihurura fee for {-1.9545, 30.0865}", () => {
    const kimihurura = KIGALI_ZONES.find((z) => z.id === "kimihurura")!;
    const estimate = estimateDeliveryFee({ lat: -1.9545, lng: 30.0865 });
    expect(estimate).not.toBeNull();
    expect(estimate!.feeRwf).toBe(kimihurura.bandFeeRwf);
    expect(estimate!.bandLabel).toBe(kimihurura.bandLabel);
  });

  it("marks points over 20 km as staffReview", () => {
    const estimate = estimateDeliveryFee({ lat: -1.499646, lng: 29.634962 });
    expect(estimate).not.toBeNull();
    expect(estimate!.staffReview).toBe(true);
    expect(estimate!.distanceKm).toBeGreaterThan(20);
  });

  it("returns null for NaN coordinates", () => {
    expect(estimateDeliveryFee({ lat: Number.NaN, lng: 30.1 })).toBeNull();
    expect(estimateDeliveryFee({ lat: -1.96, lng: Number.NaN })).toBeNull();
  });
});
