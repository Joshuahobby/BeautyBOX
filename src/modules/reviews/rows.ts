import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { currentSettings } from "@/modules/settings/settings";
import { notFound } from "@/modules/shared/errors";
import type { Db, Tx } from "@/server/db";

// The two review tables (Phase 2 M4b, DR-204) are the same but for what a review is about: a product
// through an order line, or a shop through its part of an order. A review id may be of either kind, so
// whoever starts from one looks in both.

export type ReviewKind = "PRODUCT" | "SHOP";
export type RatingState = "COUNTED" | "HELD" | "HIDDEN";
export type TextState = "NONE" | "PENDING" | "PUBLISHED" | "HIDDEN";

export const TABLE = {
  PRODUCT: {
    reviews: Prisma.raw("commerce.product_reviews"), part: Prisma.raw("order_line_id"), subject: Prisma.raw("product_id"),
    reported: Prisma.raw("product_review_id"), entityType: "product_review",
  },
  SHOP: {
    reviews: Prisma.raw("commerce.vendor_shop_reviews"), part: Prisma.raw("vendor_order_id"), subject: Prisma.raw("seller_id"),
    reported: Prisma.raw("shop_review_id"), entityType: "shop_review",
  },
} as const;

export type ReviewRow = {
  id: string; partId: string; subjectId: string; customerId: string; stars: number; displayName: string | null; body: string | null;
  ratingState: RatingState; textState: TextState; flag: string | null; removedAt: Date | null; version: number; createdAt: Date; updatedAt: Date;
};

export const reviewColumns = (kind: ReviewKind) => Prisma.sql`
  r.id, r.${TABLE[kind].part} AS "partId", r.${TABLE[kind].subject} AS "subjectId", r.customer_id AS "customerId", r.stars,
  r.display_name AS "displayName", r.body, r.rating_state AS "ratingState", r.text_state AS "textState", r.flag,
  r.removed_at AS "removedAt", r.version, r.created_at AS "createdAt", r.updated_at AS "updatedAt"`;

/** Counted and public. Everything a shopper sees and every rating uses this one condition. */
export const COUNTS = Prisma.sql`r.rating_state = 'COUNTED' AND r.removed_at IS NULL`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value);

/** Which kind of review an id names, and about what. Null when it is neither. */
export async function findReview(client: Db | Tx, reviewId: string): Promise<{ kind: ReviewKind; subjectId: string; customerId: string } | null> {
  if (!isUuid(reviewId)) return null;
  const [row] = await client.$queryRaw<{ kind: ReviewKind; subjectId: string; customerId: string }[]>`
    SELECT 'PRODUCT' AS kind, product_id AS "subjectId", customer_id AS "customerId" FROM commerce.product_reviews WHERE id = ${reviewId}::uuid
    UNION ALL
    SELECT 'SHOP', seller_id, customer_id FROM commerce.vendor_shop_reviews WHERE id = ${reviewId}::uuid`;
  return row ?? null;
}

/** Locks one review. Take it after its product or shop (lockRated). */
export async function lockReview(tx: Tx, kind: ReviewKind, by: { id: string } | { partId: string }): Promise<ReviewRow | null> {
  const where = "id" in by ? Prisma.sql`r.id = ${by.id}::uuid` : Prisma.sql`r.${TABLE[kind].part} = ${by.partId}::uuid`;
  const [row] = await tx.$queryRaw<ReviewRow[]>`SELECT ${reviewColumns(kind)} FROM ${TABLE[kind].reviews} r WHERE ${where} FOR UPDATE`;
  return row ?? null;
}

/** 404 while the reviewsEnabled setting is off. Every route calls it before it reads anything else. */
export async function assertReviewsOn(): Promise<void> {
  if (!(await currentSettings()).reviewsEnabled) throw notFound();
}
