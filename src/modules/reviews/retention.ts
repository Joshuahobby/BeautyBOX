import "server-only";
import { db } from "@/server/db";
import { addSeconds, now } from "@/modules/shared/clock";

const BATCH = 500;
const KEPT_SECONDS = 90 * 86_400;

/**
 * A report of a review goes 90 days after staff dealt with it (DR-206). Nobody can deal with a report of a review
 * that its writer removed, so that one goes 90 days after the removal. The privacy policy promises both: change
 * them together. At most 500 of each a run.
 */
export async function purgeReviewReports(): Promise<number> {
  const before = addSeconds(now(), -KEPT_SECONDS);
  const handled = await db().$executeRaw`
    DELETE FROM commerce.review_reports WHERE id = ANY (ARRAY(
      SELECT id FROM commerce.review_reports WHERE resolved_at < ${before} ORDER BY resolved_at LIMIT ${BATCH}))`;
  const pointless = await db().$executeRaw`
    DELETE FROM commerce.review_reports WHERE resolved_at IS NULL AND id = ANY (ARRAY(
      SELECT p.id FROM commerce.review_reports p
        LEFT JOIN commerce.product_reviews product ON product.id = p.product_review_id
        LEFT JOIN commerce.vendor_shop_reviews shop ON shop.id = p.shop_review_id
       WHERE p.resolved_at IS NULL AND COALESCE(product.removed_at, shop.removed_at) < ${before}
       ORDER BY p.created_at LIMIT ${BATCH}))`;
  return handled + pointless;
}
