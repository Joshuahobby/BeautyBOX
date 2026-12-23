import type { JobType } from "@/generated/prisma/client";
import type { ClaimedJob, JobOutcome } from "./outbox";

// Forward-compatible handlers. A job type is added, with a deferring handler, at least one
// release before the release that first enqueues it, so a rollback never parks a job as
// NO_HANDLER. A deferring handler never completes and never exhausts: the job stays
// RETRY_DUE and is looked at again later, until the real handler replaces it.

export const DEFERRED_RETRY_SECONDS = 21_600; // 6 hours
export const HANDLER_NOT_ENABLED = "HANDLER_NOT_ENABLED";

export function deferredHandler(): (job: ClaimedJob) => Promise<JobOutcome> {
  return async () => ({ kind: "RETRY", afterSeconds: DEFERRED_RETRY_SECONDS, errorCode: HANDLER_NOT_ENABLED });
}

/** Job types whose real handler ships in a later milestone. Remove a type here when its handler lands. */
// VENDOR_PUSH_SEND left in M2b (src/modules/vendors/push.ts); MEDIA_PUBLIC_SYNC_BATCH in M2c
// (src/modules/media/publication.ts); VENDOR_PAYOUT_EXECUTE in M3a (src/modules/payouts/payouts.ts).
// VENDOR_ORDER_SLA_CHECK and ORDER_CHOICE_DEADLINE left in M3b-1 (src/modules/orders/sla.ts and
// src/modules/orders/choice.ts). VENDOR_PAYOUT_BATCH stays here until its handler ships.
const DEFERRED: JobType[] = ["VENDOR_PAYOUT_BATCH"];
export const DEFERRED_JOB_TYPES: readonly JobType[] = DEFERRED;

/** Test seam that mirrors shipping a real handler: the type leaves the deferred set (and so NEVER_EXHAUST). */
export function leaveDeferredSetForTests(type: JobType) {
  const i = DEFERRED.indexOf(type);
  if (i >= 0) DEFERRED.splice(i, 1);
}
export function restoreDeferredSetForTests(types: readonly JobType[]) {
  DEFERRED.splice(0, DEFERRED.length, ...types);
}
