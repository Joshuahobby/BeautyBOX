import "server-only";
import { ratingAverage } from "@/lib/rating";
import { audit } from "@/modules/audit/audit";
import { stockScope, visibleProductId } from "@/modules/catalog/catalog";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { isSellerSellable, visibleProductCondition } from "@/modules/inventory/eligibility";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { hashToken } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { Prisma } from "@/generated/prisma/client";
import { COUNTS, findReview, isUuid, TABLE, type ReviewKind } from "./rows";

// What everybody sees of a review (Phase 2 M4b, DR-204): the stars, the month, "Verified purchase" and,
// once staff have read them, the words and the chosen name. Nothing leads back to the order or the shopper,
// so no exact time either: the cursor is the id of the last review on the page.

export type PublicReview = {
  /** For reporting it. */
  reviewId: string; stars: number;
  /** Both null until staff have checked the words. */
  displayName: string | null; body: string | null;
  /** YYYY-MM, in Kigali. */
  month: string; label: "Verified purchase";
};
export type PublicReviews = { ratingCount: number; ratingAverage: number | null; items: PublicReview[]; nextCursor: string | null };

const PAGE = 10;

async function publicPage(kind: ReviewKind, subjectId: string, rating: { sum: number; count: number }, cursor: string | null): Promise<PublicReviews> {
  const { reviews, subject } = TABLE[kind];
  let after = Prisma.empty;
  if (cursor !== null) {
    // The last review may have been removed or hidden since: its place in the list is still known.
    const [last] = isUuid(cursor)
      ? await db().$queryRaw<{ id: string }[]>`SELECT id FROM ${reviews} WHERE id = ${cursor}::uuid AND ${subject} = ${subjectId}::uuid`
      : [];
    if (!last) throw new DomainError("VALIDATION_ERROR", "Invalid page cursor.", { httpStatus: 400 });
    after = Prisma.sql`AND (r.created_at, r.id) < (SELECT created_at, id FROM ${reviews} WHERE id = ${last.id}::uuid)`;
  }
  const rows = await db().$queryRaw<Omit<PublicReview, "label">[]>`
    SELECT r.id AS "reviewId", r.stars, to_char(r.created_at AT TIME ZONE 'Africa/Kigali', 'YYYY-MM') AS month,
           CASE WHEN r.text_state = 'PUBLISHED' THEN r.display_name END AS "displayName", CASE WHEN r.text_state = 'PUBLISHED' THEN r.body END AS body
      FROM ${reviews} r WHERE r.${subject} = ${subjectId}::uuid AND ${COUNTS} ${after}
     ORDER BY r.created_at DESC, r.id DESC LIMIT ${PAGE + 1}`;
  const items = rows.slice(0, PAGE).map((row): PublicReview => ({ ...row, label: "Verified purchase" }));
  return {
    ratingCount: rating.count, ratingAverage: ratingAverage(rating.sum, rating.count), items,
    nextCursor: rows.length > PAGE ? items.at(-1)!.reviewId : null,
  };
}

/** GET /catalog/products/{slug}/reviews. 404 for a product that shoppers cannot see, or no longer. */
export async function listProductReviews(slug: string, cursor: string | null = null): Promise<PublicReviews> {
  const id = await visibleProductId(slug, await stockScope());
  if (!id) throw notFound();
  const product = await db().product.findUniqueOrThrow({ where: { id }, select: { productRatingSum: true, productRatingCount: true } });
  return publicPage("PRODUCT", id, { sum: product.productRatingSum, count: product.productRatingCount }, cursor);
}

const SELLABLE = { type: true, status: true, isActive: true, isPaused: true, visibleToShoppers: true } as const;

/** GET /shops/{slug}/reviews. 404 for a shop that shoppers cannot buy from now, also a paused one. */
export async function listShopReviews(slug: string, cursor: string | null = null): Promise<PublicReviews> {
  const seller = await db().seller.findUnique({ where: { slug }, select: { id: true, shopRatingSum: true, shopRatingCount: true, ...SELLABLE } });
  if (!seller || !isSellerSellable(seller, await stockScope())) throw notFound();
  return publicPage("SHOP", seller.id, { sum: seller.shopRatingSum, count: seller.shopRatingCount }, cursor);
}

// ---- Reports ------------------------------------------------------------------------------------

/** On the form, in this order: Not about this product, Offensive, Private information, Looks fake, Something else. */
export const REPORT_REASONS = ["NOT_ABOUT_PRODUCT", "OFFENSIVE", "PRIVATE_INFORMATION", "LOOKS_FAKE", "OTHER"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** A visitor is their network address, kept only as a keyed hash with a label of its own. */
export const reporterHash = (address: string) => hashToken(`bb-review-reporter|v1|${address}`);

async function isPublicReview(kind: ReviewKind, reviewId: string, subjectId: string): Promise<boolean> {
  const scope = await stockScope();
  if (kind === "SHOP") {
    const seller = await db().seller.findUnique({ where: { id: subjectId }, select: SELLABLE });
    if (!seller || !isSellerSellable(seller, scope)) return false;
  } else {
    const [product] = await db().$queryRaw<unknown[]>`SELECT 1 FROM commerce.products p WHERE p.id = ${subjectId}::uuid AND ${visibleProductCondition("p", scope)}`;
    if (!product) return false;
  }
  const [review] = await db().$queryRaw<unknown[]>`SELECT 1 FROM ${TABLE[kind].reviews} r WHERE r.id = ${reviewId}::uuid AND ${COUNTS}`;
  return review !== undefined;
}

/**
 * POST /reviews/{reviewId}/reports. It puts the review in front of staff and changes nothing else. A visitor's
 * second report of the same review gets the same answer and is not kept, also after staff closed the first.
 */
export async function reportReview(
  reviewId: string, reason: ReportReason, reporter: string, key: string, requestId: string | null = null,
): Promise<{ reviewId: string; kind: ReviewKind; received: true }> {
  const found = await findReview(db(), reviewId);
  if (!found || !(await isPublicReview(found.kind, reviewId, found.subjectId))) throw notFound();
  const { kind } = found;
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, { scope: `review-report:${reporter}:${reviewId}`, key, requestHash: requestHash("reportReview", { reviewId, reason }) });
    if (claim.kind === "REPLAY") return;
    const added = await tx.$executeRaw`
      INSERT INTO commerce.review_reports (${TABLE[kind].reported}, reason, reporter_hash, created_at)
      VALUES (${reviewId}::uuid, ${reason}, ${reporter}, ${now()}) ON CONFLICT DO NOTHING`;
    if (added > 0) {
      await audit(tx, {
        actor: { type: "CUSTOMER", id: null }, entityType: TABLE[kind].entityType, entityId: reviewId, action: "REVIEW_REPORTED", after: { reason }, requestId,
      });
    }
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: TABLE[kind].entityType, resourceId: reviewId, responseStatus: 200 });
  });
  return { reviewId, kind, received: true };
}
