// Staging shop configuration (DR-044). Runs against the staging database
// with the staging settings file, from the operator's machine (staging-bootstrap.ts --seed):
//   npx tsx --conditions=react-server --env-file=.env.staging.local scripts/seed-staging.ts
// Refused unless APP_ENV=staging and the database profile says STAGING with demo data allowed
// (scripts/ops/staging-bootstrap.ts sets that up).
//
// The founder approved withdrawing all demo products from the staging catalogue on
// 30 November 2026 (G4's last item). The staging catalogue's products now come only
// from the reviewed supplier import (counted stock verified on 30 November 2026),
// so this seed adds no products, offers or bundles: it only ensures the shop's base
// configuration (seller, dispatch location, tariff, settings version) exists.
// Existing rows are never changed. Safe to run again: it adds only what is missing.
import { db } from "@/server/db";
import { assertFixturesAllowed, seedBaseConfiguration } from "@/modules/dev/fixtures";

async function shopBase(): Promise<{ sellerId: string; locationId: string }> {
  // The base configuration (seller, dispatch point, tariff, settings) is created in one
  // transaction, so it is either all there or not there at all.
  const current = await db().settingsVersion.findFirst({ orderBy: { version: "desc" } });
  if (current) {
    const location = await db().dispatchLocation.findUniqueOrThrow({ where: { id: current.activeLocationId } });
    return { sellerId: location.sellerId, locationId: location.id };
  }
  // No SMS provider in staging yet, so customer notifications stay off.
  const { seller, location } = await seedBaseConfiguration({ staging: true, notificationsEnabled: false, kigaliDelivery: true });
  console.log("[seed-staging] shop configuration added");
  return { sellerId: seller.id, locationId: location.id };
}

async function main() {
  await assertFixturesAllowed({ staging: true });
  await shopBase();
  console.log("[seed-staging] staging shop configuration present; no demo products are seeded");
}

main()
  .then(() => db().$disconnect())
  .catch(async (error) => {
    console.error("[seed-staging] failed:", error instanceof Error ? error.message : error);
    await db().$disconnect();
    process.exit(1);
  });
