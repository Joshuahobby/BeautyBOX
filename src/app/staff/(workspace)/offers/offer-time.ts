// Kigali time helpers (Africa/Kigali is UTC+2 all year, with no daylight saving time).

const KIGALI_OFFSET_MS = 2 * 3_600_000;

const kigaliYearFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Africa/Kigali",
  year: "numeric",
});

const kigaliSameYearFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Kigali",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

const kigaliWithYearFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Kigali",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** Converts a "YYYY-MM-DDTHH:mm" datetime-local value typed in Kigali time into an ISO instant. */
export function kigaliInputToIso(local: string): string {
  const trimmed = local.trim();
  if (!trimmed) return "";
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) return `${trimmed}:00+02:00`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(trimmed)) return `${trimmed}+02:00`;
  return trimmed;
}

/** Converts an ISO instant or Date into a "YYYY-MM-DDTHH:mm" datetime-local value in Kigali time. */
export function isoToKigaliInput(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Date(date.getTime() + KIGALI_OFFSET_MS).toISOString().slice(0, 16);
}

/** Formats an instant in Kigali time, showing the year whenever it differs from referenceNow's Kigali year. */
export function formatOfferDateTime(value: string | Date, referenceNow: Date = new Date()): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const sameYear = kigaliYearFormat.format(date) === kigaliYearFormat.format(referenceNow);
  return (sameYear ? kigaliSameYearFormat : kigaliWithYearFormat).format(date);
}

function formatDurationDelta(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.round(totalMinutes / 60);
  if (totalHours < 24) return `${totalHours}h`;
  const totalDays = Math.round(totalHours / 24);
  return `${totalDays}d`;
}

export function describeOfferTiming(
  offer: {
    status: "LIVE" | "SCHEDULED" | "ENDED";
    startsAt: string;
    endsAt: string;
    endedAt: string | null;
    endedEarly: boolean;
  },
  referenceNow: Date = new Date(),
): { text: string; urgent: boolean } {
  const nowMs = referenceNow.getTime();
  if (offer.status === "LIVE") {
    const remainingMs = new Date(offer.endsAt).getTime() - nowMs;
    return {
      text: `Ends in ${formatDurationDelta(remainingMs)}`,
      urgent: remainingMs > 0 && remainingMs <= 24 * 3_600_000,
    };
  }
  if (offer.status === "SCHEDULED") {
    const untilStartMs = new Date(offer.startsAt).getTime() - nowMs;
    return {
      text: `Starts in ${formatDurationDelta(untilStartMs)}`,
      urgent: false,
    };
  }
  if (offer.endedEarly && offer.endedAt) {
    return {
      text: `Ended early · ${formatOfferDateTime(offer.endedAt, referenceNow)}`,
      urgent: false,
    };
  }
  return {
    text: `Completed · ${formatOfferDateTime(offer.endsAt, referenceNow)}`,
    urgent: false,
  };
}

export type SchedulePresetKind = "now-24h" | "now-3d" | "now-7d" | "tomorrow-24h";

export function schedulePreset(
  kind: SchedulePresetKind,
  referenceNow: Date = new Date(),
): { startsAt: string; endsAt: string } {
  if (kind === "tomorrow-24h") {
    const kigaliNow = new Date(referenceNow.getTime() + KIGALI_OFFSET_MS);
    const tomorrowMidnightMs =
      Date.UTC(kigaliNow.getUTCFullYear(), kigaliNow.getUTCMonth(), kigaliNow.getUTCDate() + 1, 0, 0) -
      KIGALI_OFFSET_MS;
    return {
      startsAt: isoToKigaliInput(new Date(tomorrowMidnightMs)),
      endsAt: isoToKigaliInput(new Date(tomorrowMidnightMs + 24 * 3_600_000)),
    };
  }
  const durationHours = kind === "now-24h" ? 24 : kind === "now-3d" ? 72 : 168;
  return {
    startsAt: isoToKigaliInput(referenceNow),
    endsAt: isoToKigaliInput(new Date(referenceNow.getTime() + durationHours * 3_600_000)),
  };
}

/** True when two valid [start, end) windows overlap. */
export function windowsOverlap(aStartIso: string, aEndIso: string, bStartIso: string, bEndIso: string): boolean {
  const aStart = Date.parse(aStartIso);
  const aEnd = Date.parse(aEndIso);
  const bStart = Date.parse(bStartIso);
  const bEnd = Date.parse(bEndIso);
  if ([aStart, aEnd, bStart, bEnd].some(Number.isNaN)) return false;
  if (aEnd <= aStart || bEnd <= bStart) return false;
  return aStart < bEnd && aEnd > bStart;
}

/** Human summary of a selected start/end pair in Kigali time. */
export function describeWindowSpan(startsAtLocal: string, endsAtLocal: string): { valid: boolean; text: string } | null {
  if (!startsAtLocal || !endsAtLocal) return null;
  const start = Date.parse(kigaliInputToIso(startsAtLocal));
  const end = Date.parse(kigaliInputToIso(endsAtLocal));
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  if (end <= start) return { valid: false, text: "End must be after start." };
  const hours = Math.round((end - start) / 3_600_000);
  if (hours < 24) {
    const mins = Math.round((end - start) / 60_000);
    return {
      valid: true,
      text: mins < 60 ? `${mins} minutes (Kigali UTC+2)` : `${hours} ${hours === 1 ? "hour" : "hours"} (Kigali UTC+2)`,
    };
  }
  const days = Math.round((hours / 24) * 10) / 10;
  return {
    valid: true,
    text: `${days} ${days === 1 ? "day" : "days"} (Kigali UTC+2)`,
  };
}
