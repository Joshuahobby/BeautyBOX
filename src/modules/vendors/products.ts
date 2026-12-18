import "server-only";
import { randomInt } from "node:crypto";
import { Prisma, type ProductModerationState } from "@/generated/prisma/client";
import { productCodeFrom, productLinkFrom } from "@/lib/vendor-product-form";
import { audit, SYSTEM_ACTOR } from "@/modules/audit/audit";
import { shopStandings, type WaitingFor } from "@/modules/catalog/admin";
import { staffMediaUrl } from "@/modules/catalog/media";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { applyLotDelta } from "@/modules/inventory/stock";
import { enqueuePublicSyncBatch } from "@/modules/media/publication";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { toRwf } from "@/modules/shared/money";
import { DomainError, notFound } from "@/modules/shared/errors";
import { autoApproveTrusted, completeApproval, photoFollowUp, type ApprovalFollowUp } from "@/modules/staff/moderation";
import { db, isUniqueViolation, transaction, type Tx } from "@/server/db";
import type { ComposerDraft, SubmitVendorProduct, UpdateVendorProduct } from "@/server/http/vendor-schemas";
import { lockProductWriter, type VendorContext } from "./identity";
import { ensureVendorLot, vendorLocation } from "./stock";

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

async function requireCategory(tx: Tx, id: string) {
  const category = await tx.category.findFirst({ where: { id, isPublished: true }, select: { id: true } });
  if (!category) throw new DomainError("VALIDATION_ERROR", "Choose an available category.");
}

const attachedPhoto = () => new DomainError("CONFLICT", "A photo is already attached to a product.");

async function ownPhotos(tx: Tx, ctx: VendorContext, ids: string[], currentProductId?: string) {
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
  const attached = await tx.productMedia.findFirst({
    where: { storageKey: { in: photos.map(p => p.storageKey) }, ...(currentProductId && { productId: { not: currentProductId } }) },
    select: { id: true },
  });
  if (attached) throw attachedPhoto();
  return photos;
}

/** A product photo is stored at products/<uploadId>.webp. */
const uploadIdOf = (storageKey: string) => storageKey.slice("products/".length, -".webp".length);

async function photoEdits(tx: Tx, ctx: VendorContext, productId: string, ids: string[]) {
  const photos = await ownPhotos(tx, ctx, ids, productId);
  const existing = await tx.productMedia.findMany({
    where: { productId, OR: [{ reviewState: { not: "REJECTED" } }, { storageKey: { in: photos.map(p => p.storageKey) } }] },
    select: { id: true, storageKey: true, sortOrder: true, reviewState: true },
  });
  const removed = existing.filter(row => row.reviewState !== "REJECTED" && !photos.some(p => p.storageKey === row.storageKey));
  const added = [];
  const moved = [];
  for (const [sortOrder, photo] of photos.entries()) {
    const row = existing.find(m => m.storageKey === photo.storageKey);
    if (!row || row.reviewState === "REJECTED") added.push({ ...photo, sortOrder, previousId: row?.id });
    else if (row.sortOrder !== sortOrder) moved.push({ id: row.id, sortOrder });
  }
  return { removed, added, moved };
}

