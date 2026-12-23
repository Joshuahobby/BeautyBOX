import { randomInt } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BandsRoutingAdapter } from "@/adapters/routing/bands";
import { evaluateKigaliDeliveryWindow } from "@/lib/kigali-cutoff";
import { HOURS_PRESETS } from "@/lib/weekly-hours";
import {
  assertBagParcelCapacity, assertInterVendorSpread, assertVendorCap,
  countThirdPartySellers, maxInterVendorSpreadKm, planMultiOriginDelivery,
} from "@/modules/delivery/marketplace-delivery";
import {
  MAX_PICKUP_CODE_ATTEMPTS, decryptPickupCode, encryptPickupCode, formatSpacedPickupCode,
  generatePickupCode, hashPickupCode, pickupCodeAriaLabel, verifyPickupCodeHash,
} from "@/modules/fulfillment/pickup-code";
import { encryptField } from "@/server/crypto";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, randomInt: vi.fn(actual.randomInt) };
});

vi.mock("@/server/env", () => ({
  serverEnv: () => ({
    TOKEN_HASH_SECRET: "t".repeat(40),
    DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  }),
}));

describe("origin-aware band routing", () => {
  it("measures from the supplied shop pin, including for staff review", async () => {
    const adapter = new BandsRoutingAdapter();
    const pin = { lat: -1.95, lng: 30.05 };
    expect(await adapter.route(pin, pin)).toMatchObject({ kind: "OK", distanceMetres: 0 });
    expect(await adapter.route({ ...pin, lat: -2.15 }, pin)).toEqual({
      kind: "REQUIRES_REVIEW", distanceMetres: 22239,
    });
  });
});

describe("marketplace bag limits", () => {
  const vendor = (sellerId: string) => ({ sellerId, sellerType: "THIRD_PARTY" as const });
  const invalid = expect.objectContaining({ name: "DomainError", code: "VALIDATION_ERROR" });

  it("allows BeautyBOX Official plus four distinct vendors and refuses a fifth vendor", () => {
    const sellers = [
      { sellerId: "official", sellerType: "FIRST_PARTY" as const },
      ...["a", "a", "b", "c", "d"].map(vendor),
    ];
    expect(countThirdPartySellers(sellers)).toBe(4);
    expect(() => assertVendorCap(sellers, 4)).not.toThrow();
    expect(() => assertVendorCap([...sellers, vendor("e")], 4)).toThrow(invalid);
  });

  it("uses the widest pair, allowing 12 km but refusing 12.01 km", () => {
    const south = { lat: -2, lng: 30.1 };
    const middle = { lat: -1.95, lng: 30.1 };
    const north = { lat: -1.8920814072897523, lng: 30.1 };
    const pins = [middle, south, middle, north];
    expect(maxInterVendorSpreadKm([])).toBe(0);
    expect(maxInterVendorSpreadKm([south])).toBe(0);
    expect(maxInterVendorSpreadKm(pins)).toBeCloseTo(12, 9);
    expect(() => assertInterVendorSpread(pins, 12)).not.toThrow();
    const wider = [middle, south, { lat: -1.8919914751291605, lng: 30.1 }];
    expect(maxInterVendorSpreadKm(wider)).toBeCloseTo(12.01, 9);
    expect(() => assertInterVendorSpread(wider, 12)).toThrow(invalid);
  });

  it("counts every unit across lines and excludes special handling", () => {
    const limits = { maxBagTotalUnits: 20, maxBagBulkyItems: 2 };
    const bulky = { quantity: 2, parcelClass: "BULKY" } as const;
    const standard = { quantity: 18, parcelClass: "STANDARD" } as const;
    expect(() => assertBagParcelCapacity([standard, bulky], limits)).not.toThrow();
    expect(() => assertBagParcelCapacity([{ ...standard, quantity: 19 }, bulky], limits)).toThrow(invalid);
    expect(() => assertBagParcelCapacity([bulky, { ...bulky, quantity: 1 }], limits)).toThrow(invalid);
    expect(() => assertBagParcelCapacity([{ quantity: 1, parcelClass: "SPECIAL_HANDLING" }], limits)).toThrow(invalid);
    expect(() => assertBagParcelCapacity([{ ...standard, quantity: -1 }], limits)).toThrow(invalid);
  });

  it("rejects non-finite, negative, or invalid limit bounds", () => {
    const sellers = [{ sellerId: "official", sellerType: "FIRST_PARTY" as const }];
    const line = { quantity: 1, parcelClass: "STANDARD" as const };
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(() => assertVendorCap(sellers, bad)).toThrow(RangeError);
    }
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() => assertInterVendorSpread([{ lat: -1.95, lng: 30.1 }], bad)).toThrow(RangeError);
    }
    expect(() =>
      assertInterVendorSpread([{ lat: Number.NaN, lng: 30.1 }, { lat: -1.95, lng: 30.1 }], 12),
    ).toThrow(invalid);
    for (const badLimits of [
      { maxBagTotalUnits: 0, maxBagBulkyItems: 0 },
      { maxBagTotalUnits: Number.NaN, maxBagBulkyItems: 2 },
      { maxBagTotalUnits: 20, maxBagBulkyItems: -1 },
      { maxBagTotalUnits: 20, maxBagBulkyItems: 1.5 },
    ]) {
      expect(() => assertBagParcelCapacity([line], badLimits)).toThrow(RangeError);
    }
  });
});

