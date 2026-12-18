import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { z } from "@/lib/validation";
import { discountBand, offerUnitPrice } from "@/lib/offer-price";
import { db, transaction, type Db, type Tx } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { audit } from "@/modules/audit/audit";
import { currentSettings, kigaliToday } from "@/modules/settings/settings";
import {
  isPublicProduct,
  productVisibilitySelect,
  sellableLotCondition,
  visibleProductCondition,
  type MarketplaceVisibilitySettings,
} from "@/modules/inventory/eligibility";
import type { StaffIdentity } from "@/modules/staff/identity";
import { staffMediaUrl } from "./media";

// Real offers (DR-073, DR-101): a time-boxed percentage off one product, charged at checkout
// while live. evaluateBasket (cart, checkout, quote, payment) and the public catalogue read
// the live offer here, so a shopper always pays the price they were shown or is told it changed.

export type LiveOffer = {
  id: string;
  productId: string;
  campaign: string;
  percentOff: number;
  endsAt: Date;
};

/** Live offers by product: started, not past its end and not ended early. If windows were
 * ever to overlap, the most recently started offer wins (staff cannot create overlaps). */
export async function liveOffers(
  client: Db | Tx,
  productIds: string[],
  at: Date = now(),
  settings?: MarketplaceVisibilitySettings,
): Promise<Map<string, LiveOffer>> {
  const result = new Map<string, LiveOffer>();
  if (productIds.length === 0) return result;
  const visibility = settings ?? await currentSettings(client);
  const rows = await client.offer.findMany({
    include: { product: { select: productVisibilitySelect } },
    where: {
      productId: { in: [...new Set(productIds)] },
      startsAt: { lte: at },
      endsAt: { gt: at },
      OR: [{ endedAt: null }, { endedAt: { gt: at } }],
    },
    orderBy: { startsAt: "desc" },
  });
  for (const o of rows) {
    if (result.has(o.productId) || !isPublicProduct(o.product, visibility)) continue;
    result.set(o.productId, {
      id: o.id,
      productId: o.productId,
      campaign: o.campaign,
      percentOff: o.percentOff,
      endsAt: o.endsAt,
    });
  }
  return result;
}

/** SQL for a product's live offer percentage (0 when none), for catalogue filters and sort. */
export function livePercentSql(productId: Prisma.Sql, at: Date, settings: MarketplaceVisibilitySettings): Prisma.Sql {
  return Prisma.sql`COALESCE((
    SELECT o.percent_off FROM commerce.offers o
      JOIN commerce.products op ON op.id = o.product_id
     WHERE o.product_id = ${productId} AND o.starts_at <= ${at} AND o.ends_at > ${at}
       AND (o.ended_at IS NULL OR o.ended_at > ${at})
       AND ${visibleProductCondition("op", settings)}
     ORDER BY o.starts_at DESC LIMIT 1), 0)`;
}

