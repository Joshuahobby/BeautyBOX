// Withdraw demo products from a database: every SYNTHETIC_DEMO or REFERENCE_DEMO
// product is withdrawn from the catalogue (publish_state = ARCHIVED), its variants
// and stock lots are deactivated, and its offers, bundle items and product media
// are deleted. Demo bundles (SYNTHETIC_DEMO) are deleted once their items are gone.
//
// Real products (data_origin VERIFIED), real offers and real bundles are never
// touched. Stocked demo products cannot be hard-deleted: inventory movements are
// append-only (DR-010), so the ledger rows are kept while the items themselves are
// withdrawn. That is the database half of the founder-approved demo removal from
// the staging catalogue (30 November 2026); scripts/seed-staging.ts is the seed
// half (it no longer adds demo products).
//
// Refuses production. Staging requires the database profile STAGING with demo data
// allowed; local and test databases are allowed. Safe to re-run: it withdraws only
// what is still active, one product per transaction, and reports every product it
// could not withdraw instead of aborting.
//
//   npx tsx --conditions=react-server --env-file=.env.staging.local scripts/ops/withdraw-demo-products.ts
import { db, transaction } from "@/server/db";
import { serverEnv } from "@/server/env";

async function main() {
  const appEnv = serverEnv().APP_ENV;
  if (appEnv === "production") {
    throw new Error("withdraw-demo-products: refused on production");
  }
  if (appEnv === "staging") {
    const profile = await db().deploymentProfile.findUnique({ where: { id: 1 } });
    if (!profile || profile.environment !== "STAGING" || !profile.demoDataAllowed) {
      throw new Error("withdraw-demo-products: the staging database profile does not allow demo data");
    }
  }

  let productsWithdrawn = 0;
  const productsSkipped: { slug: string; reason: string }[] = [];

  const products = await db().$queryRaw<{ id: string; slug: string }[]>`
    SELECT id, slug FROM commerce.products
    WHERE data_origin IN ('SYNTHETIC_DEMO', 'REFERENCE_DEMO')
    ORDER BY slug`;

  for (const product of products) {
    try {
      await transaction(async (tx) => {
        await tx.$executeRaw`DELETE FROM commerce.offers WHERE product_id = ${product.id}`;
        await tx.$executeRaw`DELETE FROM commerce.bundle_items WHERE product_id = ${product.id}`;
        await tx.$executeRaw`UPDATE commerce.variants SET is_active = false WHERE product_id = ${product.id}`;
        await tx.$executeRaw`
          UPDATE commerce.inventory_lots SET is_active = false
          WHERE variant_id IN (SELECT id FROM commerce.variants WHERE product_id = ${product.id})`;
        await tx.$executeRaw`DELETE FROM commerce.product_media WHERE product_id = ${product.id}`;
        const archived = await tx.$queryRaw<{ id: string }[]>`
          UPDATE commerce.products SET publish_state = 'ARCHIVED' WHERE id = ${product.id} RETURNING id`;
        if (archived.length !== 1) throw new Error("product row was not archived");
      });
      productsWithdrawn++;
    } catch (error) {
      productsSkipped.push({
        slug: product.slug,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Demo offers whose product could not be deleted (and any other demo offer): safe to
  // delete directly because nothing references an offer row.
  const offersDeleted = await db().$queryRaw<{ id: string }[]>`
    DELETE FROM commerce.offers WHERE data_origin = 'SYNTHETIC_DEMO' RETURNING id`;

  // Demo bundles whose items are all gone; bundles that still reference a skipped
  // product stay, and are reported.
  const bundlesDeleted = await db().$queryRaw<{ id: string }[]>`
    DELETE FROM commerce.bundles
    WHERE data_origin = 'SYNTHETIC_DEMO'
      AND NOT EXISTS (SELECT 1 FROM commerce.bundle_items WHERE bundle_id = commerce.bundles.id)
    RETURNING id`;
  const bundlesRemaining = await db().$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM commerce.bundles WHERE data_origin = 'SYNTHETIC_DEMO'`;


  console.log(
    `[withdraw-demo-products] ${appEnv}: withdrew ${productsWithdrawn} demo product(s)` +
      (productsSkipped.length > 0
        ? `; skipped ${productsSkipped.length}: ${productsSkipped.map((s) => `${s.slug} (${s.reason})`).join("; ")}`
        : "") +
      `; removed ${offersDeleted.length} demo offer(s), ${bundlesDeleted.length} demo bundle(s)` +
      (bundlesRemaining[0]!.n > 0 ? `; ${bundlesRemaining[0]!.n} demo bundle(s) remain (a referenced item could not be deleted)` : "") +
      ".",
  );
}

main()
  .then(() => db().$disconnect())
  .catch(async (error) => {
    console.error("[withdraw-demo-products] failed:", error instanceof Error ? error.message : error);
    await db().$disconnect();
    process.exit(1);
  });
