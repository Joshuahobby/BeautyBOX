import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { commandTransaction } from "@/modules/shared/locks";
import { assertSafeStaffReason } from "@/modules/shared/sensitive-text";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { db, type Tx } from "@/server/db";
import { afterDecision, changesReview, decisionsFor, type ReviewDecision } from "./decisions";
import { lockRated, recomputeRating } from "./ratings";
import { findReview, isUuid, lockReview, reviewColumns, TABLE, type RatingState, type ReviewKind, type ReviewRow, type TextState } from "./rows";

// Staff → Reviews (Phase 2 M4b, DR-204), for roles with reviews.moderate. Staff read the words before
// shoppers do, look at reviews by sellers before they count, and answer reports. A decision names the version
// it was made on, so words that changed meanwhile are never published unseen.

export const REVIEW_FILTERS = ["WAITING", "REPORTED", "ALL"] as const;
export type ReviewFilter = (typeof REVIEW_FILTERS)[number];

export type StaffReview = {
  reviewId: string; kind: ReviewKind; stars: number; body: string | null; displayName: string | null;
  ratingState: RatingState; textState: TextState; flag: string | null; removed: boolean; version: number; createdAt: string; updatedAt: string;
  about: { title: string; shopName: string }; orderReference: string;
  openReports: number; reportReasons: string[]; decisions: ReviewDecision[];
};
export type StaffReviewPage = { items: StaffReview[]; nextCursor: string | null };

function requireModerator(staff: StaffIdentity) {
  if (!can(staff.role, "reviews.moderate")) throw new DomainError("FORBIDDEN", "Your role cannot check reviews.");
}

type Listed = ReviewRow & { kind: ReviewKind; sortAt: Date; title: string; shopName: string; orderReference: string; openReports: number; reasons: string[] | null };

/**
 * Waiting: the one written first comes first. Reported: the one reported first. All: the newest. The cursor
 * is a place in that order, so reviews decided meanwhile do not shift the next page. Every list starts from the
 * few open reports, grouped once, not from a count for each review.
 */
export async function staffReviews(staff: StaffIdentity, query: { filter?: ReviewFilter; cursor?: string; limit?: number } = {}): Promise<StaffReviewPage> {
  requireModerator(staff);
  const filter = query.filter ?? "WAITING";
  const limit = Math.min(Math.max(query.limit ?? 25, 1), 50);
  const after = query.cursor === undefined ? null : readCursor(query.cursor);
  const [direction, beyond] = filter === "ALL" ? [Prisma.sql`DESC`, Prisma.sql`<`] : [Prisma.sql`ASC`, Prisma.sql`>`];
  const from = (kind: ReviewKind) => {
    const { reviews, reported } = TABLE[kind];
    const sortAt = filter === "REPORTED" ? Prisma.sql`open.first_at` : Prisma.sql`r.created_at`;
    const reports = filter === "REPORTED"
      ? Prisma.sql`FROM open JOIN ${reviews} r ON r.id = open.${reported}`
      : Prisma.sql`FROM ${reviews} r LEFT JOIN open ON open.${reported} = r.id`;
    const where = {
      WAITING: Prisma.sql`(r.text_state = 'PENDING' OR r.rating_state = 'HELD') AND r.removed_at IS NULL`,
      REPORTED: Prisma.sql`r.removed_at IS NULL`,
      ALL: Prisma.sql`true`,
    }[filter];
    const subject = kind === "PRODUCT"
      ? Prisma.sql`JOIN commerce.products p ON p.id = r.product_id JOIN commerce.sellers s ON s.id = p.seller_id
                   JOIN commerce.order_lines part ON part.id = r.order_line_id`
      : Prisma.sql`JOIN commerce.sellers s ON s.id = r.seller_id JOIN commerce.vendor_orders part ON part.id = r.vendor_order_id`;
    return Prisma.sql`(
      SELECT ${kind}::text AS kind, ${reviewColumns(kind)}, ${sortAt} AS "sortAt", ${kind === "PRODUCT" ? Prisma.sql`p.title` : Prisma.sql`s.name`} AS title,
             s.name AS "shopName", o.reference AS "orderReference", COALESCE(open.count, 0) AS "openReports", open.reasons
       ${reports} ${subject} JOIN commerce.orders o ON o.id = part.order_id
       WHERE ${where} ${after ? Prisma.sql`AND (${sortAt}, r.id) ${beyond} (${after.at}::timestamptz, ${after.id}::uuid)` : Prisma.empty}
       ORDER BY ${sortAt} ${direction}, r.id ${direction} LIMIT ${limit + 1})`;
  };
  const rows = await db().$queryRaw<Listed[]>`
    WITH open AS (SELECT product_review_id, shop_review_id, COUNT(*)::int AS count, MIN(created_at) AS first_at, array_agg(DISTINCT reason) AS reasons
                    FROM commerce.review_reports WHERE resolved_at IS NULL GROUP BY product_review_id, shop_review_id)
    SELECT * FROM (${from("PRODUCT")} UNION ALL ${from("SHOP")}) listed ORDER BY "sortAt" ${direction}, id ${direction} LIMIT ${limit + 1}`;
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return {
    items: shown.map((r) => ({
      reviewId: r.id, kind: r.kind, stars: r.stars, body: r.body, displayName: r.displayName, ratingState: r.ratingState, textState: r.textState,
      flag: r.flag, removed: r.removedAt !== null, version: r.version, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
      about: { title: r.title, shopName: r.shopName }, orderReference: r.orderReference,
      openReports: r.openReports, reportReasons: r.reasons ?? [], decisions: decisionsFor(r, r.openReports),
    })),
    nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.sortAt.toISOString(), last.id])).toString("base64url") : null,
  };
}