describe("multi-origin delivery fees", () => {
  const official = { sellerId: "official", sellerType: "FIRST_PARTY", distanceMetres: 500, legBandFeeRwf: 1500n } as const;
  const far = { sellerId: "b", sellerType: "THIRD_PARTY", distanceMetres: 7500, legBandFeeRwf: 3000n } as const;
  const tied = { ...far, sellerId: "a" };

  it("absorbs extra stops at zero rate and picks the farthest seller even within a band", () => {
    expect(planMultiOriginDelivery([official, far, { ...tied, distanceMetres: 7499 }], 0n)).toEqual({
      primarySellerId: "b", primaryBandFeeRwf: 3000n, extraStopFeeRwf: 0n, totalDeliveryRwf: 3000n,
    });
  });

  it("selects BeautyBOX Official when it is the farthest leg", () => {
    const farthestOfficial = { ...official, distanceMetres: 9000, legBandFeeRwf: 3500n };
    expect(planMultiOriginDelivery([far, farthestOfficial], 1000n)).toEqual({
      primarySellerId: "official", primaryBandFeeRwf: 3500n, extraStopFeeRwf: 1000n, totalDeliveryRwf: 4500n,
    });
  });

  it("breaks ties by ascending seller ID and charges once per extra seller with exact RWF", () => {
    for (const legs of [[far, official, tied], [tied, far, official]]) {
      expect(planMultiOriginDelivery(legs, 9_007_199_254_740_993n)).toEqual({
        primarySellerId: "a", primaryBandFeeRwf: 3000n,
        extraStopFeeRwf: 18_014_398_509_481_986n, totalDeliveryRwf: 18_014_398_509_484_986n,
      });
    }
    expect(planMultiOriginDelivery([official], 500n).totalDeliveryRwf).toBe(1500n);
  });

  it("refuses duplicate sellers, missing seller IDs, negative fees, or non-finite distances", () => {
    expect(() => planMultiOriginDelivery([], 0n)).toThrow();
    expect(() => planMultiOriginDelivery([official], -1n)).toThrow();
    expect(() => planMultiOriginDelivery([{ ...official, legBandFeeRwf: -1n }], 0n)).toThrow();
    expect(() => planMultiOriginDelivery([{ ...official, distanceMetres: Number.NaN }], 0n)).toThrow(RangeError);
    expect(() => planMultiOriginDelivery([{ ...official, distanceMetres: Number.POSITIVE_INFINITY }], 0n)).toThrow(RangeError);
    expect(() => planMultiOriginDelivery([{ ...official, sellerId: "" }], 0n)).toThrow(RangeError);
    expect(() => planMultiOriginDelivery([far, far], 0n)).toThrow(RangeError);
    expect(() => planMultiOriginDelivery([far, { ...far, distanceMetres: 1000, legBandFeeRwf: 1500n }], 0n)).toThrow(RangeError);
  });
});