async function applyPhotoEdits(tx: Tx, productId: string, title: string, edits: Awaited<ReturnType<typeof photoEdits>>) {
  // As in the staff catalogue, keep removed rows for history and for the product sync batch.
  if (edits.removed.length) {
    await tx.productMedia.updateMany({
      where: { productId, id: { in: edits.removed.map(row => row.id) } }, data: { reviewState: "REJECTED" },
    });
  }
  for (const { id, sortOrder } of edits.moved) {
    await tx.productMedia.update({ where: { id, productId }, data: { sortOrder } });
  }
  for (const { previousId, ...photo } of edits.added) {
    if (previousId) {
      await tx.productMedia.update({ where: { id: previousId, productId }, data: { sortOrder: photo.sortOrder, reviewState: "PENDING" } });
      continue;
    }
    try {
      await tx.productMedia.create({ data: { ...photo, productId, alt: photo.alt || title, reviewState: "PENDING" } });
    } catch (error) {
      if (isUniqueViolation(error, "storage_key")) throw attachedPhoto();
      throw error;
    }
  }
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
    await lockProductWriter(tx, ctx);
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

type Submitted = { productId: string; moderationState: "PENDING_REVIEW" | "APPROVED"; followUp: ApprovalFollowUp | null };

async function createListing(tx: Tx, ctx: VendorContext, input: SubmitVendorProduct, key: string, requestId: string | null): Promise<Submitted> {
  const seller = await lockProductWriter(tx, ctx);
  const claim = await claimIdempotencyKey(tx, {
    scope: `vendor:${ctx.sellerId}:${ctx.membershipId}:product-submit`, key, requestHash: requestHash("submitVendorProduct", input),
  });
  if (claim.kind === "REPLAY") {
    // Later moderation can change the row. Replay the decision this submission got.
    const [productId, state] = claim.resourceId.split(":");
    return { productId: productId!, moderationState: state === "APPROVED" ? "APPROVED" as const : "PENDING_REVIEW" as const, followUp: null };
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
    // The lot exists from the start so the stock control works; a listing with no stock records no
    // empty receipt (D2).
    const lotId = await ensureVendorLot(tx, ctx, variant.id);
    if (option.stock > 0) {
      await applyLotDelta(tx, lotId, { onHand: option.stock, reserved: 0, committed: 0 },
        { type: "RECEIPT", actor: actor(ctx), reason: "Seller stock update" });
    }
  }
  await audit(tx, { actor: actor(ctx), entityType: "product", entityId: product.id, action: "VENDOR_PRODUCT_SUBMITTED",
    after: { moderationState: submitted, variants: options.length, photos: photos.length }, requestId });
  // A Trusted shop's product is approved by the system, with its own audit row (DR-165).
  const followUp = seller.trusted ? await autoApproveTrusted(tx, product.id, requestId) : null;
  const moderationState = seller.trusted ? "APPROVED" as const : submitted;
  await completeIdempotencyKey(tx, claim.recordId, {
    resourceType: "product-submit", resourceId: `${product.id}:${moderationState}`, responseStatus: 201,
  });
  return { productId: product.id, moderationState, followUp };
}

export async function submitVendorProduct(
  ctx: VendorContext, input: SubmitVendorProduct, key: string, requestId: string | null,
): Promise<{ productId: string; moderationState: "PENDING_REVIEW" | "APPROVED" }> {
  // PostgreSQL aborts a transaction on a unique violation. Retry the whole command,
  // including its idempotency claim, only for the two generated identifiers.
  for (let attempt = 0; ; attempt++) {
    let submitted: Submitted;
    try {
      submitted = await transaction(tx => createListing(tx, ctx, input, key, requestId));
    } catch (error) {
      if (isUniqueViolation(error, "storage_key")) throw attachedPhoto();
      if (!isUniqueViolation(error, "slug") && !isUniqueViolation(error, "sku")) throw error;
      if (attempt >= 4) throw new DomainError("CONFLICT", "Could not generate a product code. Try again.");
      continue;
    }
    // A Trusted shop's approved listing goes live once its photos are public (DR-041).
    const { followUp, ...receipt } = submitted;
    await completeApproval(followUp, SYSTEM_ACTOR, requestId);
    return receipt;
  }
}

export async function updateVendorProduct(
  ctx: VendorContext, productId: string, input: UpdateVendorProduct, key: string, requestId: string | null,
): Promise<{ moderationState: ProductModerationState; reReview: boolean }> {
  let followUp = null as ApprovalFollowUp | null;
  const result = await transaction(async tx => {
    followUp = null;
    const writer = await lockProductWriter(tx, ctx);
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
    const prices: { id: string; priceRwf: bigint; beforeRwf: bigint }[] = [];
    for (const { id, priceRwf } of input.variants ?? []) {
      const variant = await tx.variant.findFirst({ where: { id, productId, isActive: true }, select: { priceRwf: true } });
      if (!variant) throw notFound();
      if (variant.priceRwf !== BigInt(priceRwf)) prices.push({ id, priceRwf: BigInt(priceRwf), beforeRwf: variant.priceRwf });
    }
    const photos = input.photoUploadIds ? await photoEdits(tx, ctx, productId, input.photoUploadIds) : null;
    const photosChanged = !!photos && (photos.added.length > 0 || photos.removed.length > 0);
    const changed = textFieldsChanged(before, text) || photosChanged;
    // Once staff send a product back, only staff can approve it again, even for a Trusted shop.
    const approvedEdit = changed && before.moderationState === "APPROVED";
    const resubmission = (changed || prices.length > 0 || !!photos?.moved.length) && before.moderationState === "REJECTED";
    const autoApprove = approvedEdit && writer.trusted;
    const reReview = resubmission || (approvedEdit && !writer.trusted);
    const moderationState = reReview ? "PENDING_REVIEW" : before.moderationState;
    const updated = await tx.product.updateMany({
      where: { ...where, version: before.version, moderationState: before.moderationState, publishState: before.publishState },
      data: {
        ...text, version: { increment: 1 },
        ...(changed && { contentVersion: { increment: 1 }, contentReviewedAt: null, contentReviewedBy: null }),
        ...(photosChanged && { imageRightsConfirmedAt: null, imageRightsConfirmedBy: null }),
        ...((approvedEdit || resubmission) && { moderationSubmittedAt: now() }),
        ...(reReview && { publishState: "DRAFT", publishedAt: null, moderationState,
          moderationNote: null, moderatedAt: null, moderatedByStaffId: null, moderationChecks: Prisma.DbNull }),
      },
    });
    if (!updated.count) throw stale();
    if (photos) await applyPhotoEdits(tx, productId, text.title, photos);
    for (const { id, priceRwf } of prices) {
      await tx.variant.update({ where: { id, productId }, data: {
        priceRwf, priceVersion: { increment: 1 }, version: { increment: 1 },
      } });
    }
    if (autoApprove) followUp = await autoApproveTrusted(tx, productId, requestId);
    // An approved product's photos can be public even while it is a draft (productPhotoAccess). A
    // product staff sent back has no public photos, but a resubmission with new or removed photos still
    // queues the check, so a photo approved earlier and now removed is taken down (resubmission &&
    // photosChanged); a removal on any product does the same.
    else if (approvedEdit || (resubmission && photosChanged) || photos?.removed.length) {
      await enqueuePublicSyncBatch(tx, { kind: "PRODUCT", productId }, "VENDOR_PRODUCT_EDIT");
      followUp = await photoFollowUp(tx, productId);
    }
    // The prices and photos the seller changed, before and after (T2, T4b).
    const changes = {
      ...(prices.length > 0 && { prices: prices.map(({ id, priceRwf }) => ({ variantId: id, priceRwf: toRwf(priceRwf) })) }),
      ...(!!photos?.added.length && { photosAdded: photos.added.map(photo => uploadIdOf(photo.storageKey)) }),
      ...(!!photos?.removed.length && { photosRemoved: photos.removed.map(photo => uploadIdOf(photo.storageKey)) }),
    };
    await audit(tx, { actor: actor(ctx), entityType: "product", entityId: productId, action: "VENDOR_PRODUCT_UPDATED",
      before: {
        moderationState: before.moderationState, version: before.version,
        ...(prices.length > 0 && { prices: prices.map(({ id, beforeRwf }) => ({ variantId: id, priceRwf: toRwf(beforeRwf) })) }),
      },
      after: { moderationState, reReview, version: before.version + 1, ...changes }, requestId });
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "product-edit", resourceId: `${productId}:${moderationState}:${reReview}`, responseStatus: 200,
    });
    return { moderationState, reReview };
  });
  // Public copies follow the edit at once; the queued batch job is the durable backstop.
  await completeApproval(followUp, SYSTEM_ACTOR, requestId);
  return result;
}

