import "server-only";
import { handlePushSend } from "@/modules/notifications/push-handler";
import { db } from "@/server/db";
import { randomUUID } from "node:crypto";
import type { JobType } from "@/generated/prisma/client";
import { now } from "@/modules/shared/clock";
import { DEFERRED_JOB_TYPES, deferredHandler } from "./deferred";
import { claimDueJobs, deferredClaimLimit, settleJob, type ClaimedJob, type JobOutcome } from "./outbox";
import {
  handlePaymentCheck,
  handlePaymentInitiate,
  handleProviderEventApply,
  handleReservationExpiry,
} from "@/modules/payments/handlers";
import { handleNotificationSend } from "@/modules/notifications/handler";
import { handleVendorNotificationSend } from "@/modules/vendors/notifications";
import { handleVendorPushSend } from "@/modules/vendors/push";
import { handleRefundCheck, handleRefundSubmit } from "@/modules/refunds/refunds";
import { handleMediaPublicSync, handleMediaPublicSyncBatch, mediaPageBudgetMs } from "@/modules/media/publication";
import { handleKycPurge } from "@/modules/vendors/kyc-purge";
import { handleVendorPayoutExecute } from "@/modules/payouts/payouts";
import { handleVendorOrderSlaCheck } from "@/modules/orders/sla";
import { handleShopStoppedCancel, isShopStoppedCancel } from "@/modules/orders/stopped-shops";
import { handleOrderChoiceDeadline } from "@/modules/orders/choice";
import { logEvent } from "@/server/log";

// Bounded worker: claims a batch of due jobs, runs each handler outside any lock, and
// settles the outcome under lease ownership. Triggered by the scheduler (Supabase
// Cron -> POST /api/v1/internal/jobs/run), by the local `npm run worker` loop, and
// opportunistically right after a request records a new intent.

type Handler = (job: ClaimedJob) => Promise<JobOutcome>;

const HANDLERS: Partial<Record<JobType, Handler>> = {
  PAYMENT_INITIATE: handlePaymentInitiate,
  PAYMENT_CHECK: handlePaymentCheck,
  PROVIDER_EVENT_APPLY: handleProviderEventApply,
  RESERVATION_EXPIRY: handleReservationExpiry,
  NOTIFICATION_SEND: handleNotificationSend,
  VENDOR_NOTIFICATION_SEND: handleVendorNotificationSend,
  VENDOR_PUSH_SEND: handleVendorPushSend,
  PUSH_SEND: handlePushSend,
  REFUND_SUBMIT: handleRefundSubmit,
  REFUND_CHECK: handleRefundCheck,
  MEDIA_PUBLIC_SYNC: handleMediaPublicSync,
  MEDIA_PUBLIC_SYNC_BATCH: handleMediaPublicSyncBatch,
  KYC_PURGE: handleKycPurge,
  VENDOR_PAYOUT_EXECUTE: handleVendorPayoutExecute,
  // One job type, two jobs, told apart by their key: a slice's acceptance SLA, and the cancellation of a slice
  // whose shop stopped taking orders before the payment was confirmed (orders/stopped-shops.ts, DR-219).
  VENDOR_ORDER_SLA_CHECK: (job) => (isShopStoppedCancel(job) ? handleShopStoppedCancel(job) : handleVendorOrderSlaCheck(job)),
  ORDER_CHOICE_DEADLINE: handleOrderChoiceDeadline,
};
for (const type of DEFERRED_JOB_TYPES) HANDLERS[type] = deferredHandler();

/** Contract WorkerResult: claimed / completed / retryDue / needsReview. */
export type WorkerResult = { claimed: number; completed: number; retryDue: number; needsReview: number };

// Jobs about unresolved money never retire on an attempt counter: an unresolved deposit
// or refund must keep being reconciled, and an approved refund must keep trying to reach
// the provider (it may be waiting behind another refund for the same deposit), at a
// capped cadence, until resolved.
// Deferring handlers (see deferred.ts) also never exhaust: they keep the job parked until
// the real handler ships.
const MONEY_NEVER_EXHAUST: ReadonlySet<JobType> = new Set<JobType>(["PAYMENT_CHECK", "REFUND_CHECK", "REFUND_SUBMIT"]);
const neverExhausts = (type: JobType) => MONEY_NEVER_EXHAUST.has(type) || DEFERRED_JOB_TYPES.includes(type);

/** Every job type with a registered handler. A test keeps this equal to the Prisma enum. */
export const handledJobTypes = (): readonly JobType[] => Object.keys(HANDLERS) as JobType[];

