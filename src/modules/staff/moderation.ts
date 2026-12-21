import "server-only";
import type { Prisma, ProductModerationState } from "@/generated/prisma/client";
import { audit, SYSTEM_ACTOR, type Actor } from "@/modules/audit/audit";
import {
  loadStaffProduct, publishApprovedDraft, shopStandings, type PublicationError, type ShopStanding,
} from "@/modules/catalog/admin";
import { staffMediaUrl } from "@/modules/catalog/media";
import {
  FDA_CRITERIA_TEXT, flagTerms, MODERATION_CHECKS_VERSION, requiredChecks, MODERATION_NOTE_MAX, MODERATION_NOTE_TOO_LONG,
  type ModerationCheckId,
} from "@/modules/catalog/moderation-checks";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { enqueuePublicSyncBatch, ensurePublicCopies, syncPublicCopiesNow } from "@/modules/media/publication";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockSellers } from "@/modules/shared/locks";
import { hasSensitiveIdentifier, SENSITIVE_REASON_MESSAGE } from "@/modules/shared/sensitive-text";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { noticeAddress } from "@/modules/staff/vendors";
import { enqueueVendorNotification } from "@/modules/vendors/notifications";
import { db, transaction, type Tx } from "@/server/db";
import { logEvent } from "@/server/log";

// Staff → Moderation (Phase 2 M2c, spec §4.3.C): every third-party product is reviewed against the
// Rwanda FDA checks before shoppers can see it. Only roles with catalog.moderate (ADMIN, OPERATIONS)
// read or decide. The BeautyBOX seller's products, a malformed id and an unknown id all look like a
// missing item (404). A Trusted seller's submissions are approved by the system (autoApproveTrusted).

export type ModerationQueueState = "PENDING_REVIEW" | "APPROVED" | "REJECTED" | "SUSPENDED";
export type ModerationDecision = "APPROVE" | "REJECT" | "SUSPEND";

const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/** Which decisions a product in this state can take. An archived product takes none. */
const ALLOWED: Record<ProductModerationState, readonly ModerationDecision[]> = {
  NOT_REQUIRED: [],
  PENDING_REVIEW: ["APPROVE", "REJECT", "SUSPEND"],
  APPROVED: ["REJECT", "SUSPEND"],
  REJECTED: ["APPROVE", "SUSPEND"],
  SUSPENDED: ["APPROVE"],
};
const decisionsFor = (p: { moderationState: ProductModerationState; publishState: string }) =>
  p.publishState === "ARCHIVED" ? [] : ALLOWED[p.moderationState];

const RESULT_STATE = { APPROVE: "APPROVED", REJECT: "REJECTED", SUSPEND: "SUSPENDED" } as const;
const AUDIT_ACTION = { APPROVE: "PRODUCT_MODERATION_APPROVED", REJECT: "PRODUCT_MODERATION_REJECTED", SUSPEND: "PRODUCT_MODERATION_SUSPENDED" } as const;
const NOTICE = { APPROVE: "VENDOR_PRODUCT_APPROVED", REJECT: "VENDOR_PRODUCT_CHANGES_NEEDED", SUSPEND: "VENDOR_PRODUCT_SUSPENDED" } as const;
/** Publication checks an approval itself resolves: not shown to the reviewer as blockers. */
const RESOLVED_BY_APPROVAL: readonly PublicationError[] = ["MODERATION_REQUIRED", "CONTENT_NOT_REVIEWED", "IMAGE_RIGHTS_NOT_CONFIRMED"];

function requireModerator(staff: StaffIdentity) {
  if (!can(staff.role, "catalog.moderate")) throw new DomainError("FORBIDDEN", "Your role cannot moderate seller products.");
}

const thirdParty = (productId: string): Prisma.ProductWhereInput => ({ id: productId, seller: { type: "THIRD_PARTY" } });
const categorySlugs = (category: { slug: string; parent: { slug: string } | null }) =>
  [category.slug, ...(category.parent ? [category.parent.slug] : [])];
