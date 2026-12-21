import { describe, expect, it } from "vitest";
import {
  commissionFor,
  lineCommissions,
  remainingDeliveryRwf,
  settingRwf,
  signedSum,
  splitLargestRemainder,
  sumUnits,
  takeUnits,
  unitAmounts,
} from "@/modules/shared/money-split";

// Phase 2 M3a Task 2: exact bigint money math. Nothing here touches the database.

/** Small seeded generator so the "1,000 random cases" are the same on every run. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("commissionFor", () => {
  it("rounds half up", () => {
    expect(commissionFor(10001n, 1250)).toBe(1250n);
    expect(commissionFor(4n, 1250)).toBe(1n); // 0.5 rounds up
    expect(commissionFor(3n, 1250)).toBe(0n); // 0.375 rounds down
  });

  it("is exact for amounts beyond the safe-integer range", () => {
    const subtotal = 9_007_199_254_740_993n; // 2^53 + 1
    expect(commissionFor(subtotal, 10000)).toBe(subtotal);
    expect(commissionFor(subtotal, 0)).toBe(0n);
  });

  it("rejects negative subtotals and bad rates", () => {
    expect(() => commissionFor(-1n, 1250)).toThrow(RangeError);
    expect(() => commissionFor(100n, -1)).toThrow(RangeError);
    expect(() => commissionFor(100n, 10001)).toThrow(RangeError);
    expect(() => commissionFor(100n, 12.5)).toThrow(RangeError);
  });
});

describe("splitLargestRemainder", () => {
  it("is exact and stable", () => {
    expect(splitLargestRemainder(100n, [1n, 1n, 1n])).toEqual([34n, 33n, 33n]);
    expect(splitLargestRemainder(100n, [1n, 1n, 1n])).toEqual(splitLargestRemainder(100n, [1n, 1n, 1n]));
  });

  it("gives leftover units to the largest fractional parts, ties to the lower index", () => {
    // 10 over [1, 2, 3]: exact shares 1.67, 3.33, 5.00 -> floors 1, 3, 5, one left for the 0.67.
    expect(splitLargestRemainder(10n, [1n, 2n, 3n])).toEqual([2n, 3n, 5n]);
    // 2 over [1, 1, 1]: every part is 0.67, so the two leftover units go to indexes 0 and 1.
    expect(splitLargestRemainder(2n, [1n, 1n, 1n])).toEqual([1n, 1n, 0n]);
  });

  it("never gives a unit to a zero weight", () => {
    expect(splitLargestRemainder(5n, [0n, 1n, 0n, 1n])).toEqual([0n, 3n, 0n, 2n]);
  });

  it("always sums to the total (1,000 seeded random cases)", () => {
    const random = mulberry32(20261221);
    for (let i = 0; i < 1000; i += 1) {
      const count = 1 + Math.floor(random() * 8);
      const weights = Array.from({ length: count }, () => BigInt(Math.floor(random() * 50_000)));
      if (weights.reduce((a, b) => a + b, 0n) === 0n) weights[0] = 1n;
      const total = BigInt(Math.floor(random() * 5_000_000));
      const parts = splitLargestRemainder(total, weights);
      expect(parts).toHaveLength(count);
      expect(parts.reduce((a, b) => a + b, 0n)).toBe(total);
      parts.forEach((part, index) => {
        expect(part >= 0n).toBe(true);
        if (weights[index] === 0n) expect(part).toBe(0n);
      });
    }
  });

  it("handles the empty and zero cases and refuses what cannot be split", () => {
    expect(splitLargestRemainder(0n, [])).toEqual([]);
    expect(splitLargestRemainder(0n, [0n, 0n])).toEqual([0n, 0n]);
    expect(() => splitLargestRemainder(5n, [])).toThrow(RangeError);
    expect(() => splitLargestRemainder(5n, [0n, 0n])).toThrow(RangeError);
    expect(() => splitLargestRemainder(-1n, [1n])).toThrow(RangeError);
    expect(() => splitLargestRemainder(5n, [1n, -1n])).toThrow(RangeError);
  });
});

describe("lineCommissions", () => {
  it("splits by line total in id order, whatever order the lines arrive in", () => {
    const lines = [
      { id: "c", lineTotalRwf: 1000n },
      { id: "a", lineTotalRwf: 1000n },
      { id: "b", lineTotalRwf: 1000n },
    ];
    const result = lineCommissions(100n, lines);
    expect([...result.keys()]).toEqual(["a", "b", "c"]);
    expect([...result.values()]).toEqual([34n, 33n, 33n]);
  });

  it("sums to the commission and follows the line weights", () => {
    const result = lineCommissions(1250n, [
      { id: "l1", lineTotalRwf: 6000n },
      { id: "l2", lineTotalRwf: 4000n },
    ]);
    expect(result.get("l1")).toBe(750n);
    expect(result.get("l2")).toBe(500n);
  });

  it("refuses duplicate line ids", () => {
    expect(() => lineCommissions(10n, [{ id: "a", lineTotalRwf: 1n }, { id: "a", lineTotalRwf: 1n }])).toThrow(RangeError);
  });
});

describe("unitAmounts and takeUnits", () => {
  it("splits a line total equally, the remainder going to the lowest unit numbers", () => {
    expect(unitAmounts(1000n, 3)).toEqual([334n, 333n, 333n]);
    expect(unitAmounts(10n, 4)).toEqual([3n, 3n, 2n, 2n]);
    expect(unitAmounts(0n, 2)).toEqual([0n, 0n]);
  });

  it("refuses a non-positive or fractional quantity", () => {
    expect(() => unitAmounts(100n, 0)).toThrow(RangeError);
    expect(() => unitAmounts(100n, 1.5)).toThrow(RangeError);
    expect(() => unitAmounts(-1n, 2)).toThrow(RangeError);
  });

  it("units sum to the line across any return sequence", () => {
    const amounts = unitAmounts(1000n, 3);
    const first = takeUnits(0, 1, 3);
    const second = takeUnits(1, 1, 3);
    const third = takeUnits(2, 1, 3);
    expect(first).toEqual({ firstUnit: 3, lastUnit: 3 });
    expect(second).toEqual({ firstUnit: 2, lastUnit: 2 });
    expect(third).toEqual({ firstUnit: 1, lastUnit: 1 });
    const total = sumUnits(amounts, first.firstUnit, first.lastUnit)
      + sumUnits(amounts, second.firstUnit, second.lastUnit)
      + sumUnits(amounts, third.firstUnit, third.lastUnit);
    expect(total).toBe(1000n);
  });

  it("sums to the line for every way of splitting returns (seeded random)", () => {
    const random = mulberry32(7);
    for (let i = 0; i < 300; i += 1) {
      const quantity = 1 + Math.floor(random() * 9);
      const lineTotal = BigInt(Math.floor(random() * 1_000_000));
      const amounts = unitAmounts(lineTotal, quantity);
      let already = 0;
      let total = 0n;
      while (already < quantity) {
        const take = 1 + Math.floor(random() * (quantity - already));
        const range = takeUnits(already, take, quantity);
        expect(range.lastUnit - range.firstUnit + 1).toBe(take);
        total += sumUnits(amounts, range.firstUnit, range.lastUnit);
        already += take;
      }
      expect(total).toBe(lineTotal);
    }
  });

  it("takeUnits refuses more than ordered", () => {
    expect(() => takeUnits(0, 4, 3)).toThrow(RangeError);
    expect(() => takeUnits(2, 2, 3)).toThrow(RangeError);
    expect(() => takeUnits(3, 1, 3)).toThrow(RangeError);
    expect(() => takeUnits(0, 0, 3)).toThrow(RangeError);
    expect(() => takeUnits(-1, 1, 3)).toThrow(RangeError);
    expect(() => takeUnits(0, 1, 0)).toThrow(RangeError);
  });

  it("sumUnits refuses a range outside the line", () => {
    const amounts = unitAmounts(10n, 2);
    expect(() => sumUnits(amounts, 0, 1)).toThrow(RangeError);
    expect(() => sumUnits(amounts, 1, 3)).toThrow(RangeError);
    expect(() => sumUnits(amounts, 2, 1)).toThrow(RangeError);
  });
});

describe("signedSum and settingRwf", () => {
  it("adds signed amounts exactly", () => {
    expect(signedSum([])).toBe(0n);
    expect(signedSum([1000n, -250n, -900n])).toBe(-150n);
  });

  it("settingRwf rejects negatives and fractions", () => {
    expect(settingRwf(0)).toBe(0n);
    expect(settingRwf(50000)).toBe(50000n);
    expect(() => settingRwf(-1)).toThrow(RangeError);
    expect(() => settingRwf(1.5)).toThrow(RangeError);
    expect(() => settingRwf(Number.NaN)).toThrow(RangeError);
    expect(() => settingRwf(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
  });
});

describe("remainingDeliveryRwf (spec §5.1)", () => {
  it("is the dearest leg plus the extra-stop rate for every other leg", () => {
    expect(remainingDeliveryRwf({ activeLegs: [1500n, 2000n], extraStopRateRwf: 1000n, overridden: false, currentEffectiveRwf: 3500n })).toBe(3000n);
  });

  it("is that leg's fee when one leg is left", () => {
    expect(remainingDeliveryRwf({ activeLegs: [1500n], extraStopRateRwf: 1000n, overridden: false, currentEffectiveRwf: 3000n })).toBe(1500n);
  });

  it("is 0 when no leg is left", () => {
    expect(remainingDeliveryRwf({ activeLegs: [], extraStopRateRwf: 1000n, overridden: false, currentEffectiveRwf: 3000n })).toBe(0n);
  });

  it("keeps an overridden fee until no leg remains, then drops to 0", () => {
    const base = { extraStopRateRwf: 1000n, overridden: true, currentEffectiveRwf: 7000n };
    expect(remainingDeliveryRwf({ ...base, activeLegs: [1500n, 2000n] })).toBe(7000n);
    expect(remainingDeliveryRwf({ ...base, activeLegs: [1500n] })).toBe(7000n);
    expect(remainingDeliveryRwf({ ...base, activeLegs: [] })).toBe(0n);
  });

  it("refuses negative inputs", () => {
    expect(() => remainingDeliveryRwf({ activeLegs: [-1n], extraStopRateRwf: 1000n, overridden: false, currentEffectiveRwf: 0n })).toThrow(RangeError);
    expect(() => remainingDeliveryRwf({ activeLegs: [1n], extraStopRateRwf: -1n, overridden: false, currentEffectiveRwf: 0n })).toThrow(RangeError);
  });
});
