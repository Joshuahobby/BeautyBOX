import "server-only";
import { randomInt } from "node:crypto";
import { Prisma, type ProductModerationState } from "@/generated/prisma/client";
import { productCodeFrom, productLinkFrom } from "@/lib/vendor-product-form";
import { audit } from "@/modules/audit/audit";
import { staffMediaUrl } from "@/modules/catalog/media";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { applyLotDelta } from "@/modules/inventory/stock";
import { enqueuePublicSyncBatch } from "@/modules/media/publication";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { autoApproveTrusted } from "@/modules/staff/moderation";
import { db, isUniqueViolation, transaction, type Tx } from "@/server/db";
import type { ComposerDraft, SubmitVendorProduct, UpdateVendorProduct } from "@/server/http/vendor-schemas";
import type { VendorContext } from "./identity";
import { ensureVendorLot } from "./stock";

export type { ComposerDraft, SubmitVendorProduct, UpdateVendorProduct };
export type ProductText = Pick<SubmitVendorProduct, "title" | "brand" | "description" | "categoryId">;
export function textFieldsChanged(before: ProductText, after: ProductText): boolean {
  return before.title !== after.title || before.brand !== after.brand ||
    before.description !== after.description || before.categoryId !== after.categoryId;
}

const actor = (ctx: VendorContext) => ({ type: "VENDOR" as const, id: ctx.membershipId });
const stale = () => new DomainError("VERSION_CONFLICT", "This product changed. Reload and try again.");
const draftOwner = (ctx: VendorContext) => ({ sellerId: ctx.sellerId, membershipId: ctx.membershipId });
const suffix = () => randomInt(36 ** 4).toString(36).padStart(4, "0");

// Recheck approval and credentials under lock. The membership also serializes first
// saves, when there is no active draft yet, with submissions from other tabs.
async function lockWriter(tx: Tx, ctx: VendorContext) {
  const [writer] = await tx.$queryRaw<{ slug: string | null; trusted: boolean }[]>`
    SELECT s.slug, s.trusted_auto_publish AS trusted FROM commerce.sellers s JOIN commerce.seller_memberships m ON m.seller_id = s.id
    WHERE s.id = ${ctx.sellerId}::uuid AND s.type = 'THIRD_PARTY' AND s.status = 'APPROVED' AND s.is_active
      AND m.id = ${ctx.membershipId}::uuid AND m.auth_user_id = ${ctx.authUserId}::uuid
      AND m.is_active AND m.credential_epoch = ${ctx.credentialEpoch} AND m.mfa_state <> 'RECOVERY_PENDING'
    FOR SHARE OF s FOR UPDATE OF m`;
  if (!writer || ctx.sellerStatus !== "APPROVED") throw new DomainError("FORBIDDEN", "Your shop needs approval to add products.");
  return writer;
}

async function requireCategory(tx: Tx, id: string) {
  const category = await tx.category.findFirst({ where: { id, isPublished: true }, select: { id: true } });
  if (!category) throw new DomainError("VALIDATION_ERROR", "Choose an available category.");
}

async function ownPhotos(tx: Tx, ctx: VendorContext, ids: string[]) {
  if (!ids.length) return [];
  const uploads = await tx.mediaUpload.findMany({
    where: { id: { in: ids }, sellerId: ctx.sellerId, state: "FINALIZED", purpose: "PRODUCT_PHOTO" },
    select: { id: true, storageKey: true, width: true, height: true, alt: true },
  });
  const photos = ids.map(id => {
    const upload = uploads.find(u => u.id === id);
    if (!upload?.storageKey || !upload.width || !upload.height) throw notFound();
    return { storageKey: upload.storageKey, width: upload.width, height: upload.height, alt: upload.alt };
  });
  if (await tx.productMedia.findFirst({ where: { storageKey: { in: photos.map(p => p.storageKey) } }, select: { id: true } })) {
    throw new DomainError("CONFLICT", "A photo is already attached to a product.");
  }
  return photos;
}

export async function getVendorProductDraft(ctx: VendorContext, id?: string) {
  const draft = await db().vendorProductDraft.findFirst({
    where: { ...draftOwner(ctx), submittedAt: null, id }, select: { id: true, version: true, payload: true },
  });
  if (!draft && id) throw notFound();
  return draft ? { ...draft, payload: draft.payload as ComposerDraft } : null;
}

