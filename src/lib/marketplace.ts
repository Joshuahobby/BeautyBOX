// Isomorphic logic of the marketplace homepage design (DR-070): the product model the page
// renders, the Kigali-calendar campaign, offer percentages and the countdown. Ported from the
// design's script so behaviour matches it. Offer percentages come from the database's live
// offers (DR-073), which the checkout charges; the campaign calendar only frames the page.
import { offerUnitPrice } from "@/lib/offer-price";
import {
  BEST,
  CAMPAIGNS,
  DARK_THEMES,
  DAYS,
  DEPARTMENTS,
  type CampaignId,
  type DeptId,
  type ThemeId,
  type Tint,
} from "@/content/marketplace";

export type MarketVariant = {
  id: string;
  /** Shade, or "colour / length" for braiding hair; empty for single-variant products. */
  label: string;
  shade?: string;
  hex?: string;
  colour?: string;
  length?: string;
  available: boolean;
  priceRwf: number;
};

/** A live bundle on the homepage (DR-075), by market item ids, in the bundle's order. */
export type MarketBundle = {
  id: string;
  name: string;
  percentOff: number;
  itemIds: string[];
  tint: Tint;
};

export type MarketItem = {
  /** The design's product id for the design's 27 products; the slug for other products. */
  id: string;
  slug: string;
  href: string;
  name: string;
  brand: string;
  /** The design department, or null for a product outside the design's eight. */
  dept: DeptId | null;
  deptLabel: string;
  type: string;
  /** The catalogue category of the item's type (for links). */
  categorySlug: string;
  size: string;
  /** Regular shelf price (lowest available variant), before any offer. */
  price: number;
  /** The live offer's percentage (DR-073), 0 when the product is not on offer. */
  offerPct: number;
  /** The live offer's campaign name, when there is one. */
  offerCampaign: string | null;
  img: string | null;
  tint: Tint;
  rank: number;
  age: number;
  isNew: boolean;
  low: boolean;
  local: boolean;
  variants: MarketVariant[];
  /** True when the product is chosen by shade (swatches on the card). */
  shaded: boolean;
  /** Button text for a product with several options and no swatches. */
  chooseLabel: string;
};

export const rwf = (n: number) => "RWF " + n.toLocaleString("en-US");
export const round100 = (n: number) => Math.round(n / 100) * 100;

export function deptLabel(id: DeptId) {
  return DEPARTMENTS.find((d) => d.id === id)?.label ?? "";
}

/** Kigali is UTC+2 all year; the returned Date is read with its UTC getters. */
export const kigali = (ms: number) => new Date(ms + 2 * 3600 * 1000);

export function campaignFor(d: Date): CampaignId | null {
  const m = d.getUTCMonth(),
    day = d.getUTCDate(),
    wd = d.getUTCDay();
  if (m === 10 && day >= 27) return "black-friday";
  if (m === 11 && day <= 12) return "12-days";
  if (m === 11 && day <= 24) return "christmas";
  if (m === 11) return "new-year";
  if (m === 0 && day <= 10) return "new-routine";
  if (wd === 5 || wd === 6 || wd === 0) return "weekend";
  return null;
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type CampaignState = {
  id: CampaignId | null;
  name: string;
  theme: ThemeId | null;
  dark: boolean;
  dayNo: number;
  endMs: number | null;
  endsText: string;
  dealTitle: string;
  dealSub: string;
  topLong: string;
  topShort: string;
  /** Christmas season (gift tile, "The Season to Glow"). */
  inSeason: boolean;
  slide: (typeof CAMPAIGNS)[CampaignId]["slide"] | null;
  dates: string;
};

export function campaignState(nowMs: number): CampaignState {
  const kd = kigali(nowMs);
  const id = campaignFor(kd);
  const base = CAMPAIGNS[id ?? "weekend"];
  if (!id) {
    return {
      id: null, name: "", theme: null, dark: false, dayNo: 0, endMs: null, endsText: "", dealTitle: "", dealSub: "",
      topLong: "Delivering across selected Kigali areas · Pay with MTN MoMo or Airtel Money · No account needed",
      topShort: "Kigali · MoMo & Airtel Money", inSeason: false, slide: null, dates: "",
    };
  }
  let dealTitle = base.dealTitle ?? "";
  let dealSub = base.dealSub ?? "";
  let dayNo = 0;
  if (id === "12-days") {
    dayNo = kd.getUTCDate();
    const today = DAYS[dayNo - 1]!;
    dealTitle = "Day " + dayNo + ": " + today.t;
    dealSub = today.pct + "% off today’s picks until 23:59. A new deal opens tomorrow morning.";
  }
  const y = kd.getUTCFullYear();
  let eM = base.end ? base.end[0] : kd.getUTCMonth();
  let eD = base.end ? base.end[1] : kd.getUTCDate() + ((7 - kd.getUTCDay()) % 7);
  if (id === "12-days") {
    eM = 11;
    eD = dayNo;
  }
  // 23:59:59 Kigali = 21:59:59 UTC.
  const endMs = Date.UTC(y, eM, eD, 21, 59, 59);
  const endsText =
    id === "12-days"
      ? "Today’s deal ends 23:59"
      : base.end
        ? "Ends " + base.end[1] + " " + MON[base.end[0]] + ", 23:59"
        : "Ends Sunday, 23:59";
  return {
    id,
    name: base.name,
    theme: base.theme,
    dark: DARK_THEMES.includes(base.theme),
    dayNo,
    endMs,
    endsText,
    dealTitle,
    dealSub,
    topLong:
      base.name + " · " + (id === "12-days" ? "Day " + dayNo + ": " + DAYS[dayNo - 1]!.t : base.top) + " · " + endsText,
    topShort: base.short,
    inSeason: ["black-friday", "12-days", "christmas", "new-year"].includes(id),
    slide: base.slide,
    dates: base.dates,
  };
}

/** "1 day 22 hrs", "5 hrs 12 min" or "40 min", as the design's countdown. */
export function countdown(endMs: number, nowMs: number) {
  const left = Math.max(0, endMs - nowMs);
  const dH = Math.floor(left / 3600000),
    dM = Math.floor((left % 3600000) / 60000),
    dD = Math.floor(dH / 24);
  const hrs = (h: number) => h + (h === 1 ? " hr" : " hrs");
  return dD >= 1
    ? dD + (dD === 1 ? " day" : " days") + (dH % 24 ? " " + hrs(dH % 24) : "")
    : dH >= 1
      ? hrs(dH) + " " + dM + " min"
      : dM + " min";
}

// Offers are real (DR-073): the percentage comes from the product's live offer in the
// database, and the price from the same rule the checkout charges (src/lib/offer-price.ts).
// The campaign state only sets the season's theme and copy.
export function offerPct(_state: CampaignState, item: Pick<MarketItem, "offerPct">) {
  return item.offerPct || 0;
}

export function offerPrice(_state: CampaignState, item: Pick<MarketItem, "offerPct" | "price">) {
  return offerUnitPrice(item.price, item.offerPct || 0);
}

export function badgeOf(item: MarketItem): { text: string; kind: "new" | "local" | "best" } | null {
  const rank = BEST.indexOf(item.id);
  if (item.isNew) return { text: "New", kind: "new" };
  if (item.local) return { text: "Made in Rwanda", kind: "local" };
  if (rank >= 0 && rank < 5) return { text: "Bestseller", kind: "best" };
  return null;
}

/** First available variant (what bundles, boxes and looks add). */
export function firstVariant(item: MarketItem) {
  return item.variants.find((v) => v.available) ?? null;
}