/** SQL twin of offerUnitPrice (src/lib/offer-price.ts): same rounding, same guard. */
export function offerPriceSql(price: Prisma.Sql, percent: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(CASE
    WHEN ${percent} = 0 THEN ${price}
    WHEN ROUND((${price} * (100 - ${percent}))::numeric / 10000) * 100 BETWEEN 1 AND ${price} - 1
      THEN (ROUND((${price} * (100 - ${percent}))::numeric / 10000) * 100)::bigint
    ELSE ${price} END)`;
}

// ---- Staff management -------------------------------------------------------------------

export type StaffOfferView = {
  id: string;
  productId: string;
  productTitle: string;
  productBrand: string;
  campaign: string;
  percentOff: number;
  startsAt: string;
  endsAt: string;
  endedAt: string | null;
  status: "SCHEDULED" | "LIVE" | "ENDED";
  isDemo: boolean;
  version: number;
  /** CC-52: the shop of a seller's own offer (staff may end it, not edit it); null for a BeautyBOX offer. */
  shopName: string | null;
};

/** The product fields a staff offer view needs, with its seller for shopName. */
const STAFF_OFFER_PRODUCT = { title: true, brand: true, dataOrigin: true, seller: { select: { type: true, name: true } } } as const;
const shopNameOf = (seller: { type: string; name: string }) => (seller.type === "THIRD_PARTY" ? seller.name : null);

export const offerInput = z.strictObject({
  productIds: z.array(z.uuid()).min(1).max(100),
  campaign: z.string().trim().min(1).max(80),
  percentOff: z.number().int().min(1).max(90),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
});
export type OfferInput = z.infer<typeof offerInput>;

export const updateOfferInput = z.strictObject({
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
  campaign: z.string().trim().min(1).max(80),
  percentOff: z.number().int().min(1).max(90),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
  reason: z.string().trim().min(1).max(500),
});
export type UpdateOfferInput = z.infer<typeof updateOfferInput>;

export const endOfferInput = z.strictObject({
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
  reason: z.string().trim().min(1).max(500),
});

export const bulkEndOffersInput = z.strictObject({
  offerIds: z.array(z.uuid()).min(1).max(100),
  reason: z.string().trim().min(1).max(500),
});
export type BulkEndOffersInput = z.infer<typeof bulkEndOffersInput>;

export type BulkEndOfferResult =
  | { offerId: string; ok: true; status: "ENDED" }
  | { offerId: string; ok: false; code: string; message: string };

function statusOf(o: { startsAt: Date; endsAt: Date; endedAt: Date | null }, at: Date): StaffOfferView["status"] {
  if (o.endedAt && o.endedAt <= at) return "ENDED";
  if (o.endsAt <= at) return "ENDED";
  if (o.startsAt > at) return "SCHEDULED";
  return "LIVE";
}

function mapStaffOffer(
  o: {
    id: string;
    productId: string;
    campaign: string;
    percentOff: number;
    startsAt: Date;
    endsAt: Date;
    endedAt: Date | null;
    version: number;
    product: { title: string; brand: string; dataOrigin: string; seller: { type: string; name: string } };
  },
  at: Date,
): StaffOfferView {
  return {
    id: o.id,
    productId: o.productId,
    productTitle: o.product.title,
    productBrand: o.product.brand,
    campaign: o.campaign,
    percentOff: o.percentOff,
    startsAt: o.startsAt.toISOString(),
    endsAt: o.endsAt.toISOString(),
    endedAt: o.endedAt?.toISOString() ?? null,
    status: statusOf(o, at),
    isDemo: o.product.dataOrigin !== "VERIFIED",
    version: o.version,
    shopName: shopNameOf(o.product.seller),
  };
}

export async function getStaffOffer(offerId: string): Promise<StaffOfferView> {
  const row = await db().offer.findUnique({
    where: { id: offerId },
    include: { product: { select: STAFF_OFFER_PRODUCT } },
  });
  if (!row) throw notFound();
  return mapStaffOffer(row, now());
}

export async function listStaffOffers(opts: { include?: "current" | "all" } = {}): Promise<StaffOfferView[]> {
  const at = now();
  const rows = await db().offer.findMany({
    where:
      opts.include === "all"
        ? {}
        : { endsAt: { gt: at }, OR: [{ endedAt: null }, { endedAt: { gt: at } }] },
    include: { product: { select: STAFF_OFFER_PRODUCT } },
    orderBy: [{ startsAt: "asc" }, { createdAt: "asc" }],
    take: 500,
  });
  return rows.map((o) => mapStaffOffer(o, at));
}

function validateWindowDates(startsAt: Date, endsAt: Date, at: Date): void {
  if (!(endsAt > startsAt)) {
    throw new DomainError("VALIDATION_ERROR", "The offer must end after it starts.", {
      fieldErrors: [{ field: "endsAt", message: "Choose an end after the start." }],
    });
  }
  if (endsAt <= at) {
    throw new DomainError("VALIDATION_ERROR", "The offer would already be over.", {
      fieldErrors: [{ field: "endsAt", message: "Choose an end in the future." }],
    });
  }
}

/** Non-ended offers on the same product whose remaining active window overlaps [startsAt, endsAt). */
export async function findOverlappingOffers(
  tx: Tx,
  opts: { productIds: string[]; startsAt: Date; endsAt: Date; excludeOfferId?: string; at: Date },
) {
  const candidates = await tx.offer.findMany({
    where: {
      productId: { in: opts.productIds },
      ...(opts.excludeOfferId ? { id: { not: opts.excludeOfferId } } : {}),
      startsAt: { lt: opts.endsAt },
      endsAt: { gt: opts.at },
      OR: [{ endedAt: null }, { endedAt: { gt: opts.at } }],
    },
    include: { product: { select: { title: true } } },
  });
  return candidates.filter((o) => {
    const effectiveEnd = o.endedAt && o.endedAt < o.endsAt ? o.endedAt : o.endsAt;
    return effectiveEnd > o.startsAt && o.startsAt < opts.endsAt && effectiveEnd > opts.startsAt;
  });
}

/** Creates one offer per product. Each product must be published or a draft (not archived)
 * and must have no other offer whose window overlaps; the whole request fails otherwise. */
export async function createOffers(
  staff: StaffIdentity,
  input: OfferInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffOfferView[]> {
  const at = now();
  const startsAt = new Date(input.startsAt);
  const endsAt = new Date(input.endsAt);
  validateWindowDates(startsAt, endsAt, at);
  const ids = [...new Set(input.productIds)].sort();
  const created: string[] = [];
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:offers`,
      key: idempotencyKey,
      requestHash: requestHash("createOffers", { ...input, productIds: ids }),
    });
    if (claim.kind === "REPLAY") return;
    // Lock the products (in a fixed order) so two staff cannot create overlapping offers.
    const products = await tx.$queryRaw<{ id: string; title: string; publish_state: string; data_origin: string; official: boolean }[]>`
      SELECT id, title, publish_state, data_origin,
             seller_id IN (SELECT id FROM commerce.sellers WHERE type = 'FIRST_PARTY') AS official
        FROM commerce.products
       WHERE id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
       ORDER BY id FOR UPDATE`;
    if (products.length !== ids.length) throw notFound();
    if (products.some(p => !p.official)) throw new DomainError("VALIDATION_ERROR", "Only the seller can set this offer.");
    const errors: { field: string; message: string }[] = [];
    for (const p of products) {
      if (p.publish_state === "ARCHIVED") errors.push({ field: "productIds", message: `${p.title} is archived.` });
    }
    const overlapping = await findOverlappingOffers(tx, { productIds: ids, startsAt, endsAt, at });
    for (const o of overlapping) {
      errors.push({
        field: "productIds",
        message: `${o.product.title} already has an offer (${o.campaign}) in this period.`,
      });
    }
    if (errors.length) {
      throw new DomainError("VALIDATION_ERROR", "Some products cannot take this offer.", { fieldErrors: errors });
    }
    for (const p of products) {
      const offer = await tx.offer.create({
        data: {
          productId: p.id,
          campaign: input.campaign.trim(),
          percentOff: input.percentOff,
          startsAt,
          endsAt,
          createdBy: staff.staffId,
          dataOrigin: p.data_origin === "VERIFIED" ? "VERIFIED" : "SYNTHETIC_DEMO",
        },
      });
      created.push(offer.id);
      await audit(tx, {
        actor: { type: "STAFF", id: staff.staffId },
        entityType: "offer",
        entityId: offer.id,
        action: "OFFER_CREATED",
        after: {
          productId: p.id,
          campaign: offer.campaign,
          percentOff: offer.percentOff,
          startsAt: offer.startsAt.toISOString(),
          endsAt: offer.endsAt.toISOString(),
        },
        requestId,
      });
    }
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "offer",
      resourceId: created[0] ?? ids[0]!,
      responseStatus: 201,
    });
  });
  if (created.length > 0) {
    const rows = await db().offer.findMany({
      where: { id: { in: created } },
      include: { product: { select: STAFF_OFFER_PRODUCT } },
      orderBy: [{ startsAt: "asc" }, { createdAt: "asc" }],
    });
    return rows.map((o) => mapStaffOffer(o, now()));
  }
  const rows = await db().offer.findMany({
    where: {
      productId: { in: ids },
      campaign: input.campaign.trim(),
      startsAt,
      endsAt,
    },
    include: { product: { select: STAFF_OFFER_PRODUCT } },
    orderBy: [{ startsAt: "asc" }, { createdAt: "asc" }],
  });
  return rows.map((o) => mapStaffOffer(o, now()));
}

