// A seller's weekly Kigali opening hours at the dispatch point: the one-tap choices, the custom week
// behind them and how a week is written out. Shared by the application screen, staff and the server.

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Day = (typeof DAYS)[number];

export const DAY_LABEL: Record<Day, string> = {
  mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday",
};
const SHORT: Record<Day, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

/** 24-hour time, "08:00". */
export const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export type DayHours = { opens: string; closes: string };
/** A closed day is null. */
export type WeeklyHours = { timezone: "Africa/Kigali" } & Record<Day, DayHours | null>;

export type HoursChoice = "MON_SAT" | "EVERY_DAY" | "CUSTOM";
export type DayForm = { open: boolean; opens: string; closes: string };
export type CustomHoursForm = Record<Day, DayForm>;

function week(of: (day: Day) => DayHours | null): WeeklyHours {
  return { timezone: "Africa/Kigali", mon: of("mon"), tue: of("tue"), wed: of("wed"), thu: of("thu"), fri: of("fri"), sat: of("sat"), sun: of("sun") };
}

export const HOURS_PRESETS: Record<Exclude<HoursChoice, "CUSTOM">, { label: string; hours: WeeklyHours }> = {
  MON_SAT: { label: "Mon–Sat 08:00–19:00", hours: week((day) => (day === "sun" ? null : { opens: "08:00", closes: "19:00" })) },
  EVERY_DAY: { label: "Every day 08:00–20:00", hours: week(() => ({ opens: "08:00", closes: "20:00" })) },
};

function dayOf(value: unknown): DayHours | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const { opens, closes } = value as Record<string, unknown>;
  if (typeof opens !== "string" || typeof closes !== "string" || !CLOCK.test(opens) || !CLOCK.test(closes) || opens >= closes) return undefined;
  return { opens, closes };
}

/** A stored value as a week, or null when it is not a complete and valid one. */
export function parseHours(value: unknown): WeeklyHours | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.timezone !== "Africa/Kigali") return null;
  const days = DAYS.map((day) => [day, dayOf(record[day])] as const);
  if (days.some(([, hours]) => hours === undefined) || days.every(([, hours]) => hours === null)) return null;
  return { timezone: "Africa/Kigali", ...(Object.fromEntries(days) as Record<Day, DayHours | null>) };
}

const same = (a: DayHours | null, b: DayHours | null) => a?.opens === b?.opens && a?.closes === b?.closes;

export function choiceOf(hours: WeeklyHours | null): HoursChoice | "" {
  if (!hours) return "";
  const preset = (["MON_SAT", "EVERY_DAY"] as const).find((key) => DAYS.every((day) => same(HOURS_PRESETS[key].hours[day], hours[day])));
  return preset ?? "CUSTOM";
}

/** The day-by-day fields behind "Custom hours": the saved week, or Monday to Saturday to start from. */
export function customForm(hours: WeeklyHours | null): CustomHoursForm {
  const from = hours ?? HOURS_PRESETS.MON_SAT.hours;
  return Object.fromEntries(
    DAYS.map((day) => [day, from[day] ? { open: true, ...from[day] } : { open: false, opens: "08:00", closes: "19:00" }]),
  ) as CustomHoursForm;
}

export function hoursFromForm(
  choice: HoursChoice | "",
  custom: CustomHoursForm,
): { ok: true; hours: WeeklyHours } | { ok: false; errors: Record<string, string> } {
  if (choice === "") return { ok: false, errors: { hours: "Choose your opening hours." } };
  if (choice !== "CUSTOM") return { ok: true, hours: HOURS_PRESETS[choice].hours };
  const errors: Record<string, string> = {};
  for (const day of DAYS) {
    const { open, opens, closes } = custom[day];
    if (!open) continue;
    if (!CLOCK.test(opens) || !CLOCK.test(closes)) errors[`hours-${day}`] = `Enter the opening and closing time for ${DAY_LABEL[day]}.`;
    else if (opens >= closes) errors[`hours-${day}`] = `${DAY_LABEL[day]} must close after it opens.`;
  }
  if (DAYS.every((day) => !custom[day].open)) errors.hours = "Choose at least one day you are open.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, hours: week((day) => (custom[day].open ? { opens: custom[day].opens, closes: custom[day].closes } : null)) };
}

/** "Mon–Sat 08:00–19:00": runs of days with the same times; closed days are left out. */
export function describeHours(hours: WeeklyHours): string {
  const runs: { from: Day; to: Day; hours: DayHours }[] = [];
  let previous: DayHours | null = null;
  for (const day of DAYS) {
    const today = hours[day];
    if (today && previous && same(today, previous)) runs[runs.length - 1]!.to = day;
    else if (today) runs.push({ from: day, to: day, hours: today });
    previous = today;
  }
  return runs
    .map(({ from, to, hours: times }) => {
      const days = from === "mon" && to === "sun" ? "Every day" : from === to ? SHORT[from] : `${SHORT[from]}–${SHORT[to]}`;
      return `${days} ${times.opens}–${times.closes}`;
    })
    .join(", ");
}
