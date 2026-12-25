import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { LIMITS } from "@/server/http/rate-limit";
import { logEvent } from "@/server/log";
import { now } from "@/modules/shared/clock";
import { LAUNCH_RETENTION_DAYS, purgeLaunchList } from "@/modules/launch/launch-list";
import { eraseIdentityHashes, runIdentityDeletions } from "@/modules/customers/deletion";
import { purgeSignInRecords } from "@/modules/customers/identity";
import { clearSpentStagingUploads } from "@/modules/media/staging-cleanup";
import { eraseReturnWords } from "@/modules/returns/retention";
import { purgeReviewReports } from "@/modules/reviews/retention";
import { retireAbandonedKyc } from "@/modules/vendors/kyc-purge";

// Clean-up behind promises made to visitors (DR-045): launch-list sign-ups go at the
// latest 12 months after the latest sign-up, and the keyed-hash rate-limit counters (which
// hold a scrambled network address) go soon after each bucket's own window ends. Run from
// the scheduled job runner, so it does not depend on an operator remembering it.

const BUCKETS_BY_WINDOW = Array.from(
  Object.entries(LIMITS).reduce((acc, [bucket, cfg]) => {
    const existing = acc.get(cfg.windowSeconds) ?? [];
    existing.push(bucket);
    acc.set(cfg.windowSeconds, existing);
    return acc;
  }, new Map<number, string[]>()),
  ([windowSeconds, buckets]) => ({ windowSeconds, buckets }),
);
const ALL_BUCKETS = Object.keys(LIMITS);
const LONGEST_WINDOW_SECONDS = Math.max(...Object.values(LIMITS).map((l) => l.windowSeconds));

export type HousekeepingResult = { launchSignupsDeleted: number; rateLimitBucketsDeleted: number };

export async function runHousekeeping(): Promise<HousekeepingResult> {
  const launchSignupsDeleted = await purgeLaunchList(LAUNCH_RETENTION_DAYS);
  // A counter whose window has ended is only ever reset by the next request, so it can go.
  const nowMs = now().getTime();
  let rateLimitBucketsDeleted = 0;
  for (const { windowSeconds, buckets } of BUCKETS_BY_WINDOW) {
    const cutoff = new Date(nowMs - windowSeconds * 1000);
    rateLimitBucketsDeleted += await db().$executeRaw`
      DELETE FROM commerce.rate_limit_buckets
       WHERE split_part(key, ':', 1) IN (${Prisma.join(buckets)})
         AND window_start < ${cutoff}`;
  }
  const longestCutoff = new Date(nowMs - LONGEST_WINDOW_SECONDS * 1000);
  rateLimitBucketsDeleted += await db().$executeRaw`
    DELETE FROM commerce.rate_limit_buckets
     WHERE NOT (split_part(key, ':', 1) IN (${Prisma.join(ALL_BUCKETS)}))
       AND window_start < ${longestCutoff}`;
  return { launchSignupsDeleted, rateLimitBucketsDeleted };
}

/** Spent shopper codes and ended sessions (Phase 2 M4a, DR-199): at most 500 of each per run. */
export const runCustomerHousekeeping = purgeSignInRecords;

/**
 * Called first by every job-runner run (Supabase Cron, once a minute), before any job, so a slow
 * or failing job cannot hold it up. Both deletes are indexed and usually remove nothing.
 */
export async function runHousekeepingSafely(): Promise<void> {
  try {
    const result = await runHousekeeping();
    if (result.launchSignupsDeleted > 0 || result.rateLimitBucketsDeleted > 0) logEvent("info", "housekeeping_done", result);
  } catch (error) {
    // Never fails the job run; the next run (a minute later) tries again.
    logEvent("warn", "housekeeping_failed", { error: error instanceof Error ? error.name : "unknown" });
  }
  try {
    const result = await runCustomerHousekeeping();
    if (result.customerCodesDeleted > 0 || result.customerSessionsDeleted > 0) logEvent("info", "customer_housekeeping_done", result);
  } catch (error) {
    logEvent("warn", "customer_housekeeping_failed", { error: error instanceof Error ? error.name : "unknown" });
  }
  try {
    const erased = await eraseIdentityHashes();
    if (erased > 0) logEvent("info", "identity_hashes_erased", { count: erased });
  } catch (error) {
    logEvent("warn", "identity_hashes_erase_failed", { error: error instanceof Error ? error.name : "unknown" });
  }
  // What the privacy policy says about return requests and reports of reviews (DR-206). Also while their switches are off.
  for (const [task, run] of [["return_words_erased", eraseReturnWords], ["review_reports_deleted", purgeReviewReports]] as const) {
    try {
      const count = await run();
      if (count > 0) logEvent("info", task, { count });
    } catch (error) {
      logEvent("warn", `${task}_failed`, { error: error instanceof Error ? error.name : "unknown" });
    }
  }
  // Database work only (the purge job touches storage), so it belongs here. A failure here never blocks the run.
  try {
    const kycRetired = await retireAbandonedKyc();
    if (kycRetired > 0) logEvent("info", "kyc_abandoned_retired", { count: kycRetired });
  } catch (error) {
    logEvent("warn", "kyc_abandoned_retire_failed", { error: error instanceof Error ? error.name : "unknown" });
  }
}

/**
 * The sign-in identity behind a deleted shopper account (Phase 2 M4a, DR-201): at most one a run, with five
 * seconds for the provider. The job runner calls it after the jobs, so it never delays payment work.
 */
export async function runIdentityDeletionsSafely(): Promise<void> {
  try {
    const result = await runIdentityDeletions();
    if (result.done > 0 || result.kept > 0) logEvent("info", "identity_deletions_done", result);
  } catch (error) {
    logEvent("warn", "identity_deletions_failed", { error: error instanceof Error ? error.name : "unknown" });
  }
}

/**
 * Clean-up that calls the storage service: raw photo uploads no upload URL can still reach
 * (DR-046). The job runner calls it after the jobs, and only with time to spare, so a slow
 * storage service never delays payment work.
 */
export async function runStorageHousekeepingSafely(): Promise<void> {
  try {
    const stagingUploadsCleared = await clearSpentStagingUploads();
    if (stagingUploadsCleared > 0) logEvent("info", "storage_housekeeping_done", { stagingUploadsCleared });
  } catch (error) {
    // Never fails the job run; nothing was marked, so the next run tries again.
    logEvent("warn", "storage_housekeeping_failed", { error: error instanceof Error ? error.name : "unknown" });
  }
}
