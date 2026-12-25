import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { lockActiveCustomer, type CustomerContext } from "@/modules/customers/identity";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { hashToken } from "@/server/crypto";
import { db, transaction, type Db, type Tx } from "@/server/db";
import { lockRated, recomputeRating } from "./ratings";
import { findReview, isUuid, lockReview, reviewColumns, TABLE, type RatingState, type ReviewKind, type ReviewRow, type TextState } from "./rows";
import { shopsOf } from "./sellers";
import { reviewWords } from "./text";

// Verified reviews, the shopper's side (Phase 2 M4b, DR-204): one review for each delivered order line and
// one for each shop's part of an order, by the account the order is saved to, within 90 days of the delivery
// of that part. Stars count at once; the words wait for staff (moderation.ts).
//
// Lock order (shared/locks.ts): the shop part (for a shop review), the customer, the claim, then the one
// product or shop, then the review. A save never locks both a product and a shop, because other commands take
// the shop before the product.

export type ReviewView = {
  reviewId: string; kind: ReviewKind; stars: number; body: string | null; displayName: string | null;
  /** HELD: staff look at it before it counts. HIDDEN: staff took it away. */
  ratingState: RatingState;
  /** PENDING: staff read the words before others do. */
  textState: TextState;
  version: number; createdAt: string; updatedAt: string;
};
export type ReviewRefusal = "NOT_DELIVERED" | "TOO_LATE" | "RETURNED" | "OWN_SHOP" | "ALREADY_REVIEWED";
type Reviewable = {
  title: string; canReview: boolean; refusal: ReviewRefusal | null; review: ReviewView | null;
  /** What a save has to send: null for a first review, and also after a removal the version of the row that stays. */
  expectedVersion: number | null;
};
export type ReviewableOrder = {
  orderId: string;
  products: (Reviewable & { orderLineId: string; shopName: string })[];
  shops: (Reviewable & { vendorOrderId: string })[];
};
export type ReviewTarget = { kind: "PRODUCT"; orderLineId: string } | { kind: "SHOP"; vendorOrderId: string };
export type ReviewInput = { stars: 1 | 2 | 3 | 4 | 5; body?: string; displayName?: string; expectedVersion: number | null };

const REFUSED: Record<ReviewRefusal, string> = {
  NOT_DELIVERED: "You can review this once it is delivered.",
  TOO_LATE: "Reviews are open for 90 days after delivery.",
  RETURNED: "You returned this because you changed your mind, so it cannot be reviewed.",
  OWN_SHOP: "You cannot review your own shop.",
  ALREADY_REVIEWED: "This already has a review.",
};
const refuse = (why: ReviewRefusal) => new DomainError("ACTION_NOT_ALLOWED", REFUSED[why]);
const changed = () => new DomainError("VERSION_CONFLICT", "This review changed since you opened it. Reload to see it as it is now.");