/** Edits a scheduled or live offer (campaign, percentage, or window) with audit trail (CC-36). */
export async function updateOffer(
  staff: StaffIdentity,
  offerId: string,
  body: UpdateOfferInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffOfferView> {
  const at = now();
  const startsAt = new Date(body.startsAt);
  const endsAt = new Date(body.endsAt);
  validateWindowDates(startsAt, endsAt, at);
  const campaign = body.campaign.trim();
  const reason = body.reason.trim();

  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:offer-update:${offerId}`,
      key: idempotencyKey,
      requestHash: requestHash("updateOffer", body),
    });
    if (claim.kind === "REPLAY") return;
    const existing = await tx.offer.findFirst({ where: { id: offerId, product: { seller: { type: "FIRST_PARTY" } } }, select: { id: true, productId: true } });
    if (!existing) throw notFound();
    // Lock product before offer (same order as createOffers) to prevent concurrent overlap deadlocks.
    const prodRows = await tx.$queryRaw<{ id: string; title: string; publish_state: string }[]>`
      SELECT id, title, publish_state FROM commerce.products WHERE id = ${existing.productId}::uuid FOR UPDATE`;
    if (prodRows.length === 0) throw notFound();
    const product = prodRows[0]!;
    await tx.$queryRaw`SELECT id FROM commerce.offers WHERE id = ${offerId}::uuid FOR UPDATE`;
    const offer = await tx.offer.findUniqueOrThrow({ where: { id: offerId } });
    if (offer.version !== body.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "This offer changed. Reload to see the latest version.");
    }
    const txAt = now();
    if (statusOf(offer, txAt) === "ENDED") {
      throw new DomainError("ACTION_NOT_ALLOWED", "This offer has already ended. Create a new offer instead.");
    }
    if (product.publish_state === "ARCHIVED") {
      throw new DomainError("VALIDATION_ERROR", "Archived products cannot take an offer.", {
        fieldErrors: [{ field: "campaign", message: `${product.title} is archived.` }],
      });
    }
    const overlapping = await findOverlappingOffers(tx, {
      productIds: [offer.productId],
      startsAt,
      endsAt,
      excludeOfferId: offerId,
      at: txAt,
    });
    if (overlapping.length > 0) {
      throw new DomainError("VALIDATION_ERROR", "This window overlaps another offer on the product.", {
        fieldErrors: overlapping.map((o) => ({
          field: "startsAt",
          message: `${o.product.title} already has an offer (${o.campaign}) in this period.`,
        })),
      });
    }
    if (
      offer.campaign === campaign &&
      offer.percentOff === body.percentOff &&
      offer.startsAt.getTime() === startsAt.getTime() &&
      offer.endsAt.getTime() === endsAt.getTime()
    ) {
      await completeIdempotencyKey(tx, claim.recordId, {
        resourceType: "offer",
        resourceId: offerId,
        responseStatus: 200,
      });
      return;
    }
    await tx.offer.update({
      where: { id: offerId },
      data: {
        campaign,
        percentOff: body.percentOff,
        startsAt,
        endsAt,
        version: { increment: 1 },
      },
    });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId },
      entityType: "offer",
      entityId: offerId,
      action: "OFFER_UPDATED",
      before: {
        campaign: offer.campaign,
        percentOff: offer.percentOff,
        startsAt: offer.startsAt.toISOString(),
        endsAt: offer.endsAt.toISOString(),
      },
      after: {
        campaign,
        percentOff: body.percentOff,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
      },
      reason,
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "offer",
      resourceId: offerId,
      responseStatus: 200,
    });
  });

  return getStaffOffer(offerId);
}

/** Ends a scheduled or live offer now. Orders already paid keep the price they paid. */
export async function endOffer(
  staff: StaffIdentity,
  offerId: string,
  body: z.infer<typeof endOfferInput>,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffOfferView> {
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:offer-end:${offerId}`,
      key: idempotencyKey,
      requestHash: requestHash("endOffer", body),
    });
    if (claim.kind === "REPLAY") return;
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce.offers WHERE id = ${offerId}::uuid FOR UPDATE`;
    if (rows.length === 0) throw notFound();
    const offer = await tx.offer.findUniqueOrThrow({ where: { id: offerId } });
    if (offer.version !== body.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "This offer changed. Reload to see the latest version.");
    }
    const at = now();
    if (statusOf(offer, at) === "ENDED") {
      throw new DomainError("ACTION_NOT_ALLOWED", "This offer has already ended.");
    }
    await tx.offer.update({ where: { id: offerId }, data: { endedAt: at, version: { increment: 1 } } });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId },
      entityType: "offer",
      entityId: offerId,
      action: "OFFER_ENDED",
      before: { endsAt: offer.endsAt.toISOString(), endedAt: null },
      after: { endedAt: at.toISOString() },
      reason: body.reason,
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "offer", resourceId: offerId, responseStatus: 200 });
  });
  return getStaffOffer(offerId);
}

/** Ends many scheduled or live offers with one audit reason. One result per offer id (CC-36). */
export async function bulkEndOffers(
  staff: StaffIdentity,
  input: BulkEndOffersInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<BulkEndOfferResult[]> {
  const ids = [...new Set(input.offerIds)];
  const reason = input.reason.trim();
  const hash = requestHash("bulkEndOffers", { reason });
  const results: BulkEndOfferResult[] = [];
  for (const offerId of ids) {
    try {
      await transaction(async (tx) => {
        const claim = await claimIdempotencyKey(tx, {
          scope: `staff:${staff.staffId}:offer-bulk-end:${offerId}`,
          key: idempotencyKey,
          requestHash: hash,
        });
        if (claim.kind === "REPLAY") return;
        const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce.offers WHERE id = ${offerId}::uuid FOR UPDATE`;
        if (rows.length === 0) throw notFound();
        const offer = await tx.offer.findUniqueOrThrow({ where: { id: offerId } });
        const at = now();
        if (statusOf(offer, at) === "ENDED") {
          throw new DomainError("ACTION_NOT_ALLOWED", "This offer has already ended.");
        }
        await tx.offer.update({ where: { id: offerId }, data: { endedAt: at, version: { increment: 1 } } });
        await audit(tx, {
          actor: { type: "STAFF", id: staff.staffId },
          entityType: "offer",
          entityId: offerId,
          action: "OFFER_ENDED",
          before: { endsAt: offer.endsAt.toISOString(), endedAt: null },
          after: { endedAt: at.toISOString() },
          reason,
          requestId,
        });
        await completeIdempotencyKey(tx, claim.recordId, {
          resourceType: "offer",
          resourceId: offerId,
          responseStatus: 200,
        });
      });
      results.push({ offerId, ok: true, status: "ENDED" });
    } catch (error) {
      if (error instanceof DomainError) {
        results.push({ offerId, ok: false, code: error.code, message: error.message });
      } else {
        results.push({ offerId, ok: false, code: "INTERNAL_ERROR", message: "Unexpected error." });
      }
    }
  }
  return results;
}

