import { describe, expect, it } from "vitest";
import { isAfterKigaliCutoff, kigaliOpenState } from "@/lib/kigali-cutoff";
import { HOURS_PRESETS, type WeeklyHours } from "@/lib/weekly-hours";

// Phase 2 M3b-2 (Wave A): whether a shop is open now in Kigali and when it opens next, and whether
// the same-day cutoff has passed. Kigali is UTC+2 all year, so 10:00 UTC is 12:00 in Kigali.

const MON_SAT = HOURS_PRESETS.MON_SAT.hours; // Monday to Saturday 08:00 to 19:00, closed on Sunday
/** 2026-12-21 is a Monday. `hhmm` is the Kigali clock time on that day plus `dayOffset` days. */
function kigali(hhmm: string, dayOffset = 0): Date {
  const [hours, minutes] = hhmm.split(":").map(Number) as [number, number];
  return new Date(Date.UTC(2026, 11, 21 + dayOffset, hours - 2, minutes));
}

describe("kigaliOpenState", () => {
  it("treats missing hours as open, with nothing to announce", () => {
    expect(kigaliOpenState(null, kigali("03:00"))).toEqual({ openNow: true, nextOpenLabel: null });
  });

  it("is open from the opening minute until the closing minute", () => {
    expect(kigaliOpenState(MON_SAT, kigali("08:00"))).toEqual({ openNow: true, nextOpenLabel: null });
    expect(kigaliOpenState(MON_SAT, kigali("18:59"))).toEqual({ openNow: true, nextOpenLabel: null });
    expect(kigaliOpenState(MON_SAT, kigali("19:00"))).toEqual({ openNow: false, nextOpenLabel: "Opens tomorrow at 08:00" });
  });

  it("says when the shop opens later the same day", () => {
    expect(kigaliOpenState(MON_SAT, kigali("07:59"))).toEqual({ openNow: false, nextOpenLabel: "Opens today at 08:00" });
  });

  it("names the day when the next opening is not tomorrow", () => {
    // Saturday evening: closed on Sunday, so the next opening is Monday.
    expect(kigaliOpenState(MON_SAT, kigali("21:30", 5))).toEqual({ openNow: false, nextOpenLabel: "Opens Monday at 08:00" });
    // Sunday: Monday is tomorrow.
    expect(kigaliOpenState(MON_SAT, kigali("12:00", 6))).toEqual({ openNow: false, nextOpenLabel: "Opens tomorrow at 08:00" });
  });

  it("finds the same weekday next week for a shop open one day a week", () => {
    const wednesdayOnly: WeeklyHours = {
      timezone: "Africa/Kigali", mon: null, tue: null, wed: { opens: "10:00", closes: "14:00" }, thu: null, fri: null, sat: null, sun: null,
    };
    expect(kigaliOpenState(wednesdayOnly, kigali("09:00", 2))).toEqual({ openNow: false, nextOpenLabel: "Opens today at 10:00" });
    expect(kigaliOpenState(wednesdayOnly, kigali("12:00", 2))).toEqual({ openNow: true, nextOpenLabel: null });
    expect(kigaliOpenState(wednesdayOnly, kigali("15:00", 2))).toEqual({ openNow: false, nextOpenLabel: "Opens Wednesday at 10:00" });
  });

  it("uses the Kigali day, not the UTC day", () => {
    // 23:30 UTC on Sunday is 01:30 on Monday in Kigali: the shop opens today.
    expect(kigaliOpenState(MON_SAT, new Date(Date.UTC(2026, 11, 20, 23, 30)))).toEqual({ openNow: false, nextOpenLabel: "Opens today at 08:00" });
  });

  it("ignores malformed or overnight day ranges instead of returning NaN labels", () => {
    const malformed: WeeklyHours = {
      timezone: "Africa/Kigali",
      mon: { opens: "bad", closes: "19:00" },
      tue: { opens: "20:00", closes: "08:00" },
      wed: { opens: "09:00", closes: "17:00" },
      thu: null, fri: null, sat: null, sun: null,
    };
    expect(kigaliOpenState(malformed, kigali("12:00", 0))).toEqual({ openNow: false, nextOpenLabel: "Opens Wednesday at 09:00" });
    expect(kigaliOpenState(malformed, kigali("12:00", 1))).toEqual({ openNow: false, nextOpenLabel: "Opens tomorrow at 09:00" });
    expect(kigaliOpenState(malformed, kigali("12:00", 2))).toEqual({ openNow: true, nextOpenLabel: null });
  });
});

describe("isAfterKigaliCutoff", () => {
  it("is false up to the cutoff minute and true after it", () => {
    expect(isAfterKigaliCutoff(kigali("16:29"), "16:30")).toBe(false);
    expect(isAfterKigaliCutoff(kigali("16:30"), "16:30")).toBe(false);
    expect(isAfterKigaliCutoff(kigali("16:31"), "16:30")).toBe(true);
    expect(isAfterKigaliCutoff(new Date(kigali("16:30").getTime() + 1), "16:30")).toBe(true);
  });

  it("refuses a cutoff that is not a clock time", () => {
    expect(() => isAfterKigaliCutoff(kigali("12:00"), "4pm")).toThrow(RangeError);
  });
});
