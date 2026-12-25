import "server-only";
import type { Tx } from "@/server/db";
import { COUNTS, TABLE, type ReviewKind } from "./rows";

// The rating of a product or a shop (Phase 2 M4b, DR-204): each customer counts once, with their newest
// review that counts. It is always worked out again from the reviews, never added to, and always under the
// lock of the product or shop, so changes at the same moment take turns and end exact.
//
// The SQL touches the two rating columns and nothing else. A rating is no edit: the product's version and
// updated_at, which guard staff and seller edits, and the shop's updated_at stay as they are.

/**
 * Locks what a review is about. Call it before the review's own row is written or locked. NO KEY is enough:
 * it waits for every other writer of the row, but not for an order line or a review that only refers to it.
 */
export async function lockRated(tx: Tx, kind: ReviewKind, subjectId: string): Promise<void> {
  if (kind === "PRODUCT") await tx.$queryRaw`SELECT id FROM commerce.products WHERE id = ${subjectId}::uuid FOR NO KEY UPDATE`;
  else await tx.$queryRaw`SELECT id FROM commerce.sellers WHERE id = ${subjectId}::uuid FOR NO KEY UPDATE`;
}

async function freshRating(tx: Tx, kind: ReviewKind, subjectId: string): Promise<{ sum: number; count: number }> {
  const [rating] = await tx.$queryRaw<{ sum: number; count: number }[]>`
    SELECT COALESCE(SUM(stars), 0)::int AS sum, COUNT(*)::int AS count FROM (
      SELECT DISTINCT ON (r.customer_id) r.stars FROM ${TABLE[kind].reviews} r
       WHERE r.${TABLE[kind].subject} = ${subjectId}::uuid AND ${COUNTS}
       ORDER BY r.customer_id, r.created_at DESC, r.id DESC) newest`;
  return rating!;
}

export async function recomputeProductRating(tx: Tx, productId: string): Promise<void> {
  await lockRated(tx, "PRODUCT", productId);
  const { sum, count } = await freshRating(tx, "PRODUCT", productId);
  await tx.$executeRaw`
    UPDATE commerce.products SET product_rating_sum = ${sum}, product_rating_count = ${count}
     WHERE id = ${productId}::uuid AND (product_rating_sum, product_rating_count) IS DISTINCT FROM (${sum}, ${count})`;
}

export async function recomputeShopRating(tx: Tx, sellerId: string): Promise<void> {
  await lockRated(tx, "SHOP", sellerId);
  const { sum, count } = await freshRating(tx, "SHOP", sellerId);
  await tx.$executeRaw`
    UPDATE commerce.sellers SET shop_rating_sum = ${sum}, shop_rating_count = ${count}
     WHERE id = ${sellerId}::uuid AND (shop_rating_sum, shop_rating_count) IS DISTINCT FROM (${sum}, ${count})`;
}

export const recomputeRating = (tx: Tx, kind: ReviewKind, subjectId: string): Promise<void> =>
  kind === "PRODUCT" ? recomputeProductRating(tx, subjectId) : recomputeShopRating(tx, subjectId);
