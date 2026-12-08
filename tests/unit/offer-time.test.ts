import { describe, expect, it } from "vitest";
import {
  describeOfferTiming,
  describeWindowSpan,
  formatOfferDateTime,
  isoToKigaliInput,
  kigaliInputToIso,
  schedulePreset,
  windowsOverlap,
} from "@/app/staff/(workspace)/offers/offer-time";

describe("offer Kigali time helpers", () => {
  it("converts Kigali datetime-local strings to ISO +02:00 and back regardless of host timezone", () => {
    const iso = kigaliInputToIso("2026-12-08T14:30");
    expect(iso).toBe("2026-12-08T14:30:00+02:00");
    // 14:30 Kigali equals 12:30 UTC.
    expect(isoToKigaliInput("2026-12-08T12:30:00.000Z")).toBe("2026-12-08T14:30");
    expect(kigaliInputToIso("")).toBe("");
    expect(isoToKigaliInput("not-a-date")).toBe("");
  });

  it("omits year for the same Kigali year and includes the year across New Year", () => {
    const ref = new Date("2026-12-08T10:00:00Z");
    expect(formatOfferDateTime("2026-12-25T00:00:00+02:00", ref)).toBe("25 Dec, 00:00");
    expect(formatOfferDateTime("2027-01-01T00:00:00+02:00", ref)).toBe("1 Jan 2027, 00:00");
  });

  it("describes live urgency, scheduled countdowns, and ended labels", () => {
    const ref = new Date("2026-12-08T10:00:00Z");
    expect(
      describeOfferTiming(
        {
          status: "LIVE",
          startsAt: "2026-12-08T00:00:00Z",
          endsAt: "2026-12-08T16:00:00Z",
          endedAt: null,
          endedEarly: false,
        },
        ref,
      ),
    ).toEqual({ text: "Ends in 6h", urgent: true });

    expect(
      describeOfferTiming(
        {
          status: "LIVE",
          startsAt: "2026-12-08T00:00:00Z",
          endsAt: "2026-12-11T10:00:00Z",
          endedAt: null,
          endedEarly: false,
        },
        ref,
      ),
    ).toEqual({ text: "Ends in 3d", urgent: false });

    expect(
      describeOfferTiming(
        {
          status: "SCHEDULED",
          startsAt: "2026-12-09T01:00:00Z",
          endsAt: "2026-12-10T01:00:00Z",
          endedAt: null,
          endedEarly: false,
        },
        ref,
      ),
    ).toEqual({ text: "Starts in 15h", urgent: false });

    expect(
      describeOfferTiming(
        {
          status: "ENDED",
          startsAt: "2026-12-01T00:00:00+02:00",
          endsAt: "2026-12-10T00:00:00+02:00",
          endedAt: "2026-12-07T15:38:00+02:00",
          endedEarly: true,
        },
        ref,
      ),
    ).toEqual({ text: "Ended early · 7 Dec, 15:38", urgent: false });
  });

  it("builds schedule presets in Kigali time and detects overlapping windows", () => {
    // 2026-12-08 22:30 UTC is 2026-12-09 00:30 Kigali.
    const ref = new Date("2026-12-08T22:30:00Z");
    expect(schedulePreset("now-24h", ref)).toEqual({
      startsAt: "2026-12-09T00:30",
      endsAt: "2026-12-10T00:30",
    });
    expect(schedulePreset("tomorrow-24h", ref)).toEqual({
      startsAt: "2026-12-10T00:00",
      endsAt: "2026-12-11T00:00",
    });

    expect(
      windowsOverlap(
        "2026-12-10T00:00:00+02:00",
        "2026-12-12T00:00:00+02:00",
        "2026-12-11T00:00:00+02:00",
        "2026-12-13T00:00:00+02:00",
      ),
    ).toBe(true);
    // Touching endpoints [00:00, 00:00) do not overlap.
    expect(
      windowsOverlap(
        "2026-12-10T00:00:00+02:00",
        "2026-12-12T00:00:00+02:00",
        "2026-12-12T00:00:00+02:00",
        "2026-12-14T00:00:00+02:00",
      ),
    ).toBe(false);

    expect(describeWindowSpan("2026-12-10T00:00", "2026-12-13T00:00")).toEqual({
      valid: true,
      text: "3 days (Kigali UTC+2)",
    });
    expect(describeWindowSpan("2026-12-13T00:00", "2026-12-10T00:00")).toEqual({
      valid: false,
      text: "End must be after start.",
    });
  });
});
