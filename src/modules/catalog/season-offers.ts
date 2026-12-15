import "server-only";
import { randomUUID } from "node:crypto";
import { currentSettings } from "@/modules/settings/settings";
import { isProductEligible, productVisibilitySelect } from "@/modules/inventory/eligibility";
import { db } from "@/server/db";
import { offerUnitPrice } from "@/lib/offer-price";
import { seasonWindows, type SeasonWindow } from "@/lib/season-calendar";
import type { SeasonOfferPlan } from "@/content/season-offers";
import type { StaffIdentity } from "@/modules/staff/identity";
import { createOffers } from "./offers";

// Real season offers (DR-074): turns a plan (src/content/season-offers.ts) into offers on the
// real, published catalogue through createOffers, so each one is validated and audited like an
// offer made in Staff → Offers. planSeasonOffers only reads; applySeasonOffers writes.

export type SeasonOfferStatus =
  | "NEW" // will be created
  | "EXISTS" // already made for this window (live, scheduled or ended): left alone
  | "OVERLAPS" // another offer on the product covers part of this window: left alone
  | "NO_EFFECT" // rounding would not lower the price
  | "NOT_FOUND"
  | "NOT_REAL"; // not a published real (VERIFIED) product

export type SeasonOfferLine = {
  window: SeasonWindow;
  slug: string;
  percentOff: number;
  status: SeasonOfferStatus;
  productId: string | null;
  title: string | null;
  /** Lowest regular price among the product's active options, and its offer price. */
  regularRwf: number | null;
  offerRwf: number | null;
  /** The overlapping offer's campaign, for OVERLAPS. */
  note: string | null;
};

/** The plan's offers for windows not yet over at `at`, each with what applying would do. */
export async function planSeasonOffers(plan: SeasonOfferPlan, at: Date): Promise<SeasonOfferLine[]> {
  const windows = seasonWindows(at).filter((w) => w.endsAt > at && plan[w.key]);
  const slugs = [...new Set(windows.flatMap((w) => Object.keys(plan[w.key]!)))];
  const settings = await currentSettings(db());
  const products = await db().product.findMany({
    where: { slug: { in: slugs } },
    select: {
      id: true,
      slug: true,
      title: true,
      ...productVisibilitySelect,
      variants: { where: { isActive: true }, select: { priceRwf: true } },
    },
  });
  const eligible = products.filter((p) => isProductEligible(p, settings));
  const bySlug = new Map(eligible.map((p) => [p.slug, p]));
  const offers = await db().offer.findMany({
    where: { productId: { in: eligible.map((p) => p.id) }, endsAt: { gt: at } },
  });

  const lines: SeasonOfferLine[] = [];
  for (const window of windows) {
    for (const [slug, percentOff] of Object.entries(plan[window.key]!)) {
      const product = bySlug.get(slug);
      const base = { window, slug, percentOff, productId: product?.id ?? null, title: product?.title ?? null, note: null };
      if (!product) {
        lines.push({ ...base, status: "NOT_FOUND", regularRwf: null, offerRwf: null });
        continue;
      }
      const regular = product.variants.length ? Math.min(...product.variants.map((v) => Number(v.priceRwf))) : null;
      const priced = { regularRwf: regular, offerRwf: regular === null ? null : offerUnitPrice(regular, percentOff) };
      if (product.publishState !== "PUBLISHED" || product.dataOrigin !== "VERIFIED" || regular === null) {
        lines.push({ ...base, ...priced, status: "NOT_REAL" });
        continue;
      }
      const mine = offers.filter((o) => o.productId === product.id);
      if (mine.some((o) => o.campaign === window.campaign && o.startsAt.getTime() === window.startsAt.getTime())) {
        lines.push({ ...base, ...priced, status: "EXISTS" });
        continue;
      }
      const overlap = mine.find(
        (o) => o.startsAt < window.endsAt && o.endsAt > window.startsAt && (!o.endedAt || o.endedAt > window.startsAt),
      );
      if (overlap) {
        lines.push({ ...base, ...priced, status: "OVERLAPS", note: overlap.campaign });
        continue;
      }
      lines.push({ ...base, ...priced, status: priced.offerRwf === regular ? "NO_EFFECT" : "NEW" });
    }
  }
  return lines;
}

/** Creates the plan's NEW offers, one createOffers call per window and percentage. */
export async function applySeasonOffers(staff: StaffIdentity, lines: SeasonOfferLine[]): Promise<{ created: number }> {
  const groups = new Map<string, { window: SeasonWindow; percentOff: number; productIds: string[] }>();
  for (const line of lines) {
    if (line.status !== "NEW" || !line.productId) continue;
    const key = `${line.window.key}:${line.percentOff}`;
    const group = groups.get(key) ?? { window: line.window, percentOff: line.percentOff, productIds: [] };
    group.productIds.push(line.productId);
    groups.set(key, group);
  }
  let created = 0;
  for (const g of groups.values()) {
    const offers = await createOffers(
      staff,
      {
        productIds: g.productIds,
        campaign: g.window.campaign,
        percentOff: g.percentOff,
        startsAt: g.window.startsAt.toISOString(),
        endsAt: g.window.endsAt.toISOString(),
      },
      randomUUID(),
      null,
    );
    created += offers.length;
  }
  return { created };
}

/** The staff member the offers are recorded under: by e-mail, or the only active ADMIN. */
export async function seasonOffersStaff(email?: string): Promise<StaffIdentity> {
  const members = await db().staffMember.findMany({
    where: { isActive: true, role: { in: email ? ["ADMIN", "OPERATIONS"] : ["ADMIN"] }, ...(email ? { email: email.trim().toLowerCase() } : {}) },
  });
  if (members.length !== 1) {
    throw new Error(
      email
        ? "No active ADMIN or OPERATIONS staff member has that e-mail address."
        : `Expected exactly one active ADMIN, found ${members.length}: name one with --staff-email.`,
    );
  }
  const m = members[0]!;
  return { staffId: m.id, authUserId: m.authUserId, role: m.role, displayName: m.displayName, email: m.email, roleVersion: m.roleVersion };
}
