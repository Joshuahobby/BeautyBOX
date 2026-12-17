import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { mediaStorage } from "@/adapters/registry";
import { PRODUCT_PHOTO_KEY } from "@/adapters/storage/types";
import type { Prisma, SettingsVersion } from "@/generated/prisma/client";
import { audit, SYSTEM_ACTOR, type Actor } from "@/modules/audit/audit";
import { isProductEligible, productVisibilitySelect } from "@/modules/inventory/eligibility";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { backoffSeconds, enqueueJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import { db, transaction, type Tx } from "@/server/db";
import { logEvent } from "@/server/log";

// Keeps the public product-photo bucket in step with the app's /media policy (DR-041).
// A change to one photo enqueues a MEDIA_PUBLIC_SYNC job in the same transaction; a change
// that can touch many photos (a moderation decision, a shop's status, the marketplace
// switch) enqueues one MEDIA_PUBLIC_SYNC_BATCH job that pages through them. The change is
// also applied right after the commit (at most 50 photos) so the storefront updates at once;
// the jobs are the durable backstop. Each run reads the current state, acts, and reads it
// again: if the state moved meanwhile it runs again, so concurrent edits always converge on
// the latest state.

const accessSelect = { reviewState: true, product: { select: productVisibilitySelect } } satisfies Prisma.ProductMediaSelect;
type AccessRow = Prisma.ProductMediaGetPayload<{ select: typeof accessSelect }>;

function accessOf(row: AccessRow, settings: SettingsVersion): "PUBLIC" | "STAFF" | "REJECTED" {
  if (row.reviewState === "REJECTED") return "REJECTED";
  if (row.reviewState !== "APPROVED" || row.product.publishState === "ARCHIVED") return "STAFF";
  return isProductEligible(row.product, settings) ? "PUBLIC" : "STAFF";
}

/** Approved photos can go public before publication, including on eligible drafts. */
export async function productPhotoAccess(storageKey: string): Promise<"PUBLIC" | "STAFF" | "REJECTED" | null> {
  const client = db();
  const row = await client.productMedia.findUnique({ where: { storageKey }, select: accessSelect });
  if (!row) return null;
  return accessOf(row, await currentSettings(client));
}

export async function wantsPublic(storageKey: string): Promise<boolean> {
  return (await productPhotoAccess(storageKey)) === "PUBLIC";
}

/** Applies the current review state to the public bucket. False if the state changed meanwhile. */
export async function reconcilePublicCopy(storageKey: string): Promise<boolean> {
  if (!PRODUCT_PHOTO_KEY.test(storageKey)) throw new Error("Invalid product photo key");
  const wanted = await wantsPublic(storageKey);
  if (wanted) await mediaStorage().publish(storageKey);
  else await mediaStorage().unpublish(storageKey);
  return (await wantsPublic(storageKey)) === wanted;
}

/** Records, in the caller's transaction, that a photo's public copy must be brought up to date. */
export async function enqueuePublicSync(tx: Tx, mediaId: string, storageKey: string): Promise<void> {
  // One job per change: a job already finished or running never hides a newer change.
  await enqueueJob(tx, { type: "MEDIA_PUBLIC_SYNC", uniqueIntentKey: `media-public:${storageKey}:${randomUUID()}`, entityId: mediaId, payload: { storageKey } });
}

export type MediaSyncScope = { kind: "MARKETPLACE" } | { kind: "SELLER"; sellerId: string } | { kind: "PRODUCT"; productId: string };
export const MEDIA_BATCH_SIZE = 100;

/**
 * Records, in the caller's transaction, that every third-party photo in the scope must be brought up
 * to date: one job that pages through them (handleMediaPublicSyncBatch), not one job per photo. With
 * `publishVersion` (PRODUCT scope, from an approval) the job also publishes the approved draft once its
 * photos are public, if the product is still at that version (DR-041).
 */
export async function enqueuePublicSyncBatch(tx: Tx, scope: MediaSyncScope, reason: string, publishVersion?: number): Promise<void> {
  const id = randomUUID();
  await enqueueJob(tx, {
    type: "MEDIA_PUBLIC_SYNC_BATCH", uniqueIntentKey: `media-batch:${scope.kind}:${id}`,
    entityId: scope.kind === "PRODUCT" ? scope.productId : scope.kind === "SELLER" ? scope.sellerId : id,
    payload: { scope, afterMediaId: null, ...(scope.kind === "PRODUCT" && publishVersion !== undefined && { publishVersion }) },
  });
  logEvent("info", "media_batch_requested", { scope: scope.kind, reason });
}

const batchPayload = z.object({
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("MARKETPLACE") }),
    z.object({ kind: z.literal("SELLER"), sellerId: z.uuid() }),
    z.object({ kind: z.literal("PRODUCT"), productId: z.uuid() }),
  ]),
  afterMediaId: z.uuid().nullable(),
  /** The first page's job id, so every later page has one deterministic key. */
  rootJobId: z.uuid().optional(),
  publishVersion: z.number().int().positive().optional(),
});

