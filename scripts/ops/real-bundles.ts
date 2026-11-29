// Real bundles (DR-075) on the published real catalogue, from src/content/real-bundles.ts.
// Run from the operator's machine with the settings file:
//
//   npx tsx --conditions=react-server --env-file=<settings file> scripts/ops/real-bundles.ts
//       shows every planned bundle with its products and price, and creates nothing;
//   ... scripts/ops/real-bundles.ts --apply
//       creates the bundles marked "new", starting now with no end, recorded under the only
//       active ADMIN (or --staff-email <address> for another ADMIN or OPERATIONS member).
//
// A real bundle with the same name (even one ended in Staff) is left alone, so running it
// again is safe. Each bundle is created through createBundle, like Staff → Bundles: validated
// and audited. Refused in production: use Staff → Bundles there.
import { serverEnv } from "@/server/env";
import { db } from "@/server/db";
import { formatRwf } from "@/modules/shared/money";
import { REAL_BUNDLES } from "@/content/real-bundles";
import { applyBundlePlan, planBundles, type BundlePlanLine } from "@/modules/catalog/bundles";
import { seasonOffersStaff } from "@/modules/catalog/season-offers";

const LABEL: Record<BundlePlanLine["status"], string> = {
  NEW: "new",
  EXISTS: "already made",
  NOT_FOUND: "skipped: a product slug was not found",
  NOT_REAL: "skipped: not all published real products",
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const env = serverEnv().APP_ENV;
  if (env === "production") throw new Error("Refused in production: create bundles in Staff → Bundles.");
  const apply = process.argv.includes("--apply");
  const lines = await planBundles(REAL_BUNDLES);
  for (const b of lines) {
    const price =
      b.regularSumRwf !== null && b.bundlePriceRwf !== null
        ? `: ${formatRwf(b.regularSumRwf)} -> ${formatRwf(b.bundlePriceRwf)} (save ${formatRwf(b.regularSumRwf - b.bundlePriceRwf)})`
        : "";
    console.log(`\n${b.name}, ${b.percentOff}% off${price}  [${LABEL[b.status]}]`);
    for (const p of b.products) {
      console.log(`  ${p.title ?? p.slug}${p.regularRwf === null ? "" : `  ${formatRwf(p.regularRwf)}`}`);
    }
  }
  const count = (s: BundlePlanLine["status"]) => lines.filter((l) => l.status === s).length;
  console.log(`\n[real-bundles] ${env}: ${count("NEW")} new, ${count("EXISTS")} already made, ${lines.length - count("NEW") - count("EXISTS")} skipped.`);
  console.log("[real-bundles] a product on a better offer keeps its offer price inside a bundle (savings never stack).");
  if (!apply) {
    console.log("[real-bundles] nothing was created. Run again with --apply to create the new bundles.");
    return;
  }
  const staff = await seasonOffersStaff(arg("staff-email"));
  const { created } = await applyBundlePlan(staff, lines);
  console.log(`[real-bundles] created ${created} bundles, recorded under ${staff.displayName} (${staff.role}).`);
}

main()
  .then(() => db().$disconnect())
  .catch(async (error) => {
    console.error("[real-bundles] failed:", error instanceof Error ? error.message : error);
    await db().$disconnect();
    process.exit(1);
  });