// ---- Staff Offers Workspace Queries (DR-101) ---------------------------------------------

export type OfferQueueStatus = "CURRENT" | "LIVE" | "SCHEDULED" | "ENDED" | "ALL";
export type OfferQueueSort = "schedule" | "ending" | "discount" | "product";

export type OfferReviewFlagCode =
  | "STEEP_DISCOUNT"
  | "ABOVE_MARGIN_CAP"
  | "PRODUCT_DRAFT"
  | "PRODUCT_ARCHIVED"
  | "OUT_OF_STOCK"
  | "NO_PRICE_REDUCTION";

export type OfferReviewFlag = {
  code: OfferReviewFlagCode;
  label: string;
  tone: "danger" | "warning";
};

export type StaffOfferQueueItem = StaffOfferView & {
  productSlug: string;
  publishState: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  photoUrl: string | null;
  regularMinRwf: number;
  regularMaxRwf: number;
  offerMinRwf: number;
  offerMaxRwf: number;
  activeVariantCount: number;
  availableStock: number;
  endedEarly: boolean;
  effectiveEndsAt: string;
  reviewFlags: OfferReviewFlag[];
};

export type OfferCampaignSummary = {
  name: string;
  currentCount: number;
  totalCount: number;
  percentOff: number;
  startsAt: string;
  endsAt: string;
  status: "LIVE" | "SCHEDULED" | "ENDED";
};

