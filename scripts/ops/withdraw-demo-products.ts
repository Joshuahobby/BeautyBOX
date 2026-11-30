// Withdraw demo products from the STAGING catalogue (founder-approved, 30 November 2026, G4).
//
//   npx tsx --conditions=react-server --env-file=.env.staging.local scripts/ops/withdraw-demo-products.ts
//     Dry-run (default): lists every demo product that would be withdrawn and what would
//     happen to its dependents. Nothing is changed.
//   npx tsx --conditions=react-server --env-file=.env.staging.local scripts/ops/withdraw-demo-products.ts --apply
//     Withdraws every candidate: the product is archived (publish_state = ARCHIVED), its
//     variants and stock lots are deactivated, its offers are ended early, its demo bundles
//     are ended and its product media are rejected. An audit event is recorded per product.
//
// Only data_origin REFERENCE_DEMO / SYNTHETIC_DEMO products are candidates — the design's
// demo products ("demo-…" slugs, "DEMO-MK-…" SKUs), the reference demo products
// ("DEMO-REF…" SKUs) and the synthetic demo items ("DEMO-SYN-…" SKUs). VERIFIED products
// (the real, counted catalogue imported through Stock → Import) can never be touched by
// this script, and products outside the demo set are not withdrawn here.
//
// Nothing is hard-deleted: inventory movements are append-only (DR-010), so lots are
// deactivated, not deleted, and order history stays intact. Withdrawn products no longer
// appear in the catalogue (publish_state = ARCHIVED) and their rows remain as history; a
// catalogue read-back shows zero active demo products. Everything the script does is
// reversible (un-archive, re-activate, re-open offers and bundles, re-review media).
//
// It uses only UPDATE, which the staging runtime role holds (the runtime role cannot
// DELETE catalogue rows — DR-009 — so no owner connection is needed). Refuses production.
// On staging requires the database profile STAGING with demo data allowed; local and test
// databases are allowed (synthetic data only). Safe to re-run: already-withdrawn products
// are reported as already withdrawn.
import { db, transaction } from "@/server/db";
import { serverEnv } from "@/server/env";
import { DataOrigin } from "@/generated/prisma/client";

const DEMO_ORIGINS: DataOrigin[] = ["REFERENCE_DEMO", "SYNTHETIC_DEMO"];
const WITHDRAWAL_REASON =
  "Founder-approved demo catalogue withdrawal (G4, 30 November 2026): product archived, variants and lots deactivated, offers ended, bundles ended and media rejected.";

