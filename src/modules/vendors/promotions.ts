import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { discountBand, offerUnitPrice, type DiscountBand } from "@/lib/offer-price";
import { audit } from "@/modules/audit/audit";
import { findOverlappingOffers } from "@/modules/catalog/offers";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { sha256Hex } from "@/server/crypto";
import { db, transaction, type Db, type Tx } from "@/server/db";
import { vendorBundleInput, vendorOfferInput, type VendorBundleInput, type VendorOfferInput } from "@/server/http/vendor-schemas";
import { lockProductWriter, type VendorContext } from "./identity";
import { STEEP_DISCOUNT_ACTION, issueStepUpChallenge, verifyAndConsumeStepUpChallenge, verifyStepUpChallenge } from "./step-up";

/** The before and after price a seller confirms, by the shopper's own rounding (offerUnitPrice). */
export function discountPreview(regularRwf: bigint, percentOff: number): { beforeRwf: bigint; afterRwf: bigint; band: DiscountBand } {
  return { beforeRwf: regularRwf, afterRwf: BigInt(offerUnitPrice(toRwf(regularRwf), percentOff)), band: discountBand(percentOff) };
}

// What the seller is told when the server refuses. Domain code cannot import the UI labels (lint rule),
// so these live here; the screen's own wording is PROMOTION_COPY in src/components/vendor/labels.ts.
const copy = {
  campaign: "Shop offer",
  invalid: "Check the products, discount and dates.",
  dates: "Choose an end after the start and in the future.",
  unapproved: "Choose approved products only.",
  preview: "Check and confirm the new price.",
  code: "Confirm this discount with your 6-digit code.",
  overlap: "This product already has an offer during that time.",
  finished: "This promotion has already ended.",
} as const;

type Offer = Omit<VendorOfferInput, "expectedSellerId">;
type Bundle = Omit<VendorBundleInput, "expectedSellerId">;
type Promotion = Offer | Bundle;
const actor = (ctx: VendorContext) => ({ type: "VENDOR" as const, id: ctx.membershipId });
const productIds = (input: Promotion) => "productId" in input ? [input.productId] : input.productIds;

function binding(input: Promotion) {
  const { percentOff, startsAt, endsAt } = input;
  const products = "productId" in input ? { productId: input.productId } : { name: input.name, productIds: input.productIds };
  return { action: STEEP_DISCOUNT_ACTION, payload: { ...products, percentOff, startsAt, endsAt: endsAt ?? null } };
}

