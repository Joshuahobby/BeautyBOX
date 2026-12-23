import { DEFAULT_KIGALI_DELIVERY_PROMISE } from "./delivery-promise";
import { CLOCK, DAYS, DAY_LABEL, type Day, type WeeklyHours } from "./weekly-hours";

export type { WeeklyHours } from "./weekly-hours";

type DeliveryWindowInput = {
  now: Date;
  hasThirdPartyShop: boolean;
  cutoffKigali: string;
  closingBufferMinutes: number;
  /** Weekly opening hours for third-party shops only. */
  shopHours: readonly (WeeklyHours | null)[];
  /** Stored storefront delivery promise override (DR-058). */
  sameDayLabel?: string;
};

const kigaliClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "Africa/Kigali",
  weekday: "short",
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
});

function minutes(clock: string): number {
  return Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
}

/** The Kigali weekday and the minutes since midnight there, seconds included as a fraction. */
function kigaliMoment(now: Date): { day: Day; current: number } {
  const parts = kigaliClock.formatToParts(now);
  const day = parts.find((p) => p.type === "weekday")!.value.toLowerCase() as Day;
  const hour = Number(parts.find((p) => p.type === "hour")!.value);
  const minute = Number(parts.find((p) => p.type === "minute")!.value);
  return { day, current: hour * 60 + minute + now.getUTCSeconds() / 60 + now.getUTCMilliseconds() / 60000 };
}

function validRange(range: WeeklyHours[Day] | undefined): range is { opens: string; closes: string } {
  return Boolean(range && CLOCK.test(range.opens) && CLOCK.test(range.closes) && range.opens < range.closes);
}

/** Whether the Kigali same-day cutoff ("16:30") has passed at `now`. The exact cutoff timestamp (16:30:00.000) is still in time; any moment after it is past cutoff. */
export function isAfterKigaliCutoff(now: Date, cutoffKigali: string): boolean {
  if (!CLOCK.test(cutoffKigali)) throw new RangeError("Invalid Kigali cutoff");
  return kigaliMoment(now).current > minutes(cutoffKigali);
}

/**
 * Whether a shop is open at `now` in Kigali and, when it is not, when it opens next ("Opens today at
 * 08:00", "Opens tomorrow at 08:00", "Opens Monday at 08:00"). A shop without stored hours is shown as
 * open: there is nothing true to announce about it.
 */
export function kigaliOpenState(hours: WeeklyHours | null, now: Date): { openNow: boolean; nextOpenLabel: string | null } {
  if (!hours) return { openNow: true, nextOpenLabel: null };
  const { day, current } = kigaliMoment(now);
  const today = hours[day];
  if (validRange(today) && current >= minutes(today.opens) && current < minutes(today.closes)) return { openNow: true, nextOpenLabel: null };
  if (validRange(today) && current < minutes(today.opens)) return { openNow: false, nextOpenLabel: `Opens today at ${today.opens}` };
  const from = DAYS.indexOf(day);
  for (let ahead = 1; ahead <= DAYS.length; ahead++) {
    const next = DAYS[(from + ahead) % DAYS.length]!;
    const range = hours[next];
    if (validRange(range)) return { openNow: false, nextOpenLabel: `Opens ${ahead === 1 ? "tomorrow" : DAY_LABEL[next]} at ${range.opens}` };
  }
  return { openNow: false, nextOpenLabel: null };
}

function sameDay(reason: "BEFORE_CUTOFF" | "FIRST_PARTY_ONLY", label: string) {
  return { window: "SAME_DAY", label, reason } as const;
}

function nextMorning(reason: "AFTER_CUTOFF" | "SHOP_CLOSING_SOON" | "SHOP_CLOSED") {
  return { window: "NEXT_MORNING", label: "Next morning in Kigali", reason } as const;
}

export function evaluateKigaliDeliveryWindow(input: DeliveryWindowInput) {
  const label = input.sameDayLabel ?? DEFAULT_KIGALI_DELIVERY_PROMISE;
  if (!input.hasThirdPartyShop) return sameDay("FIRST_PARTY_ONLY", label);

  const { now, cutoffKigali, closingBufferMinutes, shopHours } = input;
  if (!CLOCK.test(cutoffKigali) || !Number.isFinite(closingBufferMinutes) || closingBufferMinutes < 0) {
    throw new RangeError("Invalid Kigali cutoff or shop closing buffer");
  }
  const cutoff = minutes(cutoffKigali);
  const { day, current } = kigaliMoment(now);
  if (current > cutoff) return nextMorning("AFTER_CUTOFF");
  if (shopHours.length === 0) return nextMorning("SHOP_CLOSED");

  let closingSoon = false;
  for (const week of shopHours) {
    const range = week?.[day];
    // WeeklyHours supports same-day opening intervals only. Missing hours or a null day fail closed.
    if (!range || !CLOCK.test(range.opens) || !CLOCK.test(range.closes) || range.opens >= range.closes) {
      return nextMorning("SHOP_CLOSED");
    }
    const opening = minutes(range.opens);
    const closing = minutes(range.closes);
    if (current >= closing || opening > cutoff) return nextMorning("SHOP_CLOSED");
    if (closing - Math.max(current, opening) < closingBufferMinutes) closingSoon = true;
  }
  return closingSoon ? nextMorning("SHOP_CLOSING_SOON") : sameDay("BEFORE_CUTOFF", label);
}