function groupBy<T, K extends string | number>(
  rows: T[],
  keyOf: (row: T) => K,
): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const unknown = args.find((a) => !a.startsWith("--env-file=") && a !== "--apply");
  if (unknown) {
    throw new Error(`withdraw-demo-products: unknown argument ${unknown}; usage: --apply`);
  }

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

  const products = await db().product.findMany({
    where: { dataOrigin: { in: DEMO_ORIGINS } },
    orderBy: { slug: "asc" },
    select: { id: true, slug: true, title: true, dataOrigin: true, publishState: true },
  });

  const productIds = products.map((p) => p.id);
  const variants = await db().variant.findMany({
    where: { productId: { in: productIds } },
    select: { id: true, productId: true, isActive: true },
  });
  const variantIds = variants.map((v) => v.id);
  const lots = await db().inventoryLot.findMany({
    where: { variantId: { in: variantIds } },
    select: { id: true, variantId: true, isActive: true },
  });

  const variantsByProduct = groupBy(variants, (v) => v.productId);
  const lotsByVariant = groupBy(lots, (l) => l.variantId);

  const activeOffersByProduct = apply
    ? new Map<string, { productId: string }[]>()
    : groupBy(
        await db().offer.findMany({
          where: { productId: { in: productIds }, endedAt: null },
          select: { productId: true },
        }),
        (o) => o.productId,
      );
  const activeMediaByProduct = apply
    ? new Map<string, { productId: string }[]>()
    : groupBy(
        await db().productMedia.findMany({
          where: { productId: { in: productIds }, reviewState: { not: "REJECTED" } },
          select: { productId: true },
        }),
        (m) => m.productId,
      );

  let withdrawn = 0;
  const alreadyWithdrawn: string[] = [];
  const failed: { slug: string; reason: string }[] = [];
  let variantsDeactivated = 0;
  let lotsDeactivated = 0;
  let offersEnded = 0;
  let bundlesEnded = 0;
  let mediaRejected = 0;

  for (const product of products) {
    if (product.publishState === "ARCHIVED") {
      alreadyWithdrawn.push(product.slug);
      continue;
    }

    const productVariants = variantsByProduct.get(product.id) ?? [];
    const productVariantIds = productVariants.map((v) => v.id);
    const productLots = productVariants.flatMap((v) => lotsByVariant.get(v.id) ?? []);

    if (apply) {
      try {
        const result = await transaction(async (tx) => {
          const archived = await tx.product.update({
            where: { id: product.id },
            data: { publishState: "ARCHIVED" },
            select: { id: true },
          });
          if (archived.id !== product.id) throw new Error("product row was not archived");
          const deactivatedVariants =
            productVariantIds.length > 0
              ? await tx.variant.updateMany({
                  where: { id: { in: productVariantIds } },
                  data: { isActive: false },
                })
              : { count: 0 };
          const deactivatedLots =
            productLots.length > 0
              ? await tx.inventoryLot.updateMany({
                  where: { id: { in: productLots.map((l) => l.id) } },
                  data: { isActive: false },
                })
              : { count: 0 };
          const endedOffers = await tx.offer.updateMany({
            where: { productId: product.id, endedAt: null },
            data: { endedAt: new Date() },
          });
          const rejectedMedia = await tx.productMedia.updateMany({
            where: { productId: product.id, reviewState: { not: "REJECTED" } },
            data: { reviewState: "REJECTED" },
          });
          await tx.auditEvent.create({
            data: {
              actorType: "SYSTEM",
              actorId: null,
              entityType: "product",
              entityId: product.id,
              action: "demo_product_withdrawn",
              beforeSummary: {
                slug: product.slug,
                title: product.title,
                dataOrigin: product.dataOrigin,
                publishState: product.publishState,
                variants: productVariants.length,
                lots: productLots.length,
                variantsDeactivated: deactivatedVariants.count,
                lotsDeactivated: deactivatedLots.count,
                offersEnded: endedOffers.count,
                mediaRejected: rejectedMedia.count,
              },
              reason: WITHDRAWAL_REASON,
            },
          });
          return {
            variants: deactivatedVariants.count,
            lots: deactivatedLots.count,
            offers: endedOffers.count,
            media: rejectedMedia.count,
          };
        });
        withdrawn++;
        variantsDeactivated += result.variants;
        lotsDeactivated += result.lots;
        offersEnded += result.offers;
        mediaRejected += result.media;
        console.log(
          `[withdraw-demo-products] withdrawn ${product.slug}: ${productVariants.length} variant(s) deactivated, ${productLots.length} lot(s) deactivated, ${result.offers} offer(s) ended, ${result.media} media rejected`,
        );
      } catch (error) {
        failed.push({
          slug: product.slug,
          reason: error instanceof Error ? error.message : String(error),
        });
        console.error(
          `[withdraw-demo-products] ${product.slug}: NOT withdrawn: ${error instanceof Error ? error.message : error}`,
        );
      }
    } else {
      const variantsDeactivated = productVariants.filter((v) => v.isActive).length;
      const lotsDeactivated = productLots.filter((l) => l.isActive).length;
      const activeOffers = (activeOffersByProduct.get(product.id) ?? []).length;
      const activeMedia = (activeMediaByProduct.get(product.id) ?? []).length;
      console.log(
        `[withdraw-demo-products] would withdraw ${product.slug} (${product.dataOrigin}, ${product.publishState}): ${productVariants.length} variant(s) (${variantsDeactivated} active), ${productLots.length} lot(s) (${lotsDeactivated} active), ${activeOffers} offer(s) to end, ${activeMedia} media to reject`,
      );
    }
  }

  // Demo bundles: end those whose items all point to demo products. Mixed real/demo
  // bundles cannot exist (refused by Staff → Bundles), so every live demo-origin bundle
  // is demo-only; end the ones still live.
  const demoBundles = await db().bundle.findMany({
    where: { dataOrigin: { in: DEMO_ORIGINS }, endedAt: null },
    select: { id: true },
  });
  const bundleItems = await db().bundleItem.findMany({
    where: { bundleId: { in: demoBundles.map((b) => b.id) } },
    select: { bundleId: true, productId: true },
  });
  const itemsByBundle = groupBy(bundleItems, (i) => i.bundleId);
  const demoProductIds = new Set(productIds);
  const removableBundles = demoBundles.filter((b) =>
    (itemsByBundle.get(b.id) ?? []).every((i) => demoProductIds.has(i.productId)),
  );
  if (apply && removableBundles.length > 0) {
    const ended = await db().bundle.updateMany({
      where: { id: { in: removableBundles.map((b) => b.id) } },
      data: { endedAt: new Date() },
    });
    bundlesEnded += ended.count;
  }
  const nonRemovableBundles = demoBundles.filter(
    (b) => !(itemsByBundle.get(b.id) ?? []).every((i) => demoProductIds.has(i.productId)),
  );
  const removableBundleCount = demoBundles.length - nonRemovableBundles.length;
  if (apply && removableBundleCount > 0) {
    const ended = await db().bundle.updateMany({
      where: { id: { in: removableBundles.map((b) => b.id) } },
      data: { endedAt: new Date() },
    });
    bundlesEnded += ended.count;
  }

  // Final safety net: end any remaining live demo-origin offer (for example one created
  // by staff on a demo product). VERIFIED offers on real products are never matched.
  if (apply) {
    const endedOffers = await db().offer.updateMany({
      where: { dataOrigin: { in: DEMO_ORIGINS }, endedAt: null },
      data: { endedAt: new Date() },
    });
    offersEnded += endedOffers.count;
  }

  const activeProducts = products.filter((p) => p.publishState !== "ARCHIVED");

  console.log(
    `[withdraw-demo-products] ${appEnv}: ${apply ? "withdrew" : "would withdraw"} ${apply ? withdrawn : activeProducts.length}/${activeProducts.length} active demo product(s) (${products.length} demo-origin total, ${alreadyWithdrawn.length} already archived)` +
      (alreadyWithdrawn.length > 0 ? ` — already archived: ${alreadyWithdrawn.join(", ")}` : "") +
      `; ${variantsDeactivated} variant(s) deactivated, ${lotsDeactivated} lot(s) deactivated, ${offersEnded} offer(s) ended, ${apply ? bundlesEnded : removableBundleCount} demo bundle(s) ${apply ? "ended" : "to be ended"}` +
      `, ${mediaRejected} media rejected` +
      (nonRemovableBundles.length > 0 ? `; ${nonRemovableBundles.length} demo bundle(s) remain (they reference non-demo products)` : "") +
      (failed.length > 0 ? `; ${failed.length} product(s) not withdrawn: ${failed.map((f) => `${f.slug} (${f.reason})`).join("; ")}` : "") +
      ".",
  );

  if (failed.length > 0) process.exit(1);
}

main()
  .then(() => db().$disconnect())
  .catch(async (error) => {
    console.error("[withdraw-demo-products] failed:", error instanceof Error ? error.message : error);
    await db().$disconnect();
    process.exit(1);
  });