export async function saveVendorProductDraft(
  ctx: VendorContext, input: { expectedVersion: number | null; payload: ComposerDraft }, requestId: string | null,
): Promise<{ id: string; version: number }> {
  return transaction(async tx => {
    await lockWriter(tx, ctx);
    const owner = draftOwner(ctx);
    const active = await tx.vendorProductDraft.findFirst({ where: { ...owner, submittedAt: null }, select: { id: true, version: true } });
    if ((active?.version ?? null) !== input.expectedVersion) throw stale();
    const payload = input.payload;
    const [size] = await tx.$queryRaw<{ bytes: number }[]>`SELECT pg_column_size(${JSON.stringify(payload)}::jsonb) AS bytes`;
    if (size!.bytes > 32768) throw new DomainError("VALIDATION_ERROR", "Shorten the product details before saving.");
    await ownPhotos(tx, ctx, payload.photoUploadIds ?? []);
    // Versions never repeat for this membership, even after a draft has been submitted.
    const last = active ?? await tx.vendorProductDraft.findFirst({ where: owner, orderBy: { version: "desc" }, select: { version: true } });
    const version = (last?.version ?? 0) + 1;
    const draft = active
      ? await tx.vendorProductDraft.update({ where: { id: active.id }, data: { payload, version } })
      : await tx.vendorProductDraft.create({ data: { ...owner, payload, version } });
    await audit(tx, { actor: actor(ctx), entityType: "vendor_product_draft", entityId: draft.id,
      action: "VENDOR_PRODUCT_DRAFT_SAVED", after: { version }, requestId });
    return { id: draft.id, version };
  });
}

async function createListing(tx: Tx, ctx: VendorContext, input: SubmitVendorProduct, key: string, requestId: string | null) {
  const seller = await lockWriter(tx, ctx);
  const claim = await claimIdempotencyKey(tx, {
    scope: `vendor:${ctx.sellerId}:${ctx.membershipId}:product-submit`, key, requestHash: requestHash("submitVendorProduct", input),
  });
  if (claim.kind === "REPLAY") {
    // Later moderation can change the row. Replay the decision this submission got.
    const [productId, state] = claim.resourceId.split(":");
    return { productId: productId!, moderationState: state === "APPROVED" ? "APPROVED" as const : "PENDING_REVIEW" as const };
  }
  const submitted = "PENDING_REVIEW" as const;
  const at = now();
  if (input.draftId) {
    const draft = await tx.vendorProductDraft.findFirst({ where: { ...draftOwner(ctx), id: input.draftId } });
    if (!draft) throw notFound();
    if (draft.submittedAt || draft.version !== input.expectedVersion) throw stale();
    await tx.vendorProductDraft.update({ where: { id: draft.id }, data: { submittedAt: at } });
  }
  await requireCategory(tx, input.categoryId);
  const photos = await ownPhotos(tx, ctx, input.photoUploadIds);
  const product = await tx.product.create({ data: {
    sellerId: ctx.sellerId, createdByMembershipId: ctx.membershipId, slug: productLinkFrom(input.title, suffix()),
    title: input.title, categoryId: input.categoryId, brand: input.brand, description: input.description,
    optionLabel: input.optionLabel, dataOrigin: "VERIFIED", publishState: "DRAFT", moderationState: submitted, moderationSubmittedAt: at,
    media: { create: photos.map((photo, sortOrder) => ({ ...photo, alt: photo.alt || input.title, sortOrder })) },
  } });
  const options = input.variants ?? [{ name: "Single item", priceRwf: input.priceRwf!, stock: input.stock! }];
  for (const [sortOrder, option] of options.entries()) {
    const variant = await tx.variant.create({ data: {
      productId: product.id, sku: productCodeFrom(seller.slug ?? "", suffix()), sortOrder,
      attributes: { [input.optionLabel?.toLowerCase() ?? "option"]: option.name }, priceRwf: BigInt(option.priceRwf),
    } });
    const lotId = await ensureVendorLot(tx, ctx, variant.id);
    await applyLotDelta(tx, lotId, { onHand: option.stock, reserved: 0, committed: 0 },
      { type: "RECEIPT", actor: actor(ctx), reason: "Seller stock update" });
  }
  await audit(tx, { actor: actor(ctx), entityType: "product", entityId: product.id, action: "VENDOR_PRODUCT_SUBMITTED",
    after: { moderationState: submitted, variants: options.length, photos: photos.length }, requestId });
  // A Trusted shop's product is approved by the system, with its own audit row (DR-165).
  if (seller.trusted) await autoApproveTrusted(tx, product.id, requestId);
  const moderationState = seller.trusted ? "APPROVED" as const : submitted;
  await completeIdempotencyKey(tx, claim.recordId, {
    resourceType: "product-submit", resourceId: `${product.id}:${moderationState}`, responseStatus: 201,
  });
  return { productId: product.id, moderationState };
}