/** Third-party photos only: a batch never touches the BeautyBOX shop's own photos. */
function scopeWhere(scope: MediaSyncScope): Prisma.ProductMediaWhereInput {
  const thirdParty = { seller: { type: "THIRD_PARTY" as const } };
  if (scope.kind === "SELLER") return { product: { sellerId: scope.sellerId, ...thirdParty } };
  if (scope.kind === "PRODUCT") return { productId: scope.productId, product: thirdParty };
  return { product: thirdParty };
}

/** Whether each photo should have a public copy now, by media id (a row that has gone counts as private). */
async function wantedPublic(ids: string[]): Promise<Map<string, boolean>> {
  const client = db();
  const rows = await client.productMedia.findMany({ where: { id: { in: ids } }, select: { id: true, ...accessSelect } });
  const settings = await currentSettings(client);
  return new Map(rows.map((row) => [row.id, accessOf(row, settings) === "PUBLIC"]));
}

/**
 * One page of a batch: up to MEDIA_BATCH_SIZE photos in the scope, in id order after the cursor, every
 * review state included (a removed photo is a REJECTED row and must lose its public copy). A storage
 * error retries this same page. A photo whose state moved while the page ran gets its own
 * MEDIA_PUBLIC_SYNC job, which converges on the latest state. The next page is queued under a key
 * made from the root job and the last id, so a re-run of this page never queues it twice; a photo
 * added behind the cursor is not this run's (its own change queued its sync).
 */
export async function handleMediaPublicSyncBatch(job: ClaimedJob): Promise<JobOutcome> {
  const parsed = batchPayload.safeParse(job.payload);
  if (!parsed.success) return { kind: "NEEDS_REVIEW", errorCode: "BAD_PAYLOAD" };
  const { scope, afterMediaId, publishVersion } = parsed.data;
  const rootJobId = parsed.data.rootJobId ?? job.id;
  const rows = await db().productMedia.findMany({
    where: { ...scopeWhere(scope), ...(afterMediaId && { id: { gt: afterMediaId } }) },
    orderBy: { id: "asc" },
    take: MEDIA_BATCH_SIZE + 1, // one more, to know whether another page follows
    select: { id: true, storageKey: true },
  });
  const page = rows.slice(0, MEDIA_BATCH_SIZE).filter((row) => PRODUCT_PHOTO_KEY.test(row.storageKey));
  const ids = page.map((row) => row.id);
  const wanted = await wantedPublic(ids);
  try {
    for (const row of page) {
      if (wanted.get(row.id)) await mediaStorage().publish(row.storageKey);
      else await mediaStorage().unpublish(row.storageKey);
    }
  } catch {
    return { kind: "RETRY", afterSeconds: backoffSeconds(job.attempts, 10, 600), errorCode: "STORAGE_UNAVAILABLE" };
  }
  const settled = await wantedPublic(ids);
  const moved = page.filter((row) => (settled.get(row.id) ?? false) !== (wanted.get(row.id) ?? false));
  // An approval waiting to publish needs this page settled: run it again instead.
  if (moved.length > 0 && publishVersion !== undefined) return { kind: "RETRY", afterSeconds: 1, errorCode: "STATE_CHANGED" };
  const last = rows.length > MEDIA_BATCH_SIZE ? rows[MEDIA_BATCH_SIZE - 1]! : null;
  if (moved.length > 0 || last) {
    await transaction(async (tx) => {
      for (const row of moved) await enqueuePublicSync(tx, row.id, row.storageKey);
      if (last) {
        await enqueueJob(tx, {
          type: "MEDIA_PUBLIC_SYNC_BATCH", uniqueIntentKey: `media-batch:${rootJobId}:${last.id}`, entityId: job.entityId,
          payload: { scope, afterMediaId: last.id, rootJobId, ...(publishVersion !== undefined && { publishVersion }) },
        });
      }
    });
  }
  if (!last && publishVersion !== undefined && scope.kind === "PRODUCT") {
    await publishApprovedDraft(scope.productId, publishVersion, SYSTEM_ACTOR, null);
  }
  return { kind: "DONE" };
}

