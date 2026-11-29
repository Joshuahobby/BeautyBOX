// The season's offer windows in Kigali time (UTC+2 all year), shared by the demo offers seed
// (DR-073) and the real season offers (DR-074) so both follow the homepage's campaign calendar.
// The season runs from late November to 10 January; in January it is the season that began
// the previous November. Each window starts at 00:00 Kigali on its first day and ends at 00:00
// Kigali after its last day (shown to shoppers as 23:59).
import { CAMPAIGNS, DAYS } from "@/content/marketplace";

export type SeasonWindow = {
  /** "black-friday", "12-days-1" … "12-days-12", "christmas", "new-year" or "new-routine". */
  key: string;
  campaign: string;
  startsAt: Date;
  endsAt: Date;
};

/** 00:00 in Kigali on the given calendar day (month is 0-based). */
const kigaliMidnight = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d, -2, 0, 0));

export function seasonYear(at: Date): number {
  const kigali = new Date(at.getTime() + 2 * 3600 * 1000);
  return kigali.getUTCMonth() === 0 ? kigali.getUTCFullYear() - 1 : kigali.getUTCFullYear();
}

/** Every window of the season that includes `at`, in calendar order (windows may be over). */
export function seasonWindows(at: Date): SeasonWindow[] {
  const year = seasonYear(at);
  const windows: SeasonWindow[] = [
    { key: "black-friday", campaign: CAMPAIGNS["black-friday"].name, startsAt: kigaliMidnight(year, 10, 27), endsAt: kigaliMidnight(year, 11, 1) },
  ];
  DAYS.forEach((_, i) =>
    windows.push({
      key: `12-days-${i + 1}`,
      campaign: `${CAMPAIGNS["12-days"].name} · Day ${i + 1}`,
      startsAt: kigaliMidnight(year, 11, i + 1),
      endsAt: kigaliMidnight(year, 11, i + 2),
    }),
  );
  windows.push(
    { key: "christmas", campaign: CAMPAIGNS.christmas.name, startsAt: kigaliMidnight(year, 11, 13), endsAt: kigaliMidnight(year, 11, 25) },
    { key: "new-year", campaign: CAMPAIGNS["new-year"].name, startsAt: kigaliMidnight(year, 11, 25), endsAt: kigaliMidnight(year + 1, 0, 1) },
    { key: "new-routine", campaign: CAMPAIGNS["new-routine"].name, startsAt: kigaliMidnight(year + 1, 0, 1), endsAt: kigaliMidnight(year + 1, 0, 11) },
  );
  return windows;
}
