import { describe, expect, it } from "vitest";
import { seasonWindows, seasonYear } from "@/lib/season-calendar";
import { SEASON_OFFERS } from "@/content/season-offers";

// DR-073/DR-074: one season calendar for demo and real offers, and the real plan's limits.
describe("season calendar", () => {
  const windows = seasonWindows(new Date("2026-11-29T10:00:00Z"));

  it("runs from Black Friday to 10 January in Kigali time, without gaps or overlaps", () => {
    expect(windows.map((w) => w.key)).toEqual([
      "black-friday",
      ...Array.from({ length: 12 }, (_, i) => `12-days-${i + 1}`),
      "christmas",
      "new-year",
      "new-routine",
    ]);
    expect(windows[0]!.startsAt.toISOString()).toBe("2026-11-26T22:00:00.000Z"); // 27 Nov 00:00 Kigali
    expect(windows.at(-1)!.endsAt.toISOString()).toBe("2027-01-10T22:00:00.000Z"); // 11 Jan 00:00 Kigali
    for (let i = 1; i < windows.length; i++) {
      expect(windows[i]!.startsAt.getTime()).toBe(windows[i - 1]!.endsAt.getTime());
    }
    expect(windows.find((w) => w.key === "12-days-3")!.campaign).toBe("12 Days of Beauty · Day 3");
  });

  it("belongs to the previous year's season in January", () => {
    expect(seasonYear(new Date("2027-01-05T10:00:00Z"))).toBe(2026);
    expect(seasonYear(new Date("2026-12-31T21:59:00Z"))).toBe(2026);
    expect(seasonYear(new Date("2026-12-31T22:00:00Z"))).toBe(2026); // 1 Jan 00:00 Kigali
  });
});

describe("real season offers plan (DR-074)", () => {
  const keys = new Set(seasonWindows(new Date("2026-11-29T10:00:00Z")).map((w) => w.key));

  it("uses only season windows, product slugs and 10–20% off", () => {
    for (const [key, offers] of Object.entries(SEASON_OFFERS)) {
      expect(keys.has(key), key).toBe(true);
      for (const [slug, pct] of Object.entries(offers)) {
        expect(slug, key).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
        expect(Number.isInteger(pct) && pct >= 10 && pct <= 20, `${key} ${slug}`).toBe(true);
      }
    }
    expect(Object.values(SEASON_OFFERS).flatMap((o) => Object.keys(o))).toHaveLength(57);
  });
});