/**
 * Publishes a product that an approval left as a draft until its photos were public (DR-041), only if
 * nothing changed since: still approved, still a draft, still the approved version. False otherwise.
 * The caller has made the photos public. The approval itself checked what publication needs.
 */
export async function publishApprovedDraft(productId: string, approvedVersion: number, actor: Actor, requestId: string | null): Promise<boolean> {
  return transaction(async (tx) => {
    const published = await tx.product.updateMany({
      where: { id: productId, version: approvedVersion, moderationState: "APPROVED", publishState: "DRAFT" },
      data: { publishState: "PUBLISHED", publishedAt: now() },
    });
    if (published.count === 0) return false;
    await audit(tx, {
      actor, entityType: "product", entityId: productId, action: "PRODUCT_PUBLISHED",
      before: { publishState: "DRAFT" }, after: { publishState: "PUBLISHED", version: approvedVersion },
      reason: "MODERATION_APPROVED", requestId,
    });
    return true;
  });
}

export async function handleMediaPublicSync(job: ClaimedJob): Promise<JobOutcome> {
  const storageKey = (job.payload as { storageKey?: unknown } | null)?.storageKey;
  if (typeof storageKey !== "string" || !PRODUCT_PHOTO_KEY.test(storageKey)) return { kind: "NEEDS_REVIEW", errorCode: "BAD_PAYLOAD" };
  try {
    return (await reconcilePublicCopy(storageKey)) ? { kind: "DONE" } : { kind: "RETRY", afterSeconds: 1, errorCode: "STATE_CHANGED" };
  } catch {
    return { kind: "RETRY", afterSeconds: backoffSeconds(job.attempts, 10, 600), errorCode: "STORAGE_UNAVAILABLE" };
  }
}

/**
 * Applies the current state and confirms it held, a few times if edits race. Every caller
 * that acts outside the durable job uses this, so an action based on a state that changed
 * meanwhile is always noticed by whoever took it.
 */
async function reconcileUntilSettled(storageKey: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) if (await reconcilePublicCopy(storageKey)) return true;
  return false;
}

/** A fresh job, for when an immediate sync could not confirm the result (the original job may already have run). */
async function enqueueFollowUp(storageKey: string): Promise<void> {
  const media = await db().productMedia.findUnique({ where: { storageKey }, select: { id: true } });
  if (media) await transaction((tx) => enqueuePublicSync(tx, media.id, storageKey));
}

/** Best effort right after a commit, so an approved photo is public before the response. */
export async function syncPublicCopiesNow(storageKeys: string[]): Promise<void> {
  for (const key of storageKeys) {
    const settled = await reconcileUntilSettled(key).catch(() => false);
    if (!settled) {
      // Storage failed or edits kept racing: a durable job finishes it; the storefront shows
      // the photo once it has.
      logEvent("warn", "media_public_sync_deferred", { count: 1 });
      await enqueueFollowUp(key);
    }
  }
}

/**
 * Before a product is published: every approved photo must be publicly readable. Throws if
 * storage fails. A photo un-approved by a concurrent edit while this runs is caught by the
 * settle check and left (or made) private.
 */
export async function ensurePublicCopies(productId: string): Promise<void> {
  const approved = await db().productMedia.findMany({ where: { productId, reviewState: "APPROVED" }, select: { storageKey: true } });
  for (const m of approved) {
    // A storage call can apply and still fail (a timeout after the copy landed), so any
    // failure leaves a fresh job to confirm the photo's state.
    const settled = await reconcileUntilSettled(m.storageKey).catch(async (error: unknown) => {
      await enqueueFollowUp(m.storageKey);
      throw error;
    });
    if (!settled) {
      await enqueueFollowUp(m.storageKey);
      throw new Error("media_public_state_unsettled");
    }
  }
}
