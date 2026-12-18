import "server-only";
import type { Tx } from "@/server/db";
import { db } from "@/server/db";
import type { JobType, OutboxJob } from "@/generated/prisma/client";
import { addSeconds, now } from "@/modules/shared/clock";
import { DEFERRED_JOB_TYPES } from "./deferred";

// Durable outbox (ADR-09). A job is written in the same transaction as the business
// change that needs an external effect. Workers claim due jobs with a lease using
// FOR UPDATE SKIP LOCKED, commit the claim, call the provider outside any lock, and
// record the outcome in a separate transaction guarded by lease ownership. An expired
// lease means "investigate and retry the same intent", never "create a new payment".

export async function enqueueJob(
  tx: Tx,
  input: { type: JobType; uniqueIntentKey: string; entityId: string; dueAt?: Date; payload?: Record<string, unknown> },
): Promise<void> {
  // Unique intent key makes enqueueing idempotent: the same effect is recorded once.
  await tx.$executeRaw`
    INSERT INTO commerce.outbox_jobs (unique_intent_key, type, entity_id, payload, due_at, state)
    VALUES (${input.uniqueIntentKey}, ${input.type}::commerce."JobType", ${input.entityId}::uuid,
            ${JSON.stringify(input.payload ?? {})}::jsonb, ${input.dueAt ?? now()}, 'READY'::commerce."JobState")
    ON CONFLICT (unique_intent_key) DO NOTHING`;
}

/** Re-arm an existing recurring job (e.g. a payment status check) for a new due time. */
export async function rescheduleJob(tx: Tx, uniqueIntentKey: string, dueAt: Date): Promise<void> {
  await tx.$executeRaw`
    UPDATE commerce.outbox_jobs
       SET state = 'RETRY_DUE'::commerce."JobState", due_at = ${dueAt}, lease_until = NULL, lease_owner = NULL,
           updated_at = ${now()}
     WHERE unique_intent_key = ${uniqueIntentKey} AND state IN ('SUCCEEDED', 'RETRY_DUE', 'READY', 'NEEDS_REVIEW')`;
}

export type ClaimedJob = Pick<OutboxJob, "id" | "type" | "entityId" | "payload" | "attempts" | "uniqueIntentKey"> & {
  leaseOwner: string;
};

/**
 * The most rows of deferred types (see deferred.ts) one claim, or one worker run, may take: half the
 * batch, at least one. Their deferring handler only parks them again, so during a rollback they must
 * never crowd out live work (M2a final-review carry-over).
 */
export function deferredClaimLimit(batchSize: number): number {
  return Math.max(1, Math.floor(batchSize / 2));
}

type JobRow = { id: string; type: JobType; entity_id: string; payload: unknown; attempts: number; unique_intent_key: string };

/**
 * Claims due jobs in two passes: live types first, up to the whole batch, then deferred types into
 * whatever room is left, never more than `deferredLimit` (default `deferredClaimLimit(batchSize)`).
 * So a due live job is never left out of a batch by older deferred rows. `onlyJobId` claims that one
 * job, whichever pass it falls in.
 */
