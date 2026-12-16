import { describe, expect, it } from "vitest";
import { choiceOf, customForm, describeHours, HOURS_PRESETS, hoursFromForm, parseHours, type WeeklyHours } from "@/lib/weekly-hours";

const custom: WeeklyHours = {
  timezone: "Africa/Kigali",
  mon: { opens: "09:00", closes: "17:00" }, tue: { opens: "09:00", closes: "17:00" }, wed: null,
  thu: { opens: "09:00", closes: "17:00" }, fri: { opens: "09:00", closes: "20:00" }, sat: { opens: "10:00", closes: "14:00" }, sun: null,
};

describe("weekly Kigali opening hours", () => {
  it("offers the two one-tap choices from the design", () => {
    expect(HOURS_PRESETS.MON_SAT.label).toBe("Mon–Sat 08:00–19:00");
    expect(HOURS_PRESETS.EVERY_DAY.label).toBe("Every day 08:00–20:00");
    expect(describeHours(HOURS_PRESETS.MON_SAT.hours)).toBe("Mon–Sat 08:00–19:00");
    expect(describeHours(HOURS_PRESETS.EVERY_DAY.hours)).toBe("Every day 08:00–20:00");
    expect(HOURS_PRESETS.MON_SAT.hours.sun).toBeNull();
  });

  it("describes a custom week by runs of days with the same times", () => {
    expect(describeHours(custom)).toBe("Mon–Tue 09:00–17:00, Thu 09:00–17:00, Fri 09:00–20:00, Sat 10:00–14:00");
  });

  it("recognises which choice a saved week is", () => {
    expect(choiceOf(null)).toBe("");
    expect(choiceOf(HOURS_PRESETS.MON_SAT.hours)).toBe("MON_SAT");
    expect(choiceOf(HOURS_PRESETS.EVERY_DAY.hours)).toBe("EVERY_DAY");
    expect(choiceOf(custom)).toBe("CUSTOM");
  });

  it("builds the week from the choice, keeping the seller's own days for custom", () => {
    expect(hoursFromForm("MON_SAT", customForm(null))).toEqual({ ok: true, hours: HOURS_PRESETS.MON_SAT.hours });
    expect(hoursFromForm("CUSTOM", customForm(custom))).toEqual({ ok: true, hours: custom });
  });

  it("says what is wrong with an unfinished choice", () => {
    expect(hoursFromForm("", customForm(null))).toEqual({ ok: false, errors: { hours: "Choose your opening hours." } });
    const form = customForm(custom);
    form.mon = { open: true, opens: "17:00", closes: "09:00" };
    form.tue = { open: true, opens: "", closes: "09:00" };
    expect(hoursFromForm("CUSTOM", form)).toEqual({
      ok: false,
      errors: { "hours-mon": "Monday must close after it opens.", "hours-tue": "Enter the opening and closing time for Tuesday." },
    });
    const closed = customForm(null);
    for (const day of Object.values(closed)) day.open = false;
    expect(hoursFromForm("CUSTOM", closed)).toEqual({ ok: false, errors: { hours: "Choose at least one day you are open." } });
  });

  it("reads back only a complete, valid week", () => {
    expect(parseHours(custom)).toEqual(custom);
    expect(parseHours({ text: "24/7" })).toBeNull();
    expect(parseHours(null)).toBeNull();
    expect(parseHours({ ...custom, mon: { opens: "9", closes: "17:00" } })).toBeNull();
    expect(parseHours({ ...custom, timezone: "UTC" })).toBeNull();
  });
});