export async function submitVendorProduct(
  ctx: VendorContext, input: SubmitVendorProduct, key: string, requestId: string | null,
): Promise<{ productId: string; moderationState: "PENDING_REVIEW" | "APPROVED" }> {
  // PostgreSQL aborts a transaction on a unique violation. Retry the whole command,
  // including its idempotency claim, only for the two generated identifiers.
  for (let attempt = 0; ; attempt++) {
    try {
      return await transaction(tx => createListing(tx, ctx, input, key, requestId));
    } catch (error) {
      if (isUniqueViolation(error, "storage_key")) throw new DomainError("CONFLICT", "A photo is already attached to a product.");
      if (!isUniqueViolation(error, "slug") && !isUniqueViolation(error, "sku")) throw error;
      if (attempt >= 4) throw new DomainError("CONFLICT", "Could not generate a product code. Try again.");
    }
  }
}

export async function updateVendorProduct(
  ctx: VendorContext, productId: string, input: UpdateVendorProduct, key: string, requestId: string | null,
): Promise<{ moderationState: ProductModerationState; reReview: boolean }> {
  return transaction(async tx => {
    const writer = await lockWriter(tx, ctx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `vendor:${ctx.sellerId}:${ctx.membershipId}:product-edit`, key,
      requestHash: requestHash("updateVendorProduct", { productId, input }),
    });
    if (claim.kind === "REPLAY") {
      // Later moderation can change the row. Replay the original decision.
      const [, state, review] = claim.resourceId.split(":");
      return { moderationState: state as ProductModerationState, reReview: review === "true" };
    }
    const where = { id: productId, sellerId: ctx.sellerId };
    const before = await tx.product.findFirst({ where });
    if (!before) throw notFound();
    if (before.version !== input.expectedVersion) throw stale();
    if (before.publishState === "ARCHIVED" || before.moderationState === "SUSPENDED") {
      throw new DomainError("ACTION_NOT_ALLOWED", "This product cannot be edited.");
    }
    const text = {
      title: input.title ?? before.title, brand: input.brand ?? before.brand,
      categoryId: input.categoryId ?? before.categoryId, description: input.description ?? before.description,
    };
    if (text.categoryId !== before.categoryId) await requireCategory(tx, text.categoryId);
    const prices: { id: string; priceRwf: bigint }[] = [];
    for (const { id, priceRwf } of input.variants ?? []) {
      const variant = await tx.variant.findFirst({ where: { id, productId, isActive: true }, select: { priceRwf: true } });
      if (!variant) throw notFound();
      if (variant.priceRwf !== BigInt(priceRwf)) prices.push({ id, priceRwf: BigInt(priceRwf) });
    }
    const changed = textFieldsChanged(before, text);
    // Back to review: a text change to an approved product, or any change to a product BeautyBOX
    // sent back (its resubmission). A Trusted shop's goes through the system approval instead. A
    // paused (SUSPENDED) product was refused above and stays paused until staff act.
    const toReview = (changed && before.moderationState === "APPROVED") ||
      ((changed || prices.length > 0) && before.moderationState === "REJECTED");
    const trusted = toReview && writer.trusted;
    const reReview = toReview && !trusted;
    const moderationState = trusted ? "APPROVED" : reReview ? "PENDING_REVIEW" : before.moderationState;
    const updated = await tx.product.updateMany({
      where: { ...where, version: before.version, moderationState: before.moderationState, publishState: before.publishState },
      data: {
        ...text, version: { increment: 1 },
        ...(changed && { contentVersion: { increment: 1 }, contentReviewedAt: null, contentReviewedBy: null }),
        ...(toReview && { moderationSubmittedAt: now() }),
        ...(reReview && { publishState: "DRAFT", publishedAt: null, moderationState,
          moderationNote: null, moderatedAt: null, moderatedByStaffId: null, moderationChecks: Prisma.DbNull }),
      },
    });
    if (!updated.count) throw stale();
    for (const { id, priceRwf } of prices) {
      await tx.variant.update({ where: { id, productId }, data: {
        priceRwf, priceVersion: { increment: 1 }, version: { increment: 1 },
      } });
    }
    if (trusted) await autoApproveTrusted(tx, productId, requestId);
    // An approved product's photos can be public even while it is a draft (productPhotoAccess).
    else if (reReview && before.moderationState === "APPROVED") {
      await enqueuePublicSyncBatch(tx, { kind: "PRODUCT", productId }, "VENDOR_PRODUCT_EDIT");
    }
    await audit(tx, { actor: actor(ctx), entityType: "product", entityId: productId, action: "VENDOR_PRODUCT_UPDATED",
      before: { moderationState: before.moderationState, version: before.version },
      after: { moderationState, reReview, version: before.version + 1 }, requestId });
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "product-edit", resourceId: `${productId}:${moderationState}:${reReview}`, responseStatus: 200,
    });
    return { moderationState, reReview };
  });
}

