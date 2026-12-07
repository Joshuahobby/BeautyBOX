import { describe, expect, it } from "vitest";
import {
  LOW_STOCK_UNITS,
  SHELF_PAR_UNITS,
  bucketIndex,
  formatAge,
  kigaliDayStart,
  kpiTrend,
  parsePeriod,
  percentChange,
  periodRange,
  variantName,
  variantShade,
} from "@/modules/staff/overview-math";

// Staff overview periods are Kigali days (UTC+2, no daylight saving), whatever time zone
// the server runs in.

describe("staff overview periods", () => {
  it("starts the Kigali day at 22:00 UTC the evening before", () => {
    expect(kigaliDayStart(new Date("2026-12-05T13:20:00Z")).toISOString()).toBe("2026-12-04T22:00:00.000Z");
    // 23:30 UTC is already 01:30 the next day in Kigali.
    expect(kigaliDayStart(new Date("2026-12-05T23:30:00Z")).toISOString()).toBe("2026-12-05T22:00:00.000Z");
    expect(kigaliDayStart(new Date("2026-12-04T22:00:00Z")).toISOString()).toBe("2026-12-04T22:00:00.000Z");
  });

  it("compares today so far with the same hours yesterday", () => {
    const at = new Date("2026-12-05T13:20:00Z"); // 15:20 in Kigali
    const r = periodRange("today", at);
    expect(r.from.toISOString()).toBe("2026-12-04T22:00:00.000Z");
    expect(r.prevFrom.toISOString()).toBe("2026-12-03T22:00:00.000Z");
    expect(r.prevTo.toISOString()).toBe("2026-12-04T13:20:00.000Z");
    expect(r.buckets).toBe(16); // hours 00 to 15
  });

  it("uses seven and thirty Kigali days, the current day included", () => {
    const at = new Date("2026-12-05T13:20:00Z");
    const week = periodRange("7d", at);
    expect(week.from.toISOString()).toBe("2026-11-28T22:00:00.000Z");
    expect(week.prevFrom.toISOString()).toBe("2026-11-21T22:00:00.000Z");
    expect(week.prevTo.toISOString()).toBe("2026-11-28T13:20:00.000Z");
    expect(week.buckets).toBe(7);
    expect(periodRange("30d", at).buckets).toBe(30);
  });

  it("places a payment in its bucket and keeps edge times in range", () => {
    const at = new Date("2026-12-05T13:20:00Z");
    const week = periodRange("7d", at);
    expect(bucketIndex(week, week.from)).toBe(0);
    expect(bucketIndex(week, at)).toBe(6);
    expect(bucketIndex(week, new Date(week.from.getTime() - 1))).toBe(0);
  });

  it("falls back to the last 7 days for an unknown period", () => {
    expect(parsePeriod("today")).toBe("today");
    expect(parsePeriod("30d")).toBe("30d");
    expect(parsePeriod("year")).toBe("7d");
    expect(parsePeriod(undefined)).toBe("7d");
  });
});

describe("staff overview figures", () => {
  it("reports no change when there is nothing earlier to compare with", () => {
    expect(percentChange(10, 0)).toBeNull();
    expect(percentChange(118, 108)).toBe(9);
    expect(percentChange(9, 10)).toBe(-10);
  });

  it("names a variant by its product and option values", () => {
    expect(variantName("Test Lip", { shade: "Brownie" })).toBe("Test Lip · Brownie");
    expect(variantName("Test Cleanser", {})).toBe("Test Cleanser");
    expect(variantName("Odd", ["x"])).toBe("Odd");
    expect(variantShade({ shade: "Royal", size: "30 ml" })).toBe("Royal · 30 ml");
    expect(variantShade(null)).toBe("");
  });

  it("formats waiting time in minutes, hours and days", () => {
    expect(formatAge(0)).toBe("under 1 min");
    expect(formatAge(8)).toBe("8 min");
    expect(formatAge(60)).toBe("1 h");
    expect(formatAge(125)).toBe("2 h 5 min");
    expect(formatAge(27 * 60)).toBe("1 d 3 h");
  });

  it("treats 2 units or fewer as low during the staged release", () => {
    expect(LOW_STOCK_UNITS).toBe(2);
    expect(SHELF_PAR_UNITS).toBe(5);
  });

  it("formats zero-activity comparison periods factually without -100% panic", () => {
    expect(kpiTrend(0, 0, "vs previous 7 days")).toEqual({ kind: "none", text: "No earlier figures" });
    expect(kpiTrend(0, 45000, "vs previous 7 days", "RWF 45,000")).toEqual({
      kind: "zero",
      text: "None (RWF 45,000 vs previous 7 days)",
    });
    expect(kpiTrend(12, 10, "vs yesterday")).toEqual({ kind: "up", text: "+20% vs yesterday" });
    expect(kpiTrend(8, 10, "vs yesterday")).toEqual({ kind: "down", text: "−20% vs yesterday" });
  });
});