describe("Kigali delivery window", () => {
  const hours = HOURS_PRESETS.MON_SAT.hours;
  const input = {
    hasThirdPartyShop: true, cutoffKigali: "16:30", closingBufferMinutes: 60, shopHours: [hours],
  };
  const tuesday = (utc: string) => new Date(`2026-12-22T${utc}Z`);

  it("exempts first-party-only bags even after cutoff and supports custom delivery promise labels", () => {
    expect(evaluateKigaliDeliveryWindow({ ...input, now: tuesday("15:00"), hasThirdPartyShop: false })).toEqual({
      window: "SAME_DAY", label: "Same-day delivery in Kigali", reason: "FIRST_PARTY_ONLY",
    });
    expect(evaluateKigaliDeliveryWindow({
      ...input, now: tuesday("14:00"), sameDayLabel: "Delivered today in Kigali",
    })).toEqual({
      window: "SAME_DAY", label: "Delivered today in Kigali", reason: "BEFORE_CUTOFF",
    });
  });

  it.each(["14:29", "14:30"])("allows same-day at %s UTC with an unrestricted shop", (utc) => {
    expect(evaluateKigaliDeliveryWindow({ ...input, now: tuesday(utc) })).toEqual({
      window: "SAME_DAY", label: "Same-day delivery in Kigali", reason: "BEFORE_CUTOFF",
    });
  });

  it.each(["14:30:00.001", "14:31"])("switches after the cutoff at %s UTC", (utc) => {
    expect(evaluateKigaliDeliveryWindow({ ...input, now: tuesday(utc) })).toEqual({
      window: "NEXT_MORNING", label: "Next morning in Kigali", reason: "AFTER_CUTOFF",
    });
  });

  it("requires the full closing buffer at every shop", () => {
    const shopHours = [hours, { ...hours, tue: { opens: "08:00", closes: "17:15" } }];
    const at = (utc: string) => evaluateKigaliDeliveryWindow({ ...input, now: tuesday(utc), shopHours });
    expect(at("14:15").window).toBe("SAME_DAY");
    expect(at("14:15:01").reason).toBe("SHOP_CLOSING_SOON");
    expect(at("14:20")).toMatchObject({ window: "NEXT_MORNING", reason: "SHOP_CLOSING_SOON" });
  });

  it("allows same-day before opening when there is enough open time, and catches short late windows", () => {
    // 05:30 UTC is 07:30 Kigali (before 08:00 opening for 08:00-19:00 shop).
    expect(evaluateKigaliDeliveryWindow({ ...input, now: tuesday("05:30") })).toEqual({
      window: "SAME_DAY", label: "Same-day delivery in Kigali", reason: "BEFORE_CUTOFF",
    });
    // 07:00 UTC is 09:00 Kigali for a shop only open 16:00-16:59 (59 min < 60 min buffer).
    const shortLate = { ...hours, tue: { opens: "16:00", closes: "16:59" } };
    expect(evaluateKigaliDeliveryWindow({ ...input, now: tuesday("07:00"), shopHours: [shortLate] })).toMatchObject({
      window: "NEXT_MORNING", reason: "SHOP_CLOSING_SOON",
    });
  });

  it("fails closed when third-party shop hours are empty or null", () => {
    expect(evaluateKigaliDeliveryWindow({ ...input, now: tuesday("10:00"), shopHours: [] })).toMatchObject({
      window: "NEXT_MORNING", reason: "SHOP_CLOSED",
    });
    expect(evaluateKigaliDeliveryWindow({ ...input, now: tuesday("10:00"), shopHours: [hours, null] })).toMatchObject({
      window: "NEXT_MORNING", reason: "SHOP_CLOSED",
    });
  });

  it("uses the Kigali weekday across UTC midnight and respects a closed Sunday", () => {
    const now = new Date("2026-12-19T22:15:00Z");
    const saturday = { ...hours, sat: { opens: "00:00", closes: "20:00" } };
    expect(evaluateKigaliDeliveryWindow({ ...input, now, shopHours: [saturday] })).toMatchObject({
      window: "NEXT_MORNING", reason: "SHOP_CLOSED",
    });
  });

  it.each([
    ["16:31", "18:00"], ["08:00", "16:20"], ["19:00", "06:00"], ["08:00", "25:00"],
  ])("treats a shop outside valid open hours (%s to %s) as closed", (opens, closes) => {
    const shopHours = [hours, { ...hours, tue: { opens, closes } }];
    expect(evaluateKigaliDeliveryWindow({ ...input, now: tuesday("14:20"), shopHours })).toMatchObject({
      window: "NEXT_MORNING", reason: "SHOP_CLOSED",
    });
  });

  it("throws RangeError on invalid cutoff or closing buffer", () => {
    expect(() => evaluateKigaliDeliveryWindow({ ...input, now: tuesday("10:00"), cutoffKigali: "25:00" })).toThrow(RangeError);
    expect(() => evaluateKigaliDeliveryWindow({ ...input, now: tuesday("10:00"), closingBufferMinutes: -1 })).toThrow(RangeError);
    expect(() => evaluateKigaliDeliveryWindow({ ...input, now: tuesday("10:00"), closingBufferMinutes: Number.NaN })).toThrow(RangeError);
  });
});

