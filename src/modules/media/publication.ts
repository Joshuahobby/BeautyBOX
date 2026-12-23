import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { mediaStorage } from "@/adapters/registry";
import { PRODUCT_PHOTO_KEY } from "@/adapters/storage/types";
import type { Prisma, SettingsVersion } from "@/generated/prisma/client";
import { SYSTEM_ACTOR } from "@/modules/audit/audit";
import { isProductEligible, productVisibilitySelect } from "@/modules/inventory/eligibility";
import { currentSettings } from "@/modules/settings/settings";
import { backoffSeconds, enqueueJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import { db, transaction, type Tx } from "@/server/db";
import { logEvent } from "@/server/log";

// Keeps the public product-photo bucket in step with the app's /media policy (DR-041).
// A change to one photo enqueues a MEDIA_PUBLIC_SYNC job in the same transaction; a change
// that can touch many photos (a moderation decision, a shop's status or its visibility to
// shoppers, the marketplace switch) enqueues one MEDIA_PUBLIC_SYNC_BATCH job that pages
// through them. The change is
// also applied right after the commit (at most 50 photos) so the storefront updates at once;
// the jobs are the durable backstop. Each run reads the current state, acts, and reads it
// again: if the state moved meanwhile it runs again, so concurrent edits always converge on
// the latest state.

const accessSelect = { reviewState: true, product: { select: productVisibilitySelect } } satisfies Prisma.ProductMediaSelect;
type AccessRow = Prisma.ProductMediaGetPayload<{ select: typeof accessSelect }>;

// A third-party shop's photo is public only while shoppers may see the shop: the marketplace is open
// and the shop's own visibleToShoppers switch is on (isSellerSellable, DR-183). Otherwise it is STAFF.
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
export const MEDIA_PAGE_BUDGET_MS = 10_000;
let pageBudgetMs = MEDIA_PAGE_BUDGET_MS;
/** How long one batch page may run (a sixth of the job lease); the worker only claims a page with room for it. */
export const mediaPageBudgetMs = () => pageBudgetMs;
/** Test seam: a shorter page budget (null restores the default). */
export function setMediaPageBudgetForTests(ms: number | null) {
  pageBudgetMs = ms ?? MEDIA_PAGE_BUDGET_MS;
}

/**
 * Records, in the caller's transaction, that every third-party photo in the scope must be brought up
 * to date: one job that pages through them (handleMediaPublicSyncBatch), not one job per photo. With
 * `publishVersion` (PRODUCT scope, from an approval or a seller's stock change) the job also publishes the
 * approved draft once its photos are public, if the product is still at that version (DR-041). With
 * `neverPublished` (R16, the stock change) only if it has not been in the shop since its approval.
 */
export async function enqueuePublicSyncBatch(
  tx: Tx, scope: MediaSyncScope, reason: string, publishVersion?: number, opts: { neverPublished?: boolean } = {},
): Promise<void> {
  const id = randomUUID();
  const publish = scope.kind === "PRODUCT" && publishVersion !== undefined;
  await enqueueJob(tx, {
    type: "MEDIA_PUBLIC_SYNC_BATCH", uniqueIntentKey: `media-batch:${scope.kind}:${id}`,
    entityId: scope.kind === "PRODUCT" ? scope.productId : scope.kind === "SELLER" ? scope.sellerId : id,
    payload: { scope, afterMediaId: null, ...(publish && { publishVersion }), ...(publish && opts.neverPublished && { neverPublished: true }) },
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
  neverPublished: z.literal(true).optional(),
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

/** Isolated failures in a row that mean storage itself is down (R14): retry the page, hand nothing off. */
const OUTAGE_RUN = 5;

/**
 * One page of a batch: up to MEDIA_BATCH_SIZE photos in the scope, in id order after the cursor, every
 * review state included (a removed photo is a REJECTED row and must lose its public copy).
 *
 * - Bounded in time (MEDIA_PAGE_BUDGET_MS, a sixth of the job lease): a page that runs out of time
 *   queues the next page from the last photo it finished and returns DONE.
 * - A storage outage retries this same page: the first photo of a page's first attempt fails, or
 *   OUTAGE_RUN photos fail in a row. Any other failure is one photo's (say its private source is
 *   missing): it gets its own MEDIA_PUBLIC_SYNC job and the page carries on (ruling R14). On a retried
 *   page only the run rule applies, so one bad first photo cannot hold the page back.
 * - A photo whose state moved while the page ran also gets its own MEDIA_PUBLIC_SYNC job, which
 *   converges on the latest state.
 * - The next page is queued under a key made from the root job and the cursor, so a re-run of this
 *   page never queues it twice; a photo added behind the cursor is not this run's (its own change
 *   queued its sync).
 * - With `publishVersion`, once the last page is settled the approved draft is published through the
 *   catalogue's publication guard (publishApprovedDraft).
 */
export async function handleMediaPublicSyncBatch(job: ClaimedJob): Promise<JobOutcome> {
  const parsed = batchPayload.safeParse(job.payload);
  if (!parsed.success) return { kind: "NEEDS_REVIEW", errorCode: "BAD_PAYLOAD" };
  const { scope, afterMediaId, publishVersion, neverPublished } = parsed.data;
  const rootJobId = parsed.data.rootJobId ?? job.id;
  const deadline = Date.now() + pageBudgetMs;
  const rows = await db().productMedia.findMany({
    where: { ...scopeWhere(scope), ...(afterMediaId && { id: { gt: afterMediaId } }) },
    orderBy: { id: "asc" },
    take: MEDIA_BATCH_SIZE + 1, // one more, to know whether another page follows
    select: { id: true, storageKey: true },
  });
  const page = rows.slice(0, MEDIA_BATCH_SIZE);
  const wanted = await wantedPublic(page.map((row) => row.id));
  const done: typeof page = [];
  const failed: typeof page = [];
  let failedInARow = 0;
  let cursor: string | null = null; // where the next page starts, if there is one
  for (const [index, row] of page.entries()) {
    if (index > 0 && Date.now() >= deadline) {
      cursor = page[index - 1]!.id;
      break;
    }
    if (!PRODUCT_PHOTO_KEY.test(row.storageKey)) continue;
    try {
      if (wanted.get(row.id)) await mediaStorage().publish(row.storageKey);
      else await mediaStorage().unpublish(row.storageKey);
      done.push(row);
      failedInARow = 0;
    } catch {
      failed.push(row);
      failedInARow++;
      if ((index === 0 && job.attempts <= 1) || failedInARow >= OUTAGE_RUN) {
        return { kind: "RETRY", afterSeconds: backoffSeconds(job.attempts, 10, 600), errorCode: "STORAGE_UNAVAILABLE" };
      }
    }
  }
  if (cursor === null && rows.length > MEDIA_BATCH_SIZE) cursor = page.at(-1)!.id;
  const settled = await wantedPublic(done.map((row) => row.id));
  const moved = done.filter((row) => (settled.get(row.id) ?? false) !== (wanted.get(row.id) ?? false));
  // An approval waiting to publish needs this page settled: run it again instead.
  if (moved.length > 0 && publishVersion !== undefined) return { kind: "RETRY", afterSeconds: 1, errorCode: "STATE_CHANGED" };
  const handOff = [...failed, ...moved];
  if (handOff.length > 0 || cursor) {
    await transaction(async (tx) => {
      for (const row of handOff) await enqueuePublicSync(tx, row.id, row.storageKey);
      if (cursor) {
        await enqueueJob(tx, {
          type: "MEDIA_PUBLIC_SYNC_BATCH", uniqueIntentKey: `media-batch:${rootJobId}:${cursor}`, entityId: job.entityId,
          payload: { scope, afterMediaId: cursor, rootJobId, ...(publishVersion !== undefined && { publishVersion }), ...(neverPublished && { neverPublished }) },
        });
      }
    });
  }
  if (failed.length > 0) logEvent("warn", "media_batch_photo_failed", { count: failed.length });
  // Every photo must be public before the product is (DR-041): a photo handed off leaves that to staff.
  if (!cursor && failed.length === 0 && publishVersion !== undefined && scope.kind === "PRODUCT") {
    // Imported here because the catalogue imports this module.
    const { publishApprovedDraft } = await import("@/modules/catalog/admin");
    await publishApprovedDraft(scope.productId, publishVersion, SYSTEM_ACTOR, null, { neverPublished });
  }
  return { kind: "DONE" };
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