async function checkProducts(client: Db | Tx, ctx: VendorContext, input: Promotion, lock: boolean) {
  const ids = productIds(input);
  const products = await client.$queryRaw<{ approved: boolean }[]>`
    SELECT moderation_state = 'APPROVED' AND publish_state <> 'ARCHIVED' AS approved
    FROM commerce.products WHERE seller_id = ${ctx.sellerId}::uuid
      AND id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})
    ORDER BY id ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  if (products.length !== ids.length) throw notFound();
  if (products.some(p => !p.approved)) throw new DomainError("VALIDATION_ERROR", copy.unapproved);
  if (input.endsAt && new Date(input.endsAt) <= new Date(Math.max(+now(), Date.parse(input.startsAt)))) {
    throw new DomainError("VALIDATION_ERROR", copy.dates);
  }
  if (discountBand(input.percentOff) !== "NORMAL" && input.previewConfirmed !== true) {
    throw new DomainError("PREVIEW_REQUIRED", copy.preview);
  }
}

/** A code for one exact steep discount. Only a member who could create it may ask (same gate as create). */
export async function issueDiscountStepUp(ctx: VendorContext, input: Promotion) {
  await transaction(tx => lockProductWriter(tx, ctx, "offers"));
  if (discountBand(input.percentOff) !== "STEP_UP") throw new DomainError("VALIDATION_ERROR", copy.invalid);
  await checkProducts(db(), ctx, input, false);
  // No code for an offer the create would refuse anyway: the seller would wait for a useless e-mail.
  if ("productId" in input) await transaction(tx => refuseOverlap(tx, input));
  const { expiresAt, ...challenge } = await issueStepUpChallenge(ctx, binding(input));
  return { ...challenge, expiresAt: expiresAt.toISOString() };
}

async function refuseOverlap(tx: Tx, input: Offer) {
  const overlaps = await findOverlappingOffers(tx, {
    productIds: [input.productId], startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt), at: now(),
  });
  if (overlaps.length) throw new DomainError("VALIDATION_ERROR", copy.overlap);
}

async function create(ctx: VendorContext, input: Promotion, key: string, requestId: string | null) {
  const kind = "productId" in input ? "offer" : "bundle";
  const scope = `vendor:${ctx.sellerId}:${ctx.membershipId}:create-${kind}`;
  const bound = binding(input);
  const hash = requestHash(scope, { ...bound.payload, confirmed: input.previewConfirmed === true,
    challengeId: input.stepUp?.challengeId ?? null });
  // Guesses commit outside the mutation. A committed retry must not spend a second code.
  const steep = discountBand(input.percentOff) === "STEP_UP";
  const prior = steep && await db().idempotencyRecord.findUnique({
    where: { scope_keyHash: { scope, keyHash: sha256Hex(key) } }, select: { id: true },
  });
  let proof: Awaited<ReturnType<typeof verifyStepUpChallenge>> | undefined;
  if (steep && !prior && input.stepUp) {
    // Resolve foreign products as unavailable even when the caller supplied a code.
    await checkProducts(db(), ctx, input, false);
    proof = await verifyStepUpChallenge(ctx, { ...bound, challengeId: input.stepUp.challengeId, otp: input.stepUp.code });
  }
  return transaction(async tx => {
    await lockProductWriter(tx, ctx, "offers");
    const claim = await claimIdempotencyKey(tx, { scope, key, requestHash: hash });
    if (claim.kind === "REPLAY") return claim.resourceId;
    await checkProducts(tx, ctx, input, true);
    if (steep) {
      if (!proof || !input.stepUp) throw new DomainError("VALIDATION_ERROR", copy.code);
      await verifyAndConsumeStepUpChallenge(tx, ctx, { ...bound, challengeId: input.stepUp.challengeId, proof });
    }
    const data = { startsAt: new Date(input.startsAt), percentOff: input.percentOff,
      createdByMembershipId: ctx.membershipId, dataOrigin: "VERIFIED" as const };
    let id: string;
    if ("productId" in input) {
      const endsAt = new Date(input.endsAt);
      await refuseOverlap(tx, input);
      const offer = await tx.offer.create({ data: { ...data, endsAt, productId: input.productId, campaign: copy.campaign } });
      id = offer.id;
    } else {
      const bundle = await tx.bundle.create({ data: {
        ...data, sellerId: ctx.sellerId, name: input.name, endsAt: input.endsAt ? new Date(input.endsAt) : null,
        items: { create: input.productIds.map((productId, position) => ({ productId, position })) },
      } });
      id = bundle.id;
    }
    await audit(tx, { actor: actor(ctx), entityType: kind, entityId: id, requestId,
      action: kind === "offer" ? "VENDOR_OFFER_CREATED" : "VENDOR_BUNDLE_CREATED", after: bound.payload });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: kind, resourceId: id, responseStatus: 201 });
    return id;
  });
}

const offerSelect = { id: true, productId: true, percentOff: true, startsAt: true, endsAt: true,
  product: { select: { title: true } } } as const;
const bundleSelect = { id: true, name: true, percentOff: true, startsAt: true, endsAt: true,
  items: { orderBy: { position: "asc" }, select: { productId: true } } } as const;

function offerView({ product, startsAt, endsAt, ...row }: Prisma.OfferGetPayload<{ select: typeof offerSelect }>) {
  return { ...row, productTitle: product.title, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() };
}
function bundleView({ items, startsAt, endsAt, ...row }: Prisma.BundleGetPayload<{ select: typeof bundleSelect }>) {
  return { ...row, productIds: items.map(item => item.productId), startsAt: startsAt.toISOString(), endsAt: endsAt?.toISOString() ?? null };
}
export type VendorOfferView = ReturnType<typeof offerView>;
export type VendorBundleView = ReturnType<typeof bundleView>;

export async function createVendorOffer(ctx: VendorContext, input: Offer, key: string, requestId: string | null): Promise<VendorOfferView> {
  const parsed = vendorOfferInput.safeParse(input);
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", copy.invalid);
  const id = await create(ctx, parsed.data, key, requestId);
  const row = await db().offer.findFirst({ where: { id, product: { sellerId: ctx.sellerId } }, select: offerSelect });
  if (!row) throw notFound();
  return offerView(row);
}

export async function createVendorBundle(ctx: VendorContext, input: Bundle, key: string, requestId: string | null): Promise<VendorBundleView> {
  const parsed = vendorBundleInput.safeParse(input);
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", copy.invalid);
  const id = await create(ctx, parsed.data, key, requestId);
  const row = await db().bundle.findFirst({ where: { id, sellerId: ctx.sellerId }, select: bundleSelect });
  if (!row) throw notFound();
  return bundleView(row);
}

async function end(ctx: VendorContext, kind: "offer" | "bundle", id: string, key: string, requestId: string | null) {
  await transaction(async tx => {
    await lockProductWriter(tx, ctx, "offers");
    const claim = await claimIdempotencyKey(tx, {
      scope: `vendor:${ctx.sellerId}:${ctx.membershipId}:end-${kind}`, key, requestHash: requestHash(kind, { id }),
    });
    if (claim.kind === "REPLAY") return;
    const at = now();
    const data = { endedAt: at, version: { increment: 1 } };
    const offer = { id, product: { sellerId: ctx.sellerId } };
    const bundle = { id, sellerId: ctx.sellerId };
    const result = kind === "offer"
      ? await tx.offer.updateMany({ where: { ...offer, endedAt: null, endsAt: { gt: at } }, data })
      : await tx.bundle.updateMany({ where: { ...bundle, endedAt: null, OR: [{ endsAt: null }, { endsAt: { gt: at } }] }, data });
    if (!result.count) {
      const owned = kind === "offer" ? await tx.offer.count({ where: offer }) : await tx.bundle.count({ where: bundle });
      if (!owned) throw notFound();
      throw new DomainError("ACTION_NOT_ALLOWED", copy.finished);
    }
    await audit(tx, { actor: actor(ctx), entityType: kind, entityId: id, requestId,
      action: kind === "offer" ? "VENDOR_OFFER_ENDED" : "VENDOR_BUNDLE_ENDED", after: { endedAt: at.toISOString() } });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: kind, resourceId: id, responseStatus: 200 });
  });
}

export async function endVendorOffer(ctx: VendorContext, offerId: string, key: string, requestId: string | null) {
  await end(ctx, "offer", offerId, key, requestId);
}

export async function endVendorBundle(ctx: VendorContext, bundleId: string, key: string, requestId: string | null) {
  await end(ctx, "bundle", bundleId, key, requestId);
}

export type VendorPromotions = { offers: VendorOfferView[]; bundles: VendorBundleView[] };

export async function listVendorPromotions(ctx: VendorContext): Promise<VendorPromotions> {
  const sellerId = ctx.sellerId;
  const at = now();
  const [offers, bundles] = await Promise.all([
    db().offer.findMany({ where: { product: { sellerId }, endedAt: null, endsAt: { gt: at } },
      select: offerSelect, orderBy: { startsAt: "asc" } }),
    db().bundle.findMany({ where: { sellerId, endedAt: null, OR: [{ endsAt: null }, { endsAt: { gt: at } }] },
      select: bundleSelect, orderBy: { startsAt: "asc" } }),
  ]);
  return { offers: offers.map(offerView), bundles: bundles.map(bundleView) };
}

export async function promotionProducts(ctx: VendorContext) {
  const rows = await db().product.findMany({
    where: { sellerId: ctx.sellerId, moderationState: "APPROVED", publishState: { not: "ARCHIVED" }, variants: { some: { isActive: true } } },
    select: { id: true, title: true, variants: { where: { isActive: true }, select: { priceRwf: true } } },
    orderBy: { title: "asc" },
  });
  return rows.map(({ id, title, variants }) => ({ id, title, prices: variants.map(v => toRwf(v.priceRwf)) }));
}
