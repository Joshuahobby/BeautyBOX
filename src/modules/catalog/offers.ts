import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { z } from "@/lib/validation";
import { db, transaction, type Db, type Tx } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { audit } from "@/modules/audit/audit";
import type { StaffIdentity } from "@/modules/staff/identity";

// Real offers (DR-073): a time-boxed percentage off one product, charged at checkout while
// live. evaluateBasket (cart, checkout, quote, payment) and the public catalogue read the
// live offer here, so a shopper always pays the price they were shown or is told it changed.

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
): Promise<Map<string, LiveOffer>> {
  const result = new Map<string, LiveOffer>();
  if (productIds.length === 0) return result;
  const rows = await client.offer.findMany({
    where: {
      productId: { in: [...new Set(productIds)] },
      startsAt: { lte: at },
      endsAt: { gt: at },
      OR: [{ endedAt: null }, { endedAt: { gt: at } }],
    },
    orderBy: { startsAt: "desc" },
  });
  for (const o of rows) {
    if (result.has(o.productId)) continue;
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
export function livePercentSql(productId: Prisma.Sql, at: Date): Prisma.Sql {
  return Prisma.sql`COALESCE((
    SELECT o.percent_off FROM commerce.offers o
     WHERE o.product_id = ${productId} AND o.starts_at <= ${at} AND o.ends_at > ${at}
       AND (o.ended_at IS NULL OR o.ended_at > ${at})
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
};

export const offerInput = z.strictObject({
  productIds: z.array(z.uuid()).min(1).max(100),
  campaign: z.string().trim().min(1).max(80),
  percentOff: z.number().int().min(1).max(90),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
});
export type OfferInput = z.infer<typeof offerInput>;

export const endOfferInput = z.strictObject({
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
  reason: z.string().trim().min(1).max(500),
});

function statusOf(o: { startsAt: Date; endsAt: Date; endedAt: Date | null }, at: Date): StaffOfferView["status"] {
  if (o.endedAt && o.endedAt <= at) return "ENDED";
  if (o.endsAt <= at) return "ENDED";
  if (o.startsAt > at) return "SCHEDULED";
  return "LIVE";
}

export async function listStaffOffers(opts: { include?: "current" | "all" } = {}): Promise<StaffOfferView[]> {
  const at = now();
  const rows = await db().offer.findMany({
    where:
      opts.include === "all"
        ? {}
        : { endsAt: { gt: at }, OR: [{ endedAt: null }, { endedAt: { gt: at } }] },
    include: { product: { select: { title: true, brand: true, dataOrigin: true } } },
    orderBy: [{ startsAt: "asc" }, { createdAt: "asc" }],
    take: 500,
  });
  return rows.map((o) => ({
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
  }));
}

/** Creates one offer per product. Each product must be published or a draft (not archived)
 * and must have no other offer whose window overlaps; the whole request fails otherwise. */
export async function createOffers(
  staff: StaffIdentity,
  input: OfferInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffOfferView[]> {
  const startsAt = new Date(input.startsAt);
  const endsAt = new Date(input.endsAt);
  if (!(endsAt > startsAt)) {
    throw new DomainError("VALIDATION_ERROR", "The offer must end after it starts.", {
      fieldErrors: [{ field: "endsAt", message: "Choose an end after the start." }],
    });
  }
  if (endsAt <= now()) {
    throw new DomainError("VALIDATION_ERROR", "The offer would already be over.", {
      fieldErrors: [{ field: "endsAt", message: "Choose an end in the future." }],
    });
  }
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
    const products = await tx.$queryRaw<{ id: string; title: string; publish_state: string; data_origin: string }[]>`
      SELECT id, title, publish_state, data_origin FROM commerce.products
       WHERE id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
       ORDER BY id FOR UPDATE`;
    if (products.length !== ids.length) throw notFound();
    const errors: { field: string; message: string }[] = [];
    for (const p of products) {
      if (p.publish_state === "ARCHIVED") errors.push({ field: "productIds", message: `${p.title} is archived.` });
    }
    const overlapping = await tx.offer.findMany({
      where: {
        productId: { in: ids },
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
        OR: [{ endedAt: null }, { endedAt: { gt: startsAt } }],
      },
      include: { product: { select: { title: true } } },
    });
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
  const all = await listStaffOffers({ include: "all" });
  return created.length
    ? all.filter((o) => created.includes(o.id))
    : all.filter(
        (o) =>
          ids.includes(o.productId) &&
          o.campaign === input.campaign.trim() &&
          o.startsAt === startsAt.toISOString() &&
          o.endsAt === endsAt.toISOString(),
      );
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
  const found = (await listStaffOffers({ include: "all" })).find((o) => o.id === offerId);
  if (!found) throw notFound();
  return found;
}

export type OfferableProduct = { id: string; title: string; brand: string; priceRwf: number; isDemo: boolean; published: boolean };

/** Products staff can put on offer: drafts and published products, not archived. */
export async function offerableProducts(): Promise<OfferableProduct[]> {
  const rows = await db().product.findMany({
    where: { publishState: { not: "ARCHIVED" } },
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