describe("Rider Pickup Code", () => {
  it("generates zero-padded four decimal digits via CSPRNG and allows five attempts", () => {
    expect(MAX_PICKUP_CODE_ATTEMPTS).toBe(5);
    const mockedRandomInt = vi.mocked(randomInt);
    mockedRandomInt.mockClear();
    mockedRandomInt.mockReturnValueOnce(7 as never);
    expect(generatePickupCode()).toBe("0007");
    expect(mockedRandomInt).toHaveBeenCalledWith(0, 10_000);
    for (let i = 0; i < 32; i++) expect(/^\d{4}$/.test(generatePickupCode())).toBe(true);
  });

  it("binds a hex HMAC to one stop and rejects wrong codes, empty stop IDs, and malformed hashes", () => {
    const hash = hashPickupCode("stop-a", "0007");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyPickupCodeHash("stop-a", "0007", hash)).toBe(true);
    expect(verifyPickupCodeHash("stop-b", "0007", hash)).toBe(false);
    expect(verifyPickupCodeHash("stop-a", "0008", hash)).toBe(false);
    expect(verifyPickupCodeHash("", "0007", hash)).toBe(false);
    expect(verifyPickupCodeHash("   ", "0007", hash)).toBe(false);
    for (const bad of [hash.slice(2), hash + "ff", "g".repeat(64), ""]) {
      expect(verifyPickupCodeHash("stop-a", "0007", bad)).toBe(false);
    }
    for (const bad of ["007", "00007", "000x"]) {
      expect(verifyPickupCodeHash("stop-a", bad, hash)).toBe(false);
      expect(() => hashPickupCode("stop-a", bad)).toThrow(RangeError);
    }
    expect(() => hashPickupCode("", "0007")).toThrow(RangeError);
  });

  it("preserves leading zeroes through randomized field encryption and rejects non-code values", () => {
    const sealed = encryptPickupCode("0007");
    expect(encryptPickupCode("0007")).not.toBe(sealed);
    expect(decryptPickupCode(sealed)).toBe("0007");
    expect(() => encryptPickupCode("")).toThrow(RangeError);
    expect(() => encryptPickupCode("123")).toThrow(RangeError);
    expect(() => decryptPickupCode(encryptField("not-4-digits"))).toThrow(RangeError);
  });

  it("separates digits for dispatch and screen readers and rejects malformed codes", () => {
    expect(formatSpacedPickupCode("4829")).toBe("4  8  2  9");
    expect(pickupCodeAriaLabel("4829")).toBe("Rider pickup code: 4, 8, 2, 9");
    expect(() => formatSpacedPickupCode("482")).toThrow(RangeError);
    expect(() => pickupCodeAriaLabel("482x")).toThrow(RangeError);
  });
});