const view = (kind: ReviewKind, r: ReviewRow): ReviewView => ({
  reviewId: r.id, kind, stars: r.stars, body: r.body, displayName: r.displayName, ratingState: r.ratingState, textState: r.textState,
  version: r.version, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

/** Something on the order that can be reviewed. `subjectId` is the product or the shop. */
type Part = { kind: ReviewKind; partId: string; subjectId: string; sellerId: string; title: string; shopName: string; refusal: ReviewRefusal | null };

/**
 * The lines and shop parts of the order as it stands. The 90 days are counted by the database's clock from
 * the delivery of the shop's part: its own time or, for BeautyBOX's own part, that of the trip it was on.
 */
async function partsOf(client: Db | Tx, orderId: string): Promise<Part[]> {
  const shops = await client.$queryRaw<{ id: string; sellerId: string; shopName: string; delivered: boolean; inTime: boolean }[]>`
    SELECT vo.id, vo.seller_id AS "sellerId", s.name AS "shopName",
           vo.state = 'DELIVERED' AND vo.cancelled_at IS NULL AND at.delivered IS NOT NULL AS delivered,
           COALESCE(at.delivered >= now() - interval '90 days', false) AS "inTime"
      FROM commerce.orders o
      JOIN commerce.vendor_orders vo ON vo.order_id = o.id AND vo.snapshot_revision = o.snapshot_revision AND vo.superseded_at IS NULL
      JOIN commerce.sellers s ON s.id = vo.seller_id
     CROSS JOIN LATERAL (SELECT COALESCE(
             vo.delivered_confirmed_at,
             (SELECT MAX(COALESCE(f.delivered_confirmed_at, f.delivered_at)) FROM commerce.fulfillment_stops st
                JOIN commerce.fulfillments f ON f.id = st.fulfillment_id WHERE st.vendor_order_id = vo.id AND f.state = 'DELIVERED'),
             (SELECT COALESCE(f.delivered_confirmed_at, f.delivered_at) FROM commerce.fulfillments f
               WHERE f.order_id = o.id AND f.state = 'DELIVERED' ORDER BY f.sequence LIMIT 1)) AS delivered) at
     WHERE o.id = ${orderId}::uuid ORDER BY vo.slice_index`;
  const lines = await client.$queryRaw<{ id: string; title: string; productId: string; sellerId: string; returned: boolean }[]>`
    SELECT l.id, l.title, p.id AS "productId", p.seller_id AS "sellerId",
           COALESCE((SELECT SUM(rl.quantity) FROM commerce.return_lines rl JOIN commerce.return_records rr ON rr.id = rl.return_record_id
                      WHERE rl.order_line_id = l.id AND rr.reason = 'CHANGE_OF_MIND'), 0) >= l.quantity AS returned
      FROM commerce.orders o
      JOIN commerce.order_lines l ON l.order_id = o.id AND l.snapshot_revision = o.snapshot_revision
      JOIN commerce.variants v ON v.id = l.variant_id
      JOIN commerce.products p ON p.id = v.product_id
     WHERE o.id = ${orderId}::uuid ORDER BY l.id`;
  return shops.flatMap((shop) => {
    const own = lines.filter((line) => line.sellerId === shop.sellerId);
    const refusal = (returned: boolean): ReviewRefusal | null =>
      !shop.delivered ? "NOT_DELIVERED" : !shop.inTime ? "TOO_LATE" : returned ? "RETURNED" : null;
    const of = { sellerId: shop.sellerId, shopName: shop.shopName };
    return [
      ...own.map((line): Part => ({ ...of, kind: "PRODUCT", partId: line.id, subjectId: line.productId, title: line.title, refusal: refusal(line.returned) })),
      // A shop whose every item went back unwanted sold this shopper nothing.
      { ...of, kind: "SHOP", partId: shop.id, subjectId: shop.sellerId, title: shop.shopName, refusal: refusal(own.length > 0 && own.every((line) => line.returned)) },
    ];
  });
}

const reviewsOf = (client: Db | Tx, kind: ReviewKind, partIds: string[]) =>
  client.$queryRaw<ReviewRow[]>`SELECT ${reviewColumns(kind)} FROM ${TABLE[kind].reviews} r WHERE r.${TABLE[kind].part} = ANY(${partIds}::uuid[])`;

/** GET /orders/{orderId}/reviews. 404 unless the order is saved to this account. */
export async function getOrderReviews(customer: CustomerContext, orderId: string): Promise<ReviewableOrder> {
  const { customerId } = customer;
  if (!isUuid(orderId) || !(await db().orderClaim.findFirst({ where: { orderId, customerId, revokedAt: null }, select: { id: true } }))) throw notFound();
  const { supabaseUserId } = await db().customerProfile.findUniqueOrThrow({ where: { id: customerId }, select: { supabaseUserId: true } });
  const parts = await partsOf(db(), orderId);
  const own = await shopsOf(db(), { email: customer.email, supabaseUserId }, orderId);
  const ids = (kind: ReviewKind) => parts.filter((part) => part.kind === kind).map((part) => part.partId);
  const written = new Map([...(await reviewsOf(db(), "PRODUCT", ids("PRODUCT"))), ...(await reviewsOf(db(), "SHOP", ids("SHOP")))].map((r) => [r.partId, r]));
  const reviewable = (part: Part): Reviewable => {
    const row = written.get(part.partId);
    const mine = row?.customerId === customerId ? row : null;
    const refusal = row && !mine ? "ALREADY_REVIEWED" : own.has(part.sellerId) ? "OWN_SHOP" : part.refusal;
    return {
      title: part.title, canReview: refusal === null, refusal,
      review: mine && !mine.removedAt ? view(part.kind, mine) : null, expectedVersion: mine?.version ?? null,
    };
  };
  return {
    orderId,
    products: parts.filter((p) => p.kind === "PRODUCT").map((p) => ({ orderLineId: p.partId, shopName: p.shopName, ...reviewable(p) })),
    shops: parts.filter((p) => p.kind === "SHOP").map((p) => ({ vendorOrderId: p.partId, ...reviewable(p) })),
  };
}

const record = (
  tx: Tx, customerId: string, kind: ReviewKind, reviewId: string, action: "REVIEW_SAVED" | "REVIEW_REMOVED", after: Record<string, unknown>, requestId: string | null,
) => audit(tx, { actor: { type: "CUSTOMER", id: customerId }, entityType: TABLE[kind].entityType, entityId: reviewId, action, after, requestId });

/**
 * PUT /orders/{orderId}/reviews/...: writes a review, changes it, or writes it again after a removal. Every
 * save is checked like the first, and its words go (back) to staff. What staff hid or held stays so.
 */
export async function saveReview(
  customer: CustomerContext, orderId: string, target: ReviewTarget, input: ReviewInput, key: string, requestId: string | null = null,
): Promise<ReviewView> {
  const { customerId } = customer;
  const { kind } = target;
  const partId = target.kind === "PRODUCT" ? target.orderLineId : target.vendorOrderId;
  if (!isUuid(orderId) || !isUuid(partId)) throw notFound();
  if (!Number.isInteger(input.stars) || input.stars < 1 || input.stars > 5) {
    throw new DomainError("VALIDATION_ERROR", "Check the highlighted details.", { fieldErrors: [{ field: "stars", message: "Choose 1 to 5 stars." }] });
  }
  const { body, displayName } = reviewWords(input);
  return transaction(async (tx) => {
    // Keyed: this record outlives the account, and a plain hash of a short text can be guessed.
    const claim = await claimIdempotencyKey(tx, {
      scope: `customer:${customerId}:review:${partId}`, key, requestHash: hashToken(requestHash("saveReview", { orderId, target, input })),
    });
    if (kind === "SHOP") {
      // A new review refers to its shop part, which locks that row when it is written. Order commands lock the part
      // before the shop, so that lock is taken here, first, and only on an order saved to this account. An order
      // line needs none: the app may only read those, so no command ever locks one.
      await tx.$queryRaw`
        SELECT vo.id FROM commerce.vendor_orders vo WHERE vo.id = ${partId}::uuid AND vo.order_id = ${orderId}::uuid
           AND EXISTS (SELECT 1 FROM commerce.order_claims c WHERE c.order_id = vo.order_id AND c.customer_id = ${customerId}::uuid AND c.revoked_at IS NULL)
           FOR KEY SHARE OF vo`;
    }
    const { email } = await lockActiveCustomer(tx, customerId);
    // Shared, so a support reissue, which ends the claim, comes wholly before this save or after it.
    const [saved] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM commerce.order_claims WHERE order_id = ${orderId}::uuid AND customer_id = ${customerId}::uuid AND revoked_at IS NULL FOR SHARE`;
    if (!saved) throw notFound();
    if (claim.kind === "REPLAY") {
      const row = (await reviewsOf(tx, kind, [partId]))[0];
      if (!row || row.customerId !== customerId || row.removedAt) throw notFound(); // removed since
      return view(kind, row);
    }
    const part = (await partsOf(tx, orderId)).find((p) => p.kind === kind && p.partId === partId);
    if (!part) throw notFound();
    const { supabaseUserId } = await tx.customerProfile.findUniqueOrThrow({ where: { id: customerId }, select: { supabaseUserId: true } });
    const shops = await shopsOf(tx, { email, supabaseUserId }, orderId);

    await lockRated(tx, kind, part.subjectId);
    const current = await lockReview(tx, kind, { partId });
    if (current && current.customerId !== customerId) throw refuse("ALREADY_REVIEWED");
    if (shops.has(part.sellerId)) throw refuse("OWN_SHOP");
    if (part.refusal) throw refuse(part.refusal);
    if ((current?.version ?? null) !== input.expectedVersion) throw changed();

    const bySeller = shops.size > 0;
    const ratingState: RatingState = current?.ratingState === "HIDDEN" ? "HIDDEN" : bySeller ? "HELD" : (current?.ratingState ?? "COUNTED");
    const textState: TextState = body === null ? "NONE" : "PENDING";
    const at = now();
    const flag = bySeller ? "SELLER" : (current?.flag ?? null);
    const [row] = current
      ? await tx.$queryRaw<ReviewRow[]>`
          UPDATE ${TABLE[kind].reviews} r SET stars = ${input.stars}, body = ${body}, display_name = ${displayName}, rating_state = ${ratingState},
                 text_state = ${textState}, flag = ${flag}, removed_at = NULL, version = version + 1, updated_at = ${at}
           WHERE r.id = ${current.id}::uuid RETURNING ${reviewColumns(kind)}`
      : await tx.$queryRaw<ReviewRow[]>`
          INSERT INTO ${TABLE[kind].reviews} AS r (${TABLE[kind].part}, ${TABLE[kind].subject}, customer_id, stars, body, display_name, rating_state, text_state, flag, created_at, updated_at)
          VALUES (${partId}::uuid, ${part.subjectId}::uuid, ${customerId}::uuid, ${input.stars}, ${body}, ${displayName}, ${ratingState}, ${textState}, ${flag}, ${at}, ${at})
          RETURNING ${reviewColumns(kind)}`;
    await recomputeRating(tx, kind, part.subjectId);
    await record(tx, customerId, kind, row!.id, "REVIEW_SAVED", { ratingState, textState, version: row!.version }, requestId);
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: TABLE[kind].entityType, resourceId: row!.id, responseStatus: 200 });
    return view(kind, row!);
  });
}

/** The id of this shopper's own review of something on the order, for DELETE /orders/{orderId}/reviews/... */
export async function ownReviewId(customer: CustomerContext, orderId: string, target: ReviewTarget): Promise<string> {
  const { customerId } = customer;
  if (!isUuid(orderId) || !isUuid(target.kind === "PRODUCT" ? target.orderLineId : target.vendorOrderId)) throw notFound();
  const row = target.kind === "PRODUCT"
    ? await db().productReview.findFirst({ where: { orderLineId: target.orderLineId, customerId, orderLine: { orderId } }, select: { id: true } })
    : await db().vendorShopReview.findFirst({ where: { vendorOrderId: target.vendorOrderId, customerId, vendorOrder: { orderId } }, select: { id: true } });
  if (!row) throw notFound();
  return row.id;
}

/**
 * Takes the shopper's own review away, whatever became of the order, the shop or the 90 days. The words and
 * the name are cleared; the row stays, so what staff hid cannot come back by writing it again. Removing it
 * twice changes nothing.
 */
export async function removeReview(customer: CustomerContext, reviewId: string, key: string, requestId: string | null = null): Promise<void> {
  const { customerId } = customer;
  await transaction(async (tx) => {
    const found = await findReview(tx, reviewId);
    if (!found || found.customerId !== customerId) throw notFound();
    const { kind, subjectId } = found;
    const claim = await claimIdempotencyKey(tx, { scope: `customer:${customerId}:review-remove:${reviewId}`, key, requestHash: requestHash("removeReview", { reviewId }) });
    if (claim.kind === "REPLAY") return;
    await lockActiveCustomer(tx, customerId);
    await lockRated(tx, kind, subjectId);
    const current = await lockReview(tx, kind, { id: reviewId });
    if (current && !current.removedAt) {
      const at = now();
      await tx.$executeRaw`
        UPDATE ${TABLE[kind].reviews} SET body = NULL, display_name = NULL, text_state = 'NONE', removed_at = ${at}, version = version + 1, updated_at = ${at}
         WHERE id = ${reviewId}::uuid`;
      await recomputeRating(tx, kind, subjectId);
      await record(tx, customerId, kind, reviewId, "REVIEW_REMOVED", { ratingState: current.ratingState, version: current.version + 1 }, requestId);
    }
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: TABLE[kind].entityType, resourceId: reviewId, responseStatus: 204 });
  });
}

/**
 * For an account deletion, which holds the customer: the words and the name go, the stars go on counting. No
 * rating changes, so no product or shop is locked. The new version stops a staff decision on the old words.
 */
export async function clearReviewWords(tx: Tx, customerId: string, at: Date): Promise<void> {
  for (const table of [TABLE.PRODUCT.reviews, TABLE.SHOP.reviews] satisfies Prisma.Sql[]) {
    await tx.$executeRaw`
      UPDATE ${table} SET body = NULL, display_name = NULL, text_state = 'NONE', version = version + 1, updated_at = ${at}
       WHERE customer_id = ${customerId}::uuid AND (body IS NOT NULL OR display_name IS NOT NULL)`;
  }
}