const optionName = (attributes: Prisma.JsonValue) =>
  attributes && typeof attributes === "object" && !Array.isArray(attributes) ? String(Object.values(attributes)[0] ?? "") : "";

// ---- Queue ---------------------------------------------------------------------------------------

export type ModerationSummary = ShopStanding & {
  productId: string;
  title: string;
  brand: string;
  sellerId: string;
  shopName: string;
  categoryTitle: string;
  moderationState: ProductModerationState;
  publishState: string;
  submittedAt: string | null;
  moderatedAt: string | null;
  photoCount: number;
  coverUrl: string | null;
  flaggedTerms: string[];
  version: number;
};
export type ModerationPage = { items: ModerationSummary[]; nextCursor: string | null };

/**
 * The products in one moderation state, archived ones left out (they take no decision). Waiting for
 * review: the one waiting longest first. Approved (R17), sent back and paused: the latest decision first.
 */
export async function moderationQueue(
  staff: StaffIdentity,
  query: { state?: ModerationQueueState; cursor?: string; limit?: number },
): Promise<ModerationPage> {
  requireModerator(staff);
  const limit = Math.min(Math.max(query.limit ?? 25, 1), 50);
  const state = query.state ?? "PENDING_REVIEW";
  const where: Prisma.ProductWhereInput = { moderationState: state, publishState: { not: "ARCHIVED" }, seller: { type: "THIRD_PARTY" } };
  const orderBy: Prisma.ProductOrderByWithRelationInput[] = state === "PENDING_REVIEW"
    ? [{ moderationSubmittedAt: { sort: "asc", nulls: "last" } }, { id: "asc" }]
    : [{ moderatedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }];
  // A cursor that no longer matches the filter starts again from the first page.
  const cursorValid = query.cursor && isUuid(query.cursor)
    ? (await db().product.count({ where: { AND: [where, { id: query.cursor }] } })) === 1
    : false;
  const rows = await db().product.findMany({
    where,
    orderBy,
    take: limit + 1,
    ...(cursorValid ? { cursor: { id: query.cursor! }, skip: 1 } : {}),
    include: {
      seller: { select: { name: true } },
      category: { select: { title: true } },
      media: { where: { reviewState: { not: "REJECTED" } }, orderBy: { sortOrder: "asc" }, select: { storageKey: true } },
    },
  });
  const shown = rows.slice(0, limit);
  const standings = await shopStandings(db(), shown);
  const items = shown.map((p) => ({
    productId: p.id,
    title: p.title,
    brand: p.brand,
    sellerId: p.sellerId,
    shopName: p.seller.name,
    categoryTitle: p.category.title,
    moderationState: p.moderationState,
    publishState: p.publishState,
    submittedAt: p.moderationSubmittedAt?.toISOString() ?? null,
    moderatedAt: p.moderatedAt?.toISOString() ?? null,
    photoCount: p.media.length,
    coverUrl: p.media[0] ? staffMediaUrl(p.media[0].storageKey) : null,
    flaggedTerms: flagTerms([p.title, p.brand, p.description].join("\n")),
    version: p.version,
    ...standings.get(p.id)!,
  }));
  return { items, nextCursor: rows.length > limit ? items[limit - 1]!.productId : null };
}

// ---- One product ---------------------------------------------------------------------------------

export type ModerationView = Awaited<ReturnType<typeof readModerationItem>>;