export const LEASE_SECONDS = 60;

/**
 * Jobs that can run for a whole page budget (MEDIA_PUBLIC_SYNC_BATCH: up to 100 storage calls). A run
 * takes at most one per claim round, after its live jobs, and only while it has room for a full page
 * and a margin. So the payment routes' after-response runs (8 to 10 seconds) never take one and a
 * payment job never waits behind a page, and a page never outlasts the lease of the jobs claimed with it.
 */
const LONG_RUNNING: readonly JobType[] = ["MEDIA_PUBLIC_SYNC_BATCH"];
const LONG_RUNNING_MARGIN_MS = 2_000;

// A scheduler run shorter than a page and its margin never claims a photo page, so pages would wait forever.
// Said once per process, so a misconfigured scheduler is visible without a line on every tick. The payment
// routes' after-response runs are short on purpose and are not scheduled runs.
let warnedShortRun = false;

export function registerJobHandler(type: JobType, handler: Handler) {
  HANDLERS[type] = handler;
}

export async function runDueJobs(input: {
  batchSize: number; maxRuntimeMs: number; onlyJobId?: string;
  /** True for the scheduler and the local worker loop: runs that are meant to claim photo pages. */
  scheduled?: boolean;
}): Promise<WorkerResult> {
  const started = now().getTime();
  const neededMs = mediaPageBudgetMs() + LONG_RUNNING_MARGIN_MS;
  if (input.scheduled && !warnedShortRun && input.maxRuntimeMs < neededMs) {
    warnedShortRun = true;
    logEvent("warn", "media_page_run_too_short", { maxRuntimeMs: input.maxRuntimeMs, neededMs });
  }
  const owner = `worker-${randomUUID()}`;
  if (!input.onlyJobId) {
    // Deletion retries on the next tick. A failed cleanup must never stall payments.
    await db()
      .pushEnrollment.updateMany({
        where: { expiresAt: { lte: now() }, subscription: { not: null } },
        data: { subscription: null },
      })
      .catch(() => logEvent("warn", "push_expiry_cleanup_failed", {}));
  }
  const result: WorkerResult = { claimed: 0, completed: 0, retryDue: 0, needsReview: 0 };
  let lostLease = 0;
  // Deferred-type rows get a bounded share of the whole run, after live jobs (see claimDueJobs).
  let deferredBudget = deferredClaimLimit(input.batchSize);
  while (now().getTime() - started < input.maxRuntimeMs) {
    const remaining = input.batchSize - result.claimed;
    if (remaining <= 0) break;
    const roomForPage = input.maxRuntimeMs - (now().getTime() - started) >= neededMs;
    const jobs = await claimDueJobs({
      batchSize: remaining, leaseSeconds: LEASE_SECONDS, owner, onlyJobId: input.onlyJobId,
      deferredTypes: DEFERRED_JOB_TYPES, deferredLimit: deferredBudget,
      heavyTypes: LONG_RUNNING, heavyLimit: input.onlyJobId || roomForPage ? 1 : 0,
    });
    if (jobs.length === 0) break;
    result.claimed += jobs.length;
    deferredBudget -= jobs.filter((job) => DEFERRED_JOB_TYPES.includes(job.type)).length;
    for (const job of jobs) {
      const outcome = await runOne(job);
      const settled = await settleJob(job, outcome, neverExhausts(job.type) ? Number.MAX_SAFE_INTEGER : 50);
      if (!settled) lostLease++;
      else if (outcome.kind === "DONE") result.completed++;
      else if (outcome.kind === "RETRY") result.retryDue++;
      else result.needsReview++;
    }
    if (input.onlyJobId) break;
  }
  if (lostLease > 0) logEvent("warn", "job_lease_lost", { count: lostLease });
  return result;
}

async function runOne(job: ClaimedJob): Promise<JobOutcome> {
  const handler = HANDLERS[job.type];
  if (!handler) return { kind: "NEEDS_REVIEW", errorCode: "NO_HANDLER" };
  try {
    return await handler(job);
  } catch (error) {
    // Redacted: the job id and error class only; never payloads or provider bodies.
    logEvent("error", "job_failed", { jobId: job.id, type: job.type, error: error instanceof Error ? error.name : "unknown" });
    return { kind: "RETRY", afterSeconds: Math.min(300, 5 * 2 ** Math.min(6, job.attempts)), errorCode: "HANDLER_ERROR" };
  }
}