const selectProduct = {
  id: true, slug: true, title: true, description: true, brand: true, categoryId: true, optionLabel: true,
  version: true, moderationState: true, moderationNote: true, publishState: true,
  media: { orderBy: { sortOrder: "asc" }, select: { id: true, alt: true, storageKey: true, reviewState: true } },
  variants: {
    where: { isActive: true }, orderBy: { sortOrder: "asc" },
    select: {
      id: true, attributes: true, sku: true, priceRwf: true, version: true,
      lots: { where: { isActive: true, isVendorManaged: true, location: { isActive: true } },
        select: { quantityOnHand: true, reservedQty: true, committedQty: true, version: true } },
    },
  },
} satisfies Prisma.ProductSelect;

function view(product: Prisma.ProductGetPayload<{ select: typeof selectProduct }>) {
  return {
    ...product,
    media: product.media.map(({ storageKey, ...photo }) => ({ ...photo, url: staffMediaUrl(storageKey) })),
    variants: product.variants.map(({ lots, ...v }) => ({
      ...v, priceRwf: Number(v.priceRwf), stock: lots[0]?.quantityOnHand ?? 0,
      reserved: lots[0]?.reservedQty ?? 0, committed: lots[0]?.committedQty ?? 0, lotVersion: lots[0]?.version ?? null,
    })),
  };
}

export type VendorProductView = ReturnType<typeof view>;
export type VendorProductPage = { items: VendorProductView[]; nextCursor: string | null; commissionBps: number };

export async function getVendorProduct(ctx: VendorContext, productId: string): Promise<VendorProductView> {
  const product = await db().product.findFirst({ where: { id: productId, sellerId: ctx.sellerId }, select: selectProduct });
  if (!product) throw notFound();
  return view(product);
}

/** The categories a seller may choose, in shop order. The same rule as submission (requireCategory). */
export async function listVendorCategories(): Promise<{ id: string; title: string }[]> {
  return db().category.findMany({
    where: { isPublished: true }, orderBy: [{ sortOrder: "asc" }, { title: "asc" }], select: { id: true, title: true },
  });
}

/**
 * Previews of the composer's finished photos, in the order given, for the draft restored on a new
 * page. Only this shop's own finalized product photos are returned; any other id is left out.
 */
export async function vendorPhotoPreviews(ctx: VendorContext, uploadIds: string[]): Promise<{ uploadId: string; url: string }[]> {
  if (!uploadIds.length) return [];
  const uploads = await db().mediaUpload.findMany({
    where: { id: { in: uploadIds }, sellerId: ctx.sellerId, state: "FINALIZED", purpose: "PRODUCT_PHOTO" },
    select: { id: true, storageKey: true },
  });
  return uploadIds.flatMap((uploadId) => {
    const upload = uploads.find((u) => u.id === uploadId);
    return upload?.storageKey ? [{ uploadId, url: staffMediaUrl(upload.storageKey) }] : [];
  });
}

/** True when an ADMIN marked this shop Trusted: its products are approved by the system. Server only. */
export async function vendorIsTrusted(ctx: VendorContext): Promise<boolean> {
  const seller = await db().seller.findUniqueOrThrow({ where: { id: ctx.sellerId }, select: { trustedAutoPublish: true } });
  return seller.trustedAutoPublish;
}

export async function vendorCommissionBps(ctx: VendorContext) {
  const seller = await db().seller.findUniqueOrThrow({ where: { id: ctx.sellerId }, select: { commissionBpsOverride: true } });
  return seller.commissionBpsOverride ?? (await currentSettings()).defaultCommissionBps;
}

export async function listVendorProducts(ctx: VendorContext, cursor?: string): Promise<VendorProductPage> {
  const sellerId = ctx.sellerId;
  const limit = 20;
  const anchor = cursor ? await db().product.findFirst({ where: { id: cursor, sellerId }, select: { createdAt: true } }) : null;
  if (cursor && !anchor) throw notFound();
  const rows = await db().product.findMany({
    where: { sellerId, ...(anchor && { OR: [
      { createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: cursor } },
    ] }) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit + 1, select: selectProduct,
  });
  const items = rows.slice(0, limit).map(view);
  return { items, nextCursor: rows.length > limit ? items[limit - 1]!.id : null, commissionBps: await vendorCommissionBps(ctx) };
}