function readCursor(cursor: string): { at: Date; id: string } {
  try {
    const [at, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as [string, string];
    const time = new Date(at);
    if (isUuid(id) && !Number.isNaN(time.getTime())) return { at: time, id };
  } catch {
    // fall through
  }
  throw new DomainError("VALIDATION_ERROR", "Invalid page cursor.", { httpStatus: 400 });
}

export type DecidedReview = { reviewId: string; kind: ReviewKind; ratingState: RatingState; textState: TextState; version: number };
const decided = (kind: ReviewKind, r: ReviewRow): DecidedReview =>
  ({ reviewId: r.id, kind, ratingState: r.ratingState, textState: r.textState, version: r.version });

const openReports = (tx: Tx, kind: ReviewKind, reviewId: string) =>
  tx.reviewReport.count({ where: { ...(kind === "PRODUCT" ? { productReviewId: reviewId } : { shopReviewId: reviewId }), resolvedAt: null } });

/**
 * POST /staff/reviews/{reviewId}/decision. Closes the open reports on the review, whatever was decided. A decision
 * that says what is already so closes them and leaves the review itself alone, its version too.
 */
export async function decideReview(
  staff: StaffIdentity, reviewId: string, input: { decision: ReviewDecision; reason: string; expectedVersion: number }, key: string,
  requestId: string | null = null,
): Promise<DecidedReview> {
  requireModerator(staff);
  const reason = input.reason.trim();
  if (!reason) throw new DomainError("VALIDATION_ERROR", "Give a reason.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  assertSafeStaffReason(reason);
  return commandTransaction(async (tx) => {
    const found = await findReview(tx, reviewId);
    if (!found) throw notFound();
    const { kind, subjectId } = found;
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:review:${reviewId}`, key, requestHash: requestHash("decideReview", { reviewId, ...input }),
    });
    await lockRated(tx, kind, subjectId);
    const current = await lockReview(tx, kind, { id: reviewId });
    if (!current) throw notFound();
    if (claim.kind === "REPLAY") return decided(kind, current);
    if (current.version !== input.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "This review changed since you opened it. Reload to read it as it is now.");
    }
    if (!decisionsFor(current, await openReports(tx, kind, reviewId)).includes(input.decision)) {
      throw new DomainError("ACTION_NOT_ALLOWED", "This decision is not available for this review now.");
    }
    const { decision } = input;
    const { ratingState, textState } = afterDecision(current, decision);
    const at = now();
    let row = current;
    if (changesReview(current, decision)) {
      [row] = await tx.$queryRaw<[ReviewRow]>`
        UPDATE ${TABLE[kind].reviews} r SET rating_state = ${ratingState}, text_state = ${textState}, version = version + 1, updated_at = ${at}
         WHERE r.id = ${reviewId}::uuid RETURNING ${reviewColumns(kind)}`;
      await recomputeRating(tx, kind, subjectId);
    }
    await tx.$executeRaw`UPDATE commerce.review_reports SET resolved_at = ${at} WHERE ${TABLE[kind].reported} = ${reviewId}::uuid AND resolved_at IS NULL`;
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: TABLE[kind].entityType, entityId: reviewId, action: "REVIEW_DECIDED",
      before: { ratingState: current.ratingState, textState: current.textState }, after: { decision, ratingState, textState, version: row.version },
      reason, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: TABLE[kind].entityType, resourceId: reviewId, responseStatus: 200 });
    return decided(kind, row);
  }, "The product or shop of this review is being updated. Please try again in a moment.");
}