async function readModerationItem(productId: string) {
  const p = isUuid(productId)
    ? await db().product.findFirst({
        where: thirdParty(productId),
        include: {
          seller: { select: { id: true, name: true, slug: true, status: true, isPaused: true, trustedAutoPublish: true } },
          category: { select: { title: true, slug: true, parent: { select: { slug: true } } } },
          media: { where: { reviewState: { not: "REJECTED" } }, orderBy: { sortOrder: "asc" } },
          moderatedByStaff: { select: { displayName: true } },
        },
      })
    : null;
  if (!p) throw notFound();
  const staffView = await loadStaffProduct(db(), p.id);
  const standing = (await shopStandings(db(), [p])).get(p.id)!;
  const hasPhoto = p.media.length > 0;
  const lastChecks = p.moderationChecks as { version?: number; checks?: Record<string, boolean>; decidedBy?: string } | null;
  return {
    product: {
      id: p.id,
      title: p.title,
      brand: p.brand,
      description: p.description,
      slug: p.slug,
      categoryTitle: p.category.title,
      optionLabel: p.optionLabel,
      moderationState: p.moderationState,
      moderationNote: p.moderationNote,
      publishState: p.publishState,
      submittedAt: p.moderationSubmittedAt?.toISOString() ?? null,
      moderatedAt: p.moderatedAt?.toISOString() ?? null,
      moderatedBy: p.moderatedByStaff?.displayName ?? (lastChecks?.decidedBy === "SYSTEM" ? "System (trusted shop)" : null),
      lastChecks: lastChecks?.checks ?? null,
      version: p.version,
    },
    seller: {
      sellerId: p.seller.id,
      shopName: p.seller.name,
      slug: p.seller.slug,
      status: p.seller.status,
      isPaused: p.seller.isPaused,
      trustedAutoPublish: p.seller.trustedAutoPublish,
    },
    photos: p.media.map((m, index) => ({
      id: m.id, url: staffMediaUrl(m.storageKey), alt: m.alt || `Photo ${index + 1}`, reviewState: m.reviewState,
    })),
    variants: staffView.variants.filter((v) => v.isActive).map((v) => ({
      id: v.id, name: optionName(v.attributes), sku: v.sku, priceRwf: v.priceRwf, available: v.available,
    })),
    criteriaText: FDA_CRITERIA_TEXT,
    checksVersion: MODERATION_CHECKS_VERSION,
    checks: requiredChecks(categorySlugs(p.category)).map(({ id, label }) => ({ id, label })),
    flaggedTerms: flagTerms([p.title, p.brand, p.description].join("\n")),
    // What would still keep the product out of the shop after an approval.
    publicationErrors: staffView.publicationErrors.filter(
      (error) => !RESOLVED_BY_APPROVAL.includes(error) && !(error === "NO_APPROVED_PHOTO" && hasPhoto),
    ),
    decisions: [...decisionsFor(p)],
    ...standing,
  };
}

export async function moderationItem(staff: StaffIdentity, productId: string): Promise<ModerationView> {
  requireModerator(staff);
  return readModerationItem(productId);
}

// ---- Approval and publication --------------------------------------------------------------------

/** The most photos one request brings up to date itself; the queued batch job does the rest. */
const SYNC_NOW_LIMIT = 50;

/**
 * Approves the product's photos and says whether the product can now be published: a draft with
 * nothing else blocking publication. It is not published here. DR-041: publishing first makes every
 * approved photo public, and the public copies can only be made once this commit is visible, so
 * completeApproval publishes after the commit (or the queued batch job does, once storage answers).
 * Never unpublishes: a product that cannot go live yet stays as it is and the reviewer sees why.
 */
async function approvePhotos(tx: Tx, productId: string): Promise<boolean> {
  await tx.productMedia.updateMany({ where: { productId, reviewState: "PENDING" }, data: { reviewState: "APPROVED" } });
  const view = await loadStaffProduct(tx, productId);
  return view.publishState === "DRAFT" && view.publicationErrors.length === 0;
}

/** Product photos whose public copy may change, removed (REJECTED) ones included, for the sync right after the commit. */
async function photoKeys(tx: Tx, productId: string) {
  const media = await tx.productMedia.findMany({
    where: { productId }, select: { storageKey: true }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }], take: SYNC_NOW_LIMIT,
  });
  return media.map((m) => m.storageKey);
}

async function syncAfterCommit(storageKeys: string[]) {
  try {
    await syncPublicCopiesNow(storageKeys);
  } catch {
    // The queued batch job finishes whatever this does not.
    logEvent("warn", "moderation_public_sync_failed", {});
  }
}

/**
 * What a decision leaves for after its commit. `publishVersion` is set when an approval left a draft
 * that can go live: it is published at that version once its photos are public.
 */
export type ApprovalFollowUp = { productId: string; publishVersion: number | null; storageKeys: string[] };