export type StaffOfferQueueResult = {
  items: StaffOfferQueueItem[];
  page: number;
  pageSize: number;
  totalPages: number;
  totalMatching: number;
  counts: {
    current: number;
    LIVE: number;
    SCHEDULED: number;
    ENDED: number;
    total: number;
    attention: number;
  };
  kpis: {
    liveCount: number;
    liveCampaignCount: number;
    endingWithin24hCount: number;
    earliestEndingAt: string | null;
    scheduledCount: number;
    nextStartingAt: string | null;
    globalAttentionCount: number;
  };
  campaigns: OfferCampaignSummary[];
};

async function sellableStock(variantIds: string[]): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const settings = await currentSettings(db());
  const rows = await db().$queryRaw<{ variant_id: string; available: bigint }[]>`
    SELECT l.variant_id, SUM(l.quantity_on_hand - l.reserved_qty - l.committed_qty) AS available
      FROM commerce.inventory_lots l
     WHERE l.variant_id IN (${Prisma.join(variantIds.map((id) => Prisma.sql`${id}::uuid`))})
       AND ${sellableLotCondition("l", { locationId: settings.activeLocationId, todayKigali: kigaliToday(now()) })}
     GROUP BY l.variant_id`;
  return new Map(rows.map((r) => [r.variant_id, Math.max(0, Number(r.available))]));
}

function buildReviewFlags(opts: {
  status: StaffOfferView["status"];
  percentOff: number;
  publishState: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  availableStock: number;
  isDemo: boolean;
  noPriceReduction: boolean;
}): OfferReviewFlag[] {
  if (opts.status === "ENDED") return [];
  const flags: OfferReviewFlag[] = [];
  const band = discountBand(opts.percentOff);
  if (band === "STEP_UP") {
    flags.push({ code: "STEEP_DISCOUNT", label: "Steep discount", tone: "danger" });
  } else if (band === "WARN") {
    flags.push({ code: "ABOVE_MARGIN_CAP", label: "Above 20% margin cap", tone: "warning" });
  }
  if (opts.publishState === "DRAFT") {
    flags.push({ code: "PRODUCT_DRAFT", label: "Product is a draft", tone: "warning" });
  } else if (opts.publishState === "ARCHIVED") {
    flags.push({ code: "PRODUCT_ARCHIVED", label: "Product is archived", tone: "warning" });
  } else if (opts.availableStock === 0 && !opts.isDemo) {
    flags.push({ code: "OUT_OF_STOCK", label: "Out of stock", tone: "warning" });
  }
  if (opts.noPriceReduction) {
    flags.push({ code: "NO_PRICE_REDUCTION", label: "No price reduction", tone: "warning" });
  }
  return flags;
}

