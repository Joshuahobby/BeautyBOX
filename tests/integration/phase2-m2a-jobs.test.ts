import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { enqueueJob } from "@/modules/jobs/outbox";
import { runDueJobs } from "@/modules/jobs/worker";
import { DEFERRED_JOB_TYPES } from "@/modules/jobs/deferred";
import { opsSummary } from "@/modules/ops/summary";
import { advanceSeconds, key, ownerQuery, resetDatabase } from "./harness";

// Phase 2 M2a: job types that later milestones enqueue already have deferring handlers.
// A deferring job is looked at again every 6 hours, never completes, never exhausts, and
// never raises an operator alert.

beforeEach(async () => {
  await resetDatabase();
});

async function enqueue(type: (typeof DEFERRED_JOB_TYPES)[number]) {
  const intent = key();
  await transaction((tx) => enqueueJob(tx, { type, uniqueIntentKey: intent, entityId: randomUUID() }));
  return intent;
}

async function row(intent: string) {
  const { rows } = await ownerQuery(
    "SELECT state, attempts, last_error_code FROM commerce.outbox_jobs WHERE unique_intent_key = $1",
    [intent],
  );
  return rows[0] as { state: string; attempts: number; last_error_code: string | null };
}

describe("deferring job handlers", () => {
  it("a deferred job survives 60 claims", async () => {
    const intent = await enqueue("VENDOR_PAYOUT_EXECUTE");
    for (let i = 0; i < 60; i++) {
      advanceSeconds(21_601);
      await runDueJobs({ batchSize: 1, maxRuntimeMs: 5_000 });
    }
    expect(await row(intent)).toMatchObject({ state: "RETRY_DUE", attempts: 60, last_error_code: "HANDLER_NOT_ENABLED" });
  });

  it("every deferred type stays RETRY_DUE after a run", async () => {
    const intents = new Map<string, string>();
    for (const type of DEFERRED_JOB_TYPES) intents.set(type, await enqueue(type));
    await runDueJobs({ batchSize: 10, maxRuntimeMs: 5_000 });
    for (const [type, intent] of intents) {
      expect(await row(intent), type).toMatchObject({ state: "RETRY_DUE", last_error_code: "HANDLER_NOT_ENABLED" });
    }
  });

  it("ops summary is unchanged by deferred jobs", async () => {
    const before = await opsSummary();
    for (const type of DEFERRED_JOB_TYPES) await enqueue(type);
    await runDueJobs({ batchSize: 10, maxRuntimeMs: 5_000 });
    // Long past due: a deferring job waiting for its next look must not read as a backlog.
    advanceSeconds(21_601 + 3_600);
    const after = await opsSummary();
    expect(after.jobs).toMatchObject({ due: 0, oldestDueSeconds: 0, needsReview: 0, staleLeases: 0 });
    expect(after.alerts).toEqual(before.alerts);
    expect(after.alerts).not.toContain("JOB_BACKLOG");
    expect(after.alerts).not.toContain("JOBS_NEED_REVIEW");
    expect(await db().outboxJob.count({ where: { state: "RETRY_DUE" } })).toBe(DEFERRED_JOB_TYPES.length);
  });

  it("an overdue job of a live type still raises the backlog alert", async () => {
    await transaction((tx) => enqueueJob(tx, { type: "KYC_PURGE", uniqueIntentKey: key(), entityId: randomUUID() }));
    advanceSeconds(3_600);
    const summary = await opsSummary();
    expect(summary.jobs.due).toBe(1);
    expect(summary.alerts).toContain("JOB_BACKLOG");
  });
});
