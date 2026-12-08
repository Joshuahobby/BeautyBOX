import { describe, expect, it } from "vitest";
import { bundlePreview } from "@/app/staff/(workspace)/bundles/bundle-preview";
import type { StaffOfferableProduct } from "@/modules/catalog/offers";

const product = (
  id: string,
  min: number,
  max: number,
): StaffOfferableProduct => ({
  id,
  title: id,
  brand: "Test",
  categoryTitle: "Beauty",
  skus: [id],
  photoUrl: null,
  minPriceRwf: min,
  maxPriceRwf: max,
  availableStock: 3,
  isDemo: true,
  published: true,
  activeOffers: [],
});

describe("staff bundle preview", () => {
  it("uses checkout rounding and the better offer at the preview instant", () => {
    const a = product("a", 5500, 6000);
    const b = product("b", 12000, 12000);
    b.activeOffers = [
      {
        id: "offer",
        campaign: "Test",
        percentOff: 20,
        startsAt: "2026-12-08T00:00:00Z",
        endsAt: "2026-12-09T00:00:00Z",
        status: "LIVE",
      },
    ];
    expect(
      bundlePreview(["a", "b"], [a, b], 10, "2026-12-08T12:00:00Z"),
    ).toMatchObject({
      complete: true,
      regularMin: 17500,
      regularMax: 18000,
      setMin: 14600,
      setMax: 15000,
      hasBetterOffer: true,
      availableSets: 3,
    });
    expect(
      bundlePreview(["a", "b"], [a, b], 10, "2026-12-09T00:00:00Z").setMin,
    ).toBe(15800);
  });

  it("flags unavailable products and prevents a partial set being presented as priced", () => {
    const a = product("a", 5000, 5000);
    const preview = bundlePreview(
      ["a", "missing"],
      [a],
      60,
      "2026-12-08T12:00:00Z",
    );
    expect(preview.complete).toBe(false);
    expect(preview.availableSets).toBe(0);
    expect(preview.flags).toContain(
      "Contains an archived or unavailable product",
    );
    a.published = false;
    expect(
      bundlePreview(
        ["a", "b"],
        [a, product("b", 1000, 1000)],
        10,
        "2026-12-08T12:00:00Z",
      ).availableSets,
    ).toBe(0);
  });
});
