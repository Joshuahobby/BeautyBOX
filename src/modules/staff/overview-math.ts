// Pure helpers for the staff overview: periods in Kigali time, buckets and change since
// the previous period. Kept free of database access so they can be unit tested.

export const PERIODS = ["today", "7d", "30d"] as const;
export type Period = (typeof PERIODS)[number];

export const PERIOD_LABEL: Record<Period, string> = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days" };
export const PREVIOUS_LABEL: Record<Period, string> = { today: "yesterday", "7d": "the previous 7 days", "30d": "the previous 30 days" };

/** Low stock during the staged release (3 units per shade): 2 or fewer available. */
export const LOW_STOCK_UNITS = 2;
/** Target par used to fill bottle indicators on the shelf during staged release. */
export const SHELF_PAR_UNITS = 5;
/** A paid order waiting longer than this is flagged on the counter. */
export const WAITING_FLAG_MINUTES = 30;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Africa/Kigali is UTC+2 all year (no daylight saving).
const KIGALI_OFFSET = 2 * HOUR;

export function parsePeriod(value: unknown): Period {
  return typeof value === "string" && (PERIODS as readonly string[]).includes(value) ? (value as Period) : "7d";
}

/** Midnight in Kigali at the start of the day containing `at`, as a UTC instant. */
export function kigaliDayStart(at: Date): Date {
  const local = at.getTime() + KIGALI_OFFSET;
  return new Date(local - (local % DAY) - KIGALI_OFFSET);
}

export type PeriodRange = { from: Date; to: Date; prevFrom: Date; prevTo: Date; bucketMs: number; buckets: number };

/**
 * The current window runs from the start of the period to `at`; the previous window is
 * the same length, one period earlier, so "today until 15:20" compares with "yesterday
 * until 15:20".
 */
export function periodRange(period: Period, at: Date): PeriodRange {
  const dayStart = kigaliDayStart(at);
  const days = period === "today" ? 1 : period === "7d" ? 7 : 30;
  const from = new Date(dayStart.getTime() - (days - 1) * DAY);
  const shift = days * DAY;
  const bucketMs = period === "today" ? HOUR : DAY;
  const buckets = Math.max(1, Math.ceil((at.getTime() - from.getTime()) / bucketMs));
  return { from, to: at, prevFrom: new Date(from.getTime() - shift), prevTo: new Date(at.getTime() - shift), bucketMs, buckets };
}

/** Whole-percent change, or null when there is nothing earlier to compare with. */
export function percentChange(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 100);
}

export type KpiTrend =
  | { kind: "none"; text: string }
  | { kind: "zero"; text: string }
  | { kind: "up" | "down"; text: string };

/**
 * Human-readable comparison for KPI cards. When current is 0 against an earlier period,
 * avoids alarmist "-100%" pills and states the quiet period factually.
 */
export function kpiTrend(current: number, previous: number, vsLabel: string, previousFormatted?: string): KpiTrend {
  const pct = percentChange(current, previous);
  if (pct === null) return { kind: "none", text: "No earlier figures" };
  if (current === 0) {
    const prior = previousFormatted ?? String(previous);
    return { kind: "zero", text: `None (${prior} ${vsLabel})` };
  }
  return {
    kind: pct >= 0 ? "up" : "down",
    text: `${pct >= 0 ? "+" : "−"}${Math.abs(pct)}% ${vsLabel}`,
  };
}

export function bucketIndex(range: PeriodRange, at: Date): number {
  return Math.min(range.buckets - 1, Math.max(0, Math.floor((at.getTime() - range.from.getTime()) / range.bucketMs)));
}

/** Readable variant name: product title plus its option values ("Test Lip · Brownie"). */
/** Option values of a variant ("Brownie"), or "" when it has none. */
export function variantShade(attributes: unknown): string {
  const values =
    attributes && typeof attributes === "object" && !Array.isArray(attributes)
      ? Object.values(attributes as Record<string, unknown>).filter((v): v is string => typeof v === "string" && v.trim() !== "")
      : [];
  return values.join(" · ");
}

export function variantName(title: string, attributes: unknown): string {
  const shade = variantShade(attributes);
  return shade ? `${title} · ${shade}` : title;
}

export function minutesBetween(earlier: Date, later: Date): number {
  return Math.max(0, Math.floor((later.getTime() - earlier.getTime()) / 60_000));
}

/** "8 min", "52 min", "2 h 5 min", "1 d 3 h". */
export function formatAge(minutes: number): string {
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) {
    const m = minutes % 60;
    return `${Math.floor(minutes / 60)} h${m ? ` ${m} min` : ""}`;
  }
  const h = Math.floor((minutes % (24 * 60)) / 60);
  return `${Math.floor(minutes / (24 * 60))} d${h ? ` ${h} h` : ""}`;
}
