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
export const DEFERRED_JOB_TYPES: readonly JobType[] = [
  "VENDOR_PUSH_SEND",
  "MEDIA_PUBLIC_SYNC_BATCH",
  "VENDOR_ORDER_SLA_CHECK",
  "VENDOR_PAYOUT_EXECUTE",
];