export async function claimDueJobs(input: {
  batchSize: number;
  leaseSeconds: number;
  owner: string;
  onlyJobId?: string;
  /** Types still served by a deferring handler (default: the current set). A row parked as HANDLER_NOT_ENABLED whose type is not in this list has just been activated, so its first real claim starts a fresh attempt count, once. */
  deferredTypes?: readonly string[];
  /** The most deferred-type rows this claim may take (default: deferredClaimLimit(batchSize)). */
  deferredLimit?: number;
  /** Long-running types (a page of storage calls): claimed in their own pass, after live jobs, at most `heavyLimit`. */
  heavyTypes?: readonly string[];
  /** Default: no limit, as a live type. */
  heavyLimit?: number;
}): Promise<ClaimedJob[]> {
  const at = now();
  const deferredTypes = [...(input.deferredTypes ?? DEFERRED_JOB_TYPES)];
  const heavyTypes = [...(input.heavyTypes ?? [])];
  const leaseUntil = addSeconds(at, input.leaseSeconds);
  // heavy: true = only heavy types, false = none of them, null = either.
  const claim = (deferred: boolean, limit: number, heavy: boolean | null = false) => db().$queryRaw<JobRow[]>`
    UPDATE commerce.outbox_jobs AS j
       SET state = 'LEASED'::commerce."JobState", lease_until = ${leaseUntil}, lease_owner = ${input.owner},
           attempts = CASE WHEN j.last_error_code = 'HANDLER_NOT_ENABLED' AND j.type::text <> ALL(${deferredTypes}::text[])
                           THEN 1 ELSE j.attempts + 1 END,
           -- Clear the deferral marker in the same statement, so the budget resets once even if this claim is never settled.
           last_error_code = CASE WHEN j.last_error_code = 'HANDLER_NOT_ENABLED' AND j.type::text <> ALL(${deferredTypes}::text[])
                                  THEN NULL ELSE j.last_error_code END,
           last_error_at = CASE WHEN j.last_error_code = 'HANDLER_NOT_ENABLED' AND j.type::text <> ALL(${deferredTypes}::text[])
                                THEN NULL ELSE j.last_error_at END,
           updated_at = ${at}
     WHERE j.id IN (
       SELECT id FROM commerce.outbox_jobs
        WHERE ((state IN ('READY', 'RETRY_DUE') AND due_at <= ${at})
           OR (state = 'LEASED' AND lease_until < ${at}))
          AND (${input.onlyJobId ?? null}::uuid IS NULL OR id = ${input.onlyJobId ?? null}::uuid)
          AND (type::text = ANY(${deferredTypes}::text[])) = ${deferred}
          AND (${heavy}::boolean IS NULL OR (type::text = ANY(${heavyTypes}::text[])) = ${heavy}::boolean)
        ORDER BY due_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
    RETURNING j.id, j.type, j.entity_id, j.payload, j.attempts, j.unique_intent_key`;
  const live = input.batchSize > 0 ? await claim(false, input.batchSize) : [];
  const heavyRoom = Math.min(input.batchSize - live.length, input.heavyLimit ?? Number.MAX_SAFE_INTEGER);
  const heavy = heavyTypes.length > 0 && heavyRoom > 0 ? await claim(false, heavyRoom, true) : [];
  const room = Math.min(input.batchSize - live.length - heavy.length, input.deferredLimit ?? deferredClaimLimit(input.batchSize));
  const rows = [...live, ...heavy, ...(room > 0 ? await claim(true, room, null) : [])];
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    entityId: r.entity_id,
    payload: r.payload as OutboxJob["payload"],
    attempts: r.attempts,
    uniqueIntentKey: r.unique_intent_key,
    leaseOwner: input.owner,
  }));
}

export type JobOutcome =
  | { kind: "DONE" }
  | { kind: "RETRY"; afterSeconds: number; errorCode?: string }
  | { kind: "NEEDS_REVIEW"; errorCode: string };

/** Record an outcome only if this worker still owns the lease. */
export async function settleJob(job: ClaimedJob, outcome: JobOutcome, maxAttempts = 50): Promise<boolean> {
  const at = now();
  if (outcome.kind === "DONE") {
    const n = await db().$executeRaw`
      UPDATE commerce.outbox_jobs
         SET state = 'SUCCEEDED'::commerce."JobState", completed_at = ${at}, lease_until = NULL, updated_at = ${at}
       WHERE id = ${job.id}::uuid AND lease_owner = ${job.leaseOwner} AND state = 'LEASED'`;
    return n === 1;
  }
  const exhausted = outcome.kind === "NEEDS_REVIEW" || job.attempts >= maxAttempts;
  const due = outcome.kind === "RETRY" ? addSeconds(at, outcome.afterSeconds) : at;
  const code = outcome.kind === "NEEDS_REVIEW" ? outcome.errorCode : (outcome.errorCode ?? null);
  const n = await db().$executeRaw`
    UPDATE commerce.outbox_jobs
       SET state = ${exhausted ? "NEEDS_REVIEW" : "RETRY_DUE"}::commerce."JobState",
           due_at = ${due}, lease_until = NULL, lease_owner = NULL,
           last_error_code = ${code}, last_error_at = ${code ? at : null}, updated_at = ${at}
     WHERE id = ${job.id}::uuid AND lease_owner = ${job.leaseOwner} AND state = 'LEASED'`;
  return n === 1;
}

/** Exponential backoff with jitter, bounded. */
export function backoffSeconds(attempt: number, baseSeconds = 5, capSeconds = 600): number {
  const exp = Math.min(capSeconds, baseSeconds * 2 ** Math.max(0, attempt - 1));
  return Math.max(1, Math.round(exp * (0.75 + Math.random() * 0.5)));
}
