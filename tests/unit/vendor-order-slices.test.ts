import { describe, expect, it } from "vitest";
import { planSlices, vendorOrderReference } from "@/modules/orders/vendor-orders";

// Vendor Order slices (Phase 2 M2a): pure planning and the slice reference format.

const SHOP = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

describe("planSlices", () => {
  it("plans one first-party slice with the summed subtotal and line count", () => {
    const plan = planSlices(
      [
        { sellerId: SHOP, lineTotalRwf: 15000n },
        { sellerId: SHOP, lineTotalRwf: 24000n },
        { sellerId: SHOP, lineTotalRwf: 500n },
      ],
      SHOP,
    );
    expect(plan).toEqual([{ sellerId: SHOP, sliceIndex: 1, subtotalRwf: 39500n, lineCount: 3 }]);
  });

  it("refuses a line from another seller while slices are first-party only", () => {
    const lines = [
      { sellerId: SHOP, lineTotalRwf: 15000n },
      { sellerId: OTHER, lineTotalRwf: 12000n },
    ];
    expect(() => planSlices(lines, SHOP)).toThrow(expect.objectContaining({ code: "ACTION_NOT_ALLOWED" }));
    expect(() => planSlices([{ sellerId: OTHER, lineTotalRwf: 12000n }], SHOP)).toThrow(
      expect.objectContaining({ code: "ACTION_NOT_ALLOWED" }),
    );
  });
});

describe("vendorOrderReference", () => {
  it("builds the reference BB-XXXX-XXXX-R2-1", () => {
    const reference = vendorOrderReference("BB-7KQ2-M9XA", 2, 1);
    expect(reference).toBe("BB-7KQ2-M9XA-R2-1");
    // The same pattern as the vendor_orders_reference_format CHECK.
    expect(reference).toMatch(/^BB-[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}-R[1-9][0-9]*-[1-9][0-9]*$/);
  });

  it("rejects revision 0 and slice 0", () => {
    expect(() => vendorOrderReference("BB-7KQ2-M9XA", 0, 1)).toThrow(RangeError);
    expect(() => vendorOrderReference("BB-7KQ2-M9XA", 1, 0)).toThrow(RangeError);
    expect(() => vendorOrderReference("BB-7KQ2-M9XA", 1.5, 1)).toThrow(RangeError);
  });
});
