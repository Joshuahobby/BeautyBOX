import "server-only";
import { enqueuePublicSyncBatch, syncPublicCopiesNow } from "@/modules/media/publication";
import type { Tx } from "@/server/db";
import { logEvent } from "@/server/log";

// Shoppers see a shop's photos only while the shop is sellable. Whoever changes that (staff deciding on a
// shop, or the shop pausing or closing itself) queues the same public-copy check, so both do it one way.

const SYNC_NOW_LIMIT = 50;

/**
 * Queues one paginated public-copy check for every photo of a shop whose visibility just changed, and
 * returns the first approved ones for the sync right after the commit.
 */
export async function queuePhotoSync(tx: Tx, sellerId: string, reason: string): Promise<string[]> {
  await enqueuePublicSyncBatch(tx, { kind: "SELLER", sellerId }, reason);
  const photos = await tx.productMedia.findMany({
    where: { reviewState: "APPROVED", product: { sellerId, publishState: { not: "ARCHIVED" } } },
    select: { storageKey: true },
    orderBy: { id: "asc" },
    take: SYNC_NOW_LIMIT,
  });
  return photos.map((photo) => photo.storageKey);
}

/** Runs the first sync after the commit. A failure is logged, and the queued batch still catches up. */
export async function syncAfterCommit(storageKeys: string[]) {
  try {
    await syncPublicCopiesNow(storageKeys);
  } catch {
    logEvent("warn", "vendor_public_sync_failed", {});
  }
}