const selectProduct = {
  id: true, slug: true, title: true, description: true, brand: true, categoryId: true, optionLabel: true,
  version: true, moderationState: true, moderationNote: true, publishState: true, publishedAt: true,
  media: { where: { reviewState: { not: "REJECTED" } }, orderBy: { sortOrder: "asc" },
    select: { id: true, alt: true, storageKey: true, reviewState: true } },
  variants: {
    where: { isActive: true }, orderBy: { sortOrder: "asc" },
    select: {
      id: true, attributes: true, sku: true, priceRwf: true, version: true,
      lots: { where: { isActive: true, isVendorManaged: true, location: vendorLocation },
        select: { quantityOnHand: true, reservedQty: true, committedQty: true, version: true } },
    },
  },
} satisfies Prisma.ProductSelect;

type SelectedProduct = Prisma.ProductGetPayload<{ select: typeof selectProduct }>;

/**
 * waitingFor (R16): what an approved product that is not in the shop yet waits for, so the seller
 * knows it is not live (STOCK, PHOTOS or OTHER); null otherwise, including for a product staff took
 * out of the shop.
 */
function view({ publishedAt: _publishedAt, ...product }: SelectedProduct, waitingFor: WaitingFor | null) {
  return {
    ...product,
    waitingFor,
    // Finalization stores a product upload at products/<upload id>.webp.
    media: product.media.map(({ storageKey, ...photo }) => ({
      ...photo, uploadId: uploadIdOf(storageKey), url: staffMediaUrl(storageKey),
    })),
    variants: product.variants.map(({ lots, ...v }) => ({
      ...v, priceRwf: Number(v.priceRwf), stock: lots[0]?.quantityOnHand ?? 0,
      reserved: lots[0]?.reservedQty ?? 0, committed: lots[0]?.committedQty ?? 0, lotVersion: lots[0]?.version ?? null,
    })),
  };
}

export type VendorProductView = ReturnType<typeof view>;

async function views(products: SelectedProduct[]): Promise<VendorProductView[]> {
  const standings = await shopStandings(db(), products);
  return products.map((product) => {
    const standing = standings.get(product.id)!;
    return view(product, standing.shopStatus === "WAITING" ? standing.waitingFor : null);
  });
}
export type VendorProductPage = { items: VendorProductView[]; nextCursor: string | null; commissionBps: number };

export async function getVendorProduct(ctx: VendorContext, productId: string): Promise<VendorProductView> {
  const product = await db().product.findFirst({ where: { id: productId, sellerId: ctx.sellerId }, select: selectProduct });
  if (!product) throw notFound();
  return (await views([product]))[0]!;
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

/** True when an ADMIN marked this shop Trusted. Server only. */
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
  const items = await views(rows.slice(0, limit));
  return { items, nextCursor: rows.length > limit ? items[limit - 1]!.id : null, commissionBps: await vendorCommissionBps(ctx) };
}