/** Rich Staff → Offers queue: status tabs, KPIs, price & stock impact, margin guardrails, and paging. */
export async function staffOfferQueue(
  opts: {
    status?: OfferQueueStatus;
    q?: string;
    campaign?: string;
    attention?: boolean;
    sort?: OfferQueueSort;
    page?: number;
    pageSize?: number;
  } = {},
): Promise<StaffOfferQueueResult> {
  const at = now();
  const rows = await db().offer.findMany({
    include: {
      product: {
        select: {
          id: true,
          slug: true,
          title: true,
          brand: true,
          dataOrigin: true,
          publishState: true,
          seller: { select: { type: true, name: true } },
          variants: { where: { isActive: true }, select: { id: true, sku: true, priceRwf: true } },
          media: {
            where: { reviewState: { not: "REJECTED" } },
            orderBy: { sortOrder: "asc" },
            take: 1,
            select: { storageKey: true },
          },
        },
      },
    },
    orderBy: [{ startsAt: "asc" }, { createdAt: "asc" }],
  });

  const variantIds = [...new Set(rows.flatMap((r) => r.product.variants.map((v) => v.id)))];
  const stock = await sellableStock(variantIds);

  const enriched: (StaffOfferQueueItem & { skus: string[] })[] = rows.map((o) => {
    const status = statusOf(o, at);
    const isDemo = o.product.dataOrigin !== "VERIFIED";
    const prices = o.product.variants.map((v) => toRwf(v.priceRwf));
    const regularMinRwf = prices.length ? Math.min(...prices) : 0;
    const regularMaxRwf = prices.length ? Math.max(...prices) : 0;
    const offerPrices = prices.map((p) => offerUnitPrice(p, o.percentOff));
    const offerMinRwf = offerPrices.length ? Math.min(...offerPrices) : 0;
    const offerMaxRwf = offerPrices.length ? Math.max(...offerPrices) : 0;
    const availableStock = o.product.variants.reduce((sum, v) => sum + (stock.get(v.id) ?? 0), 0);
    const noPriceReduction = prices.length > 0 && prices.every((p, i) => offerPrices[i]! >= p);
    const endedEarly = Boolean(o.endedAt && o.endedAt.getTime() < o.endsAt.getTime());
    const effectiveEnd = o.endedAt && o.endedAt < o.endsAt ? o.endedAt : o.endsAt;
    const photo = o.product.media[0];
    return {
      ...mapStaffOffer(o, at),
      productSlug: o.product.slug,
      publishState: o.product.publishState,
      photoUrl: photo ? staffMediaUrl(photo.storageKey) : null,
      regularMinRwf,
      regularMaxRwf,
      offerMinRwf,
      offerMaxRwf,
      activeVariantCount: o.product.variants.length,
      availableStock,
      endedEarly,
      effectiveEndsAt: effectiveEnd.toISOString(),
      reviewFlags: buildReviewFlags({
        status,
        percentOff: o.percentOff,
        publishState: o.product.publishState,
        availableStock,
        isDemo,
        noPriceReduction,
      }),
      skus: o.product.variants.map((v) => v.sku),
    };
  });

  // Global operational KPIs across all current offers.
  const in24h = at.getTime() + 24 * 3_600_000;
  const liveAll = enriched.filter((o) => o.status === "LIVE");
  const scheduledAll = enriched.filter((o) => o.status === "SCHEDULED");
  const endingSoon = liveAll.filter((o) => new Date(o.endsAt).getTime() <= in24h).sort((a, b) => a.endsAt.localeCompare(b.endsAt));
  const nextScheduled = [...scheduledAll].sort((a, b) => a.startsAt.localeCompare(b.startsAt))[0] ?? null;

  const kpis = {
    liveCount: liveAll.length,
    liveCampaignCount: new Set(liveAll.map((o) => o.campaign)).size,
    endingWithin24hCount: endingSoon.length,
    earliestEndingAt: endingSoon[0]?.endsAt ?? null,
    scheduledCount: scheduledAll.length,
    nextStartingAt: nextScheduled?.startsAt ?? null,
    globalAttentionCount: enriched.filter((o) => o.status !== "ENDED" && o.reviewFlags.length > 0).length,
  };

  // Distinct campaigns for filter & quick reuse.
  const campaignMap = new Map<
    string,
    {
      name: string;
      all: typeof enriched;
      current: typeof enriched;
      liveCount: number;
      scheduledCount: number;
    }
  >();
  for (const o of enriched) {
    const entry = campaignMap.get(o.campaign) ?? { name: o.campaign, all: [], current: [], liveCount: 0, scheduledCount: 0 };
    entry.all.push(o);
    if (o.status !== "ENDED") entry.current.push(o);
    if (o.status === "LIVE") entry.liveCount += 1;
    if (o.status === "SCHEDULED") entry.scheduledCount += 1;
    campaignMap.set(o.campaign, entry);
  }
  const campaigns: OfferCampaignSummary[] = [...campaignMap.values()]
    .map((c) => {
      const source = c.current.length > 0 ? c.current : c.all;
      const startsAt = source.reduce((min, o) => (o.startsAt < min ? o.startsAt : min), source[0]!.startsAt);
      const endsAt = source.reduce((max, o) => (o.endsAt > max ? o.endsAt : max), source[0]!.endsAt);
      const status: OfferCampaignSummary["status"] =
        c.liveCount > 0 ? "LIVE" : c.scheduledCount > 0 ? "SCHEDULED" : "ENDED";
      return {
        name: c.name,
        currentCount: c.current.length,
        totalCount: c.all.length,
        percentOff: source[0]!.percentOff,
        startsAt,
        endsAt,
        status,
      };
    })
    .sort((a, b) => {
      const rank = { LIVE: 0, SCHEDULED: 1, ENDED: 2 };
      if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
      return a.status === "ENDED"
        ? b.endsAt.localeCompare(a.endsAt) || a.name.localeCompare(b.name)
        : a.startsAt.localeCompare(b.startsAt) || a.name.localeCompare(b.name);
    });

  // Search and campaign filters apply before counting tabs so badges follow the filter.
  const qLower = opts.q?.trim().toLowerCase() ?? "";
  const qSku = opts.q?.trim().toUpperCase() ?? "";
  const campaignFilter = opts.campaign?.trim() || "";
  const matched = enriched.filter((o) => {
    if (campaignFilter && o.campaign !== campaignFilter) return false;
    if (!qLower) return true;
    return (
      o.productTitle.toLowerCase().includes(qLower) ||
      o.productBrand.toLowerCase().includes(qLower) ||
      o.campaign.toLowerCase().includes(qLower) ||
      o.skus.some((s) => s.includes(qSku))
    );
  });

  const liveCount = matched.filter((o) => o.status === "LIVE").length;
  const scheduledCount = matched.filter((o) => o.status === "SCHEDULED").length;
  const endedCount = matched.filter((o) => o.status === "ENDED").length;
  const counts = {
    current: liveCount + scheduledCount,
    LIVE: liveCount,
    SCHEDULED: scheduledCount,
    ENDED: endedCount,
    total: matched.length,
    attention: matched.filter((o) => o.status !== "ENDED" && o.reviewFlags.length > 0).length,
  };

  const status = opts.status ?? "CURRENT";
  const filtered = matched.filter((o) => {
    if (opts.attention) return o.status !== "ENDED" && o.reviewFlags.length > 0;
    if (status === "ALL") return true;
    if (status === "CURRENT") return o.status === "LIVE" || o.status === "SCHEDULED";
    return o.status === status;
  });

  const sort = opts.sort ?? "schedule";
  const statusOrder = { LIVE: 0, SCHEDULED: 1, ENDED: 2 };
  const sorted = [...filtered].sort((a, b) => {
    if (sort === "discount") {
      return b.percentOff - a.percentOff || a.startsAt.localeCompare(b.startsAt) || a.productTitle.localeCompare(b.productTitle);
    }
    if (sort === "product") {
      return a.productTitle.localeCompare(b.productTitle) || a.startsAt.localeCompare(b.startsAt);
    }
    if (sort === "ending") {
      if ((a.status === "ENDED") !== (b.status === "ENDED")) return a.status === "ENDED" ? 1 : -1;
      if (a.status === "ENDED") return b.effectiveEndsAt.localeCompare(a.effectiveEndsAt);
      return a.endsAt.localeCompare(b.endsAt) || a.productTitle.localeCompare(b.productTitle);
    }
    // Default "schedule": Live now (soonest ending) -> Scheduled (soonest starting) -> Ended (most recent first).
    if (statusOrder[a.status] !== statusOrder[b.status]) return statusOrder[a.status] - statusOrder[b.status];
    if (a.status === "LIVE") return a.endsAt.localeCompare(b.endsAt) || a.productTitle.localeCompare(b.productTitle);
    if (a.status === "SCHEDULED") {
      return a.startsAt.localeCompare(b.startsAt) || a.campaign.localeCompare(b.campaign) || a.productTitle.localeCompare(b.productTitle);
    }
    return b.effectiveEndsAt.localeCompare(a.effectiveEndsAt) || a.productTitle.localeCompare(b.productTitle);
  });

  const pageSize = Math.min(Math.max(opts.pageSize ?? 25, 1), 100);
  const totalMatching = sorted.length;
  const totalPages = Math.max(1, Math.ceil(totalMatching / pageSize));
  const page = Math.min(Math.max(opts.page ?? 1, 1), totalPages);
  const slice = sorted.slice((page - 1) * pageSize, page * pageSize).map(({ skus: _skus, ...item }) => item);

  return {
    items: slice,
    page,
    pageSize,
    totalPages,
    totalMatching,
    counts,
    kpis,
    campaigns,
  };
}

