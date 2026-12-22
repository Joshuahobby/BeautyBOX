import { DEFAULT_KIGALI_DELIVERY_PROMISE } from "./delivery-promise";
import { CLOCK, type Day, type WeeklyHours } from "./weekly-hours";

export type { WeeklyHours } from "./weekly-hours";

type DeliveryWindowInput = {
  now: Date;
  hasThirdPartyShop: boolean;
  cutoffKigali: string;
  closingBufferMinutes: number;
  shopHours: readonly (WeeklyHours | null)[];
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

function sameDay(reason: "BEFORE_CUTOFF" | "FIRST_PARTY_ONLY") {
  return { window: "SAME_DAY", label: DEFAULT_KIGALI_DELIVERY_PROMISE, reason } as const;
}

function nextMorning(reason: "AFTER_CUTOFF" | "SHOP_CLOSING_SOON" | "SHOP_CLOSED") {
  return { window: "NEXT_MORNING", label: "Next morning in Kigali", reason } as const;
}

export function evaluateKigaliDeliveryWindow(input: DeliveryWindowInput) {
  if (!input.hasThirdPartyShop) return sameDay("FIRST_PARTY_ONLY");

  const { now, cutoffKigali, closingBufferMinutes, shopHours } = input;
  if (!CLOCK.test(cutoffKigali) || !Number.isFinite(closingBufferMinutes) || closingBufferMinutes < 0) {
    throw new RangeError("Invalid Kigali cutoff or shop closing buffer");
  }
  const parts = kigaliClock.formatToParts(now);
  const day = parts.find((p) => p.type === "weekday")!.value.toLowerCase() as Day;
  const hour = Number(parts.find((p) => p.type === "hour")!.value);
  const minute = Number(parts.find((p) => p.type === "minute")!.value);
  const current = hour * 60 + minute + now.getUTCSeconds() / 60 + now.getUTCMilliseconds() / 60000;
  if (current > minutes(cutoffKigali)) return nextMorning("AFTER_CUTOFF");

  let closingSoon = false;
  for (const week of shopHours) {
    if (week === null) continue;
    const range = week[day];
    // WeeklyHours supports same-day opening intervals only. A null day means closed.
    if (!range || !CLOCK.test(range.opens) || !CLOCK.test(range.closes) || range.opens >= range.closes) {
      return nextMorning("SHOP_CLOSED");
    }
    const closing = minutes(range.closes);
    if (current < minutes(range.opens) || current >= closing) return nextMorning("SHOP_CLOSED");
    if (closing - current < closingBufferMinutes) closingSoon = true;
  }
  return closingSoon ? nextMorning("SHOP_CLOSING_SOON") : sameDay("BEFORE_CUTOFF");
}