/** For a product decision whose photos' public copies may change, right after its commit. */
export async function photoFollowUp(tx: Tx, productId: string): Promise<ApprovalFollowUp> {
  return { productId, publishVersion: null, storageKeys: await photoKeys(tx, productId) };
}

/**
 * Right after the commit of a moderation decision, in DR-041 order: the approved photos are made
 * public first, then the product is published. If storage fails, the product stays an approved draft
 * and the batch job queued with the decision publishes it once the photos are public. Then the
 * other photos (removed or no longer shown) are brought up to date, best effort.
 */
export async function completeApproval(followUp: ApprovalFollowUp | null, actor: Actor, requestId: string | null): Promise<void> {
  if (!followUp) return;
  if (followUp.publishVersion !== null) {
    try {
      await ensurePublicCopies(followUp.productId);
      await publishApprovedDraft(followUp.productId, followUp.publishVersion, actor, requestId);
    } catch {
      logEvent("warn", "moderation_publish_deferred", {});
    }
  }
  await syncAfterCommit(followUp.storageKeys);
}

/**
 * Only for a Trusted seller's new listing or edit to an approved product. Staff must review
 * resubmissions after rejection. The caller already versioned the product in this transaction,
 * so the system decision leaves the seller's version unchanged. The caller passes the result to
 * completeApproval after its commit.
 *
 * An edit keeps the product's place in the shop (R17): a live product stays live, and one that staff
 * took out of the shop (an approved draft with publishedAt kept) stays out. Only a product that has not
 * been in the shop since its approval, such as a new listing, is published.
 */
export async function autoApproveTrusted(tx: Tx, productId: string, requestId: string | null): Promise<ApprovalFollowUp> {
  const [row] = await tx.$queryRaw<{ trusted: boolean }[]>`
    SELECT s.trusted_auto_publish AS trusted FROM commerce.products p JOIN commerce.sellers s ON s.id = p.seller_id
    WHERE p.id = ${productId}::uuid AND s.type = 'THIRD_PARTY' FOR UPDATE OF p`;
  if (!row) throw notFound();
  if (!row.trusted) throw new DomainError("ACTION_NOT_ALLOWED", "This shop's products need a BeautyBOX review.");
  const before = await tx.product.findUniqueOrThrow({
    where: { id: productId }, select: { moderationState: true, publishState: true, publishedAt: true, version: true },
  });
  const at = now();
  await tx.product.update({
    where: { id: productId },
    data: {
      moderationState: "APPROVED", moderationNote: null, moderatedAt: at, moderatedByStaffId: null,
      moderationChecks: { version: MODERATION_CHECKS_VERSION, decidedBy: "SYSTEM", reason: "TRUSTED_SELLER" },
      contentReviewedAt: at, contentReviewedBy: null, imageRightsConfirmedAt: at, imageRightsConfirmedBy: null,
    },
  });
  const publishVersion = (await approvePhotos(tx, productId)) && before.publishedAt === null ? before.version : null;
  await enqueuePublicSyncBatch(tx, { kind: "PRODUCT", productId }, "TRUSTED_AUTO_APPROVE", publishVersion ?? undefined);
  await audit(tx, {
    actor: SYSTEM_ACTOR, entityType: "product", entityId: productId, action: "PRODUCT_MODERATION_AUTO_APPROVED",
    before: { moderationState: before.moderationState, publishState: before.publishState },
    after: {
      moderationState: "APPROVED", publishState: before.publishState, publishPending: publishVersion !== null,
      decidedBy: "SYSTEM", reason: "TRUSTED_SELLER", version: before.version,
    },
    requestId,
  });
  return { ...(await photoFollowUp(tx, productId)), publishVersion };
}

// ---- Staff decisions -----------------------------------------------------------------------------