export type OfferableProduct = { id: string; title: string; brand: string; priceRwf: number; isDemo: boolean; published: boolean };

/**
 * Products staff can put on offer: BeautyBOX's own drafts and published products, not archived. A
 * seller sets the prices of its own products, so staff offers and bundles refuse them (DR-167, R18).
 */
export async function offerableProducts(): Promise<OfferableProduct[]> {
  const rows = await db().product.findMany({
    where: { publishState: { not: "ARCHIVED" }, seller: { type: "FIRST_PARTY" } },
    select: {
      id: true,
      title: true,
      brand: true,
      dataOrigin: true,
      publishState: true,
      variants: { where: { isActive: true }, select: { priceRwf: true } },
    },
    orderBy: [{ title: "asc" }],
    take: 1000,
  });
  return rows.map((p) => ({
    id: p.id,
    title: p.title,
    brand: p.brand,
    priceRwf: p.variants.length ? Math.min(...p.variants.map((v) => Number(v.priceRwf))) : 0,
    isDemo: p.dataOrigin !== "VERIFIED",
    published: p.publishState === "PUBLISHED",
  }));
}

export type StaffOfferableProduct = {
  id: string;
  title: string;
  brand: string;
  categoryTitle: string;
  skus: string[];
  photoUrl: string | null;
  minPriceRwf: number;
  maxPriceRwf: number;
  availableStock: number;
  isDemo: boolean;
  published: boolean;
  activeOffers: {
    id: string;
    campaign: string;
    percentOff: number;
    startsAt: string;
    endsAt: string;
    status: "SCHEDULED" | "LIVE";
  }[];
};

