import "server-only";
import type { Tx } from "@/server/db";

// Phase 2 M3a Task 3. Every order revision must have a Vendor Order slice for each seller whose
// lines it holds. The deferred order_lines_have_slice check refuses a new line without its slice
// at commit; this reconciliation reports any revision that still lacks one (for example a past
// revision the backfill could not slice). The target is always 0.

export type UnslicedRevision = { orderId: string; snapshotRevision: number };

/** Order revisions with at least one line whose seller has no slice for that revision. */
export async function findUnslicedRevisions(tx: Pick<Tx, "$queryRaw">, limit = 50): Promise<UnslicedRevision[]> {
  const rows = await tx.$queryRaw<{ order_id: string; snapshot_revision: number }[]>`
    SELECT o.id::text AS order_id, ol.snapshot_revision
      FROM commerce.order_lines ol
      JOIN commerce.orders o ON o.id = ol.order_id
      JOIN commerce.variants v ON v.id = ol.variant_id
      JOIN commerce.products p ON p.id = v.product_id
     WHERE NOT EXISTS (
             SELECT 1 FROM commerce.vendor_orders vo
              WHERE vo.order_id = ol.order_id AND vo.snapshot_revision = ol.snapshot_revision AND vo.seller_id = p.seller_id)
     GROUP BY o.id, o.created_at, ol.snapshot_revision
     ORDER BY o.created_at, o.id, ol.snapshot_revision
     LIMIT ${limit}`;
  return rows.map((row) => ({ orderId: row.order_id, snapshotRevision: row.snapshot_revision }));
}

export async function countUnslicedRevisions(tx: Pick<Tx, "$queryRaw">): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM (
      SELECT ol.order_id, ol.snapshot_revision
        FROM commerce.order_lines ol
        JOIN commerce.variants v ON v.id = ol.variant_id
        JOIN commerce.products p ON p.id = v.product_id
       WHERE NOT EXISTS (
               SELECT 1 FROM commerce.vendor_orders vo
                WHERE vo.order_id = ol.order_id AND vo.snapshot_revision = ol.snapshot_revision AND vo.seller_id = p.seller_id)
       GROUP BY ol.order_id, ol.snapshot_revision
    ) unsliced`;
  return Number(row!.n);
}
