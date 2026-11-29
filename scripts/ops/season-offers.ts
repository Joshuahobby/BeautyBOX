// Real season offers (DR-074) on the published real catalogue, from src/content/season-offers.ts:
// Black Friday Weekend, 12 Days of Beauty, Christmas Beauty Gifts, New Year Glow and New Year,
// New Routine, in Kigali time. Run from the operator's machine with the settings file:
//
//   npx tsx --conditions=react-server --env-file=<settings file> scripts/ops/season-offers.ts
//       shows every planned offer with its regular and offer price, and creates nothing;
//   ... scripts/ops/season-offers.ts --apply
//       creates the offers marked "new", recorded under the only active ADMIN
//       (or --staff-email <address> for another ADMIN or OPERATIONS member).
//
// Windows already over are skipped. An offer already made for a window (even if it was ended
// in Staff), or a window that overlaps another offer on the same product, is left alone, so
// running it again is safe. Each offer is created through createOffers, like Staff → Offers:
// validated and audited. Refused in production: use Staff → Offers there.
import { serverEnv } from "@/server/env";
import { db } from "@/server/db";
import { formatRwf } from "@/modules/shared/money";
import { SEASON_OFFERS } from "@/content/season-offers";
import {
  applySeasonOffers,
  planSeasonOffers,
  seasonOffersStaff,
  type SeasonOfferLine,
} from "@/modules/catalog/season-offers";

const kigali = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Kigali",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const LABEL: Record<SeasonOfferLine["status"], string> = {
  NEW: "new",
  EXISTS: "already made",
  OVERLAPS: "skipped: overlaps",
  NO_EFFECT: "skipped: no lower price after rounding",
  NOT_FOUND: "skipped: no product with this slug",
  NOT_REAL: "skipped: not a published real product",
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const env = serverEnv().APP_ENV;
  if (env === "production") throw new Error("Refused in production: create offers in Staff → Offers.");
  const apply = process.argv.includes("--apply");
  const at = new Date();
  const lines = await planSeasonOffers(SEASON_OFFERS, at);

  let campaign = "";
  for (const l of lines) {
    if (l.window.campaign !== campaign) {
      campaign = l.window.campaign;
      const last = new Date(l.window.endsAt.getTime() - 60_000);
      console.log(`\n${campaign}: ${kigali.format(l.window.startsAt)} to ${kigali.format(last)} (Kigali)`);
    }
    const price =
      l.regularRwf === null || l.offerRwf === null ? "" : `  ${formatRwf(l.regularRwf)} -> ${formatRwf(l.offerRwf)}`;
    const note = l.note ? ` (${l.note})` : "";
    console.log(`  ${String(l.percentOff).padStart(2)}%  ${l.title ?? l.slug}${price}  [${LABEL[l.status]}${note}]`);
  }
  const count = (s: SeasonOfferLine["status"]) => lines.filter((l) => l.status === s).length;
  console.log(
    `\n[season-offers] ${env}: ${count("NEW")} new, ${count("EXISTS")} already made, ` +
      `${lines.length - count("NEW") - count("EXISTS")} skipped.`,
  );
  if (!apply) {
    console.log("[season-offers] nothing was created. Run again with --apply to create the new offers.");
    return;
  }
  const staff = await seasonOffersStaff(arg("staff-email"));
  const { created } = await applySeasonOffers(staff, lines);
  console.log(`[season-offers] created ${created} offers, recorded under ${staff.displayName} (${staff.role}).`);
}

main()
  .then(() => db().$disconnect())
  .catch(async (error) => {
    console.error("[season-offers] failed:", error instanceof Error ? error.message : error);
    await db().$disconnect();
    process.exit(1);
  });