/**
 * Richer offerable product data for the Staff → Offers and Staff → Bundles composers: SKUs, photos,
 * stock, and active windows. BeautyBOX's own products only, as offerableProducts.
 */
export async function offerableProductsForStaff(): Promise<StaffOfferableProduct[]> {
  const at = now();
  const rows = await db().product.findMany({
    where: { publishState: { not: "ARCHIVED" }, seller: { type: "FIRST_PARTY" } },
    select: {
      id: true,
      title: true,
      brand: true,
      dataOrigin: true,
      publishState: true,
      category: { select: { title: true } },
      variants: { where: { isActive: true }, select: { id: true, sku: true, priceRwf: true } },
      media: {
        where: { reviewState: { not: "REJECTED" } },
        orderBy: { sortOrder: "asc" },
        take: 1,
        select: { storageKey: true },
      },
      offers: {
        where: { endsAt: { gt: at }, OR: [{ endedAt: null }, { endedAt: { gt: at } }] },
        orderBy: { startsAt: "asc" },
        select: { id: true, campaign: true, percentOff: true, startsAt: true, endsAt: true, endedAt: true },
      },
    },
    orderBy: [{ title: "asc" }],
    take: 1000,
  });

  const variantIds = [...new Set(rows.flatMap((r) => r.variants.map((v) => v.id)))];
  const stock = await sellableStock(variantIds);

  return rows.map((p) => {
    const prices = p.variants.map((v) => toRwf(v.priceRwf));
    const availableStock = p.variants.reduce((sum, v) => sum + (stock.get(v.id) ?? 0), 0);
    const photo = p.media[0];
    return {
      id: p.id,
      title: p.title,
      brand: p.brand,
      categoryTitle: p.category.title,
      skus: p.variants.map((v) => v.sku),
      photoUrl: photo ? staffMediaUrl(photo.storageKey) : null,
      minPriceRwf: prices.length ? Math.min(...prices) : 0,
      maxPriceRwf: prices.length ? Math.max(...prices) : 0,
      availableStock,
      isDemo: p.dataOrigin !== "VERIFIED",
      published: p.publishState === "PUBLISHED",
      activeOffers: p.offers.map((o) => ({
        id: o.id,
        campaign: o.campaign,
        percentOff: o.percentOff,
        startsAt: o.startsAt.toISOString(),
        endsAt: o.endsAt.toISOString(),
        status: statusOf(o, at) === "LIVE" ? "LIVE" : "SCHEDULED",
      })),
    };
  });
}