export async function decideModeration(
  staff: StaffIdentity,
  productId: string,
  input: { expectedVersion: number; decision: ModerationDecision; checks: Partial<Record<string, boolean>>; note?: string; fdaConcern?: boolean },
  key: string,
  requestId: string | null,
): Promise<ModerationView & { sellerNotified: boolean }> {
  requireModerator(staff);
  if (!isUuid(productId)) throw notFound();
  if (input.decision === "SUSPEND" && typeof input.fdaConcern !== "boolean") {
    throw new DomainError("VALIDATION_ERROR", "Say whether this pause is for a Rwanda FDA reason.", {
      fieldErrors: [{ field: "fdaConcern", message: "Say whether this pause is for a Rwanda FDA reason." }],
    });
  }
  if (input.decision !== "SUSPEND" && input.fdaConcern !== undefined) {
    throw new DomainError("VALIDATION_ERROR", "Rwanda FDA pause flag applies only when pausing a product.", {
      fieldErrors: [{ field: "fdaConcern", message: "Only valid when pausing a product." }],
    });
  }
  const fdaConcern = input.decision === "SUSPEND" ? input.fdaConcern === true : false;
  const note = input.note?.trim() ?? "";
  if (input.decision !== "APPROVE" && !note) {
    throw new DomainError("VALIDATION_ERROR", "Tell the seller why.", { fieldErrors: [{ field: "note", message: "Write a note for the seller." }] });
  }
  if (note.length > MODERATION_NOTE_MAX) {
    throw new DomainError("VALIDATION_ERROR", MODERATION_NOTE_TOO_LONG, { fieldErrors: [{ field: "note", message: MODERATION_NOTE_TOO_LONG }] });
  }
  if (hasSensitiveIdentifier(note)) {
    throw new DomainError("VALIDATION_ERROR", SENSITIVE_REASON_MESSAGE, { fieldErrors: [{ field: "note", message: SENSITIVE_REASON_MESSAGE }] });
  }
  let followUp = null as ApprovalFollowUp | null;
  // D4: whether an e-mail to the seller was queued, so staff are not told the seller was told when not.
  let sellerNotified: boolean | null = null;
  await transaction(async (tx) => {
    followUp = null;
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:moderation:${productId}`, key,
      requestHash: requestHash("decideModeration", { productId, ...input }),
    });
    sellerNotified = null;
    if (claim.kind === "REPLAY") return;
    // An FDA pause changes the seller too: lock the seller before the product, the order the
    // vendor product writer takes (seller, then product), so the two cannot deadlock.
    if (fdaConcern) {
      const owner = await tx.product.findUnique({ where: { id: productId }, select: { sellerId: true } });
      if (!owner) throw notFound();
      await lockSellers(tx, [owner.sellerId]);
    }
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT p.id FROM commerce.products p JOIN commerce.sellers s ON s.id = p.seller_id
      WHERE p.id = ${productId}::uuid AND s.type = 'THIRD_PARTY' FOR UPDATE OF p`;
    if (!locked.length) throw notFound();
    const product = await tx.product.findUniqueOrThrow({
      where: { id: productId },
      include: { seller: { select: { id: true, contactEmail: true } }, category: { select: { slug: true, parent: { select: { slug: true } } } } },
    });
    if (product.version !== input.expectedVersion) {
      throw new DomainError("VERSION_CONFLICT", "This product changed since you opened it. Reload to review the latest version.");
    }
    if (!decisionsFor(product).includes(input.decision)) {
      throw new DomainError("ACTION_NOT_ALLOWED", "This decision is not available for this product now.");
    }
    const at = now();
    const nextVersion = product.version + 1;
    const review = { moderatedAt: at, moderatedByStaffId: staff.staffId, version: { increment: 1 } };
    let checks: Partial<Record<ModerationCheckId, boolean>> = {};
    let publishState: string;
    let publishVersion: number | null = null;
    if (input.decision === "APPROVE") {
      const required = requiredChecks(categorySlugs(product.category));
      const missing = required.filter((check) => input.checks[check.id] !== true);
      if (missing.length) {
        throw new DomainError("VALIDATION_ERROR", "Tick every check before approving.", {
          fieldErrors: missing.map((check) => ({ field: `checks.${check.id}`, message: "Confirm this check." })),
        });
      }
      checks = Object.fromEntries(required.map((check) => [check.id, true]));
      await tx.product.update({
        where: { id: productId },
        data: {
          ...review, moderationState: "APPROVED", moderationNote: note || null,
          moderationChecks: { version: MODERATION_CHECKS_VERSION, checks, decidedBy: "STAFF" },
          contentReviewedAt: at, contentReviewedBy: staff.staffId, imageRightsConfirmedAt: at, imageRightsConfirmedBy: staff.staffId,
          // A staff approval puts the product back on the way into the shop (R16): it goes live once
          // nothing blocks it, including when the seller adds stock later.
          publishedAt: null,
        },
      });
      // Still a draft at this commit: completeApproval publishes it once its photos are public.
      publishState = product.publishState;
      if (await approvePhotos(tx, productId)) publishVersion = nextVersion;
    } else {
      checks = Object.fromEntries(Object.entries(input.checks).filter(([, value]) => typeof value === "boolean")) as typeof checks;
      // Out of the shop in the same write: the database refuses a published product that is not approved.
      publishState = product.publishState === "PUBLISHED" ? "DRAFT" : product.publishState;
      await tx.product.update({
        where: { id: productId },
        data: {
          ...review, moderationState: RESULT_STATE[input.decision], moderationNote: note,
          moderationChecks: { version: MODERATION_CHECKS_VERSION, checks, decidedBy: "STAFF" },
          ...(product.publishState === "PUBLISHED" && { publishState: "DRAFT", publishedAt: null }),
        },
      });
    }
    await enqueuePublicSyncBatch(tx, { kind: "PRODUCT", productId }, `MODERATION_${input.decision}`, publishVersion ?? undefined);
    followUp = { ...(await photoFollowUp(tx, productId)), publishVersion };
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "product", entityId: productId, action: AUDIT_ACTION[input.decision],
      before: { moderationState: product.moderationState, publishState: product.publishState, version: product.version },
      after: {
        moderationState: RESULT_STATE[input.decision], publishState, publishPending: publishVersion !== null,
        version: nextVersion, checks, checksVersion: MODERATION_CHECKS_VERSION,
        ...(input.decision === "SUSPEND" ? { fdaConcern } : {}),
      },
      reason: note || null, requestId,
    });
    if (fdaConcern) {
      // Already locked above, before the product; this reads the locked row.
      const [lockedSeller] = await lockSellers(tx, [product.sellerId]);
      if (lockedSeller?.trustedAutoPublish) {
        await tx.seller.update({
          where: { id: lockedSeller.id },
          data: { trustedAutoPublish: false, version: { increment: 1 } },
        });
        await audit(tx, {
          actor: { type: "STAFF", id: staff.staffId },
          entityType: "seller",
          entityId: lockedSeller.id,
          action: "SELLER_AUTO_APPROVAL_REMOVED",
          before: {
            trustedAutoPublish: true,
            fastPayoutEnabled: lockedSeller.fastPayoutEnabled,
            version: lockedSeller.version,
          },
          after: {
            trustedAutoPublish: false,
            fastPayoutEnabled: lockedSeller.fastPayoutEnabled,
            version: lockedSeller.version + 1,
            productId,
          },
          reason: note,
          requestId,
        });
      }
    }
    const recipient = await noticeAddress(tx, product.seller);
    sellerNotified = recipient !== null;
    if (recipient) {
      await enqueueVendorNotification(tx, {
        sellerId: product.sellerId, recipientEmail: recipient, eventType: NOTICE[input.decision],
        dedupeKey: `vendor-product:${productId}:${nextVersion}:${input.decision}`,
      });
    }
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "product", resourceId: productId, responseStatus: 200 });
  });
  await completeApproval(followUp, { type: "STAFF", id: staff.staffId }, requestId);
  // A replay reads back whether the first request queued the notice.
  sellerNotified ??= (await db().vendorNotification.count({
    where: { dedupeKey: { startsWith: `vendor-product:${productId}:` }, eventType: NOTICE[input.decision] },
  })) > 0;
  return { ...(await readModerationItem(productId)), sellerNotified };
}
