import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { claimDueJobs, deferredClaimLimit, enqueueJob } from "@/modules/jobs/outbox";
import { handlePaymentCheck } from "@/modules/payments/handlers";
import { registerJobHandler, runDueJobs } from "@/modules/jobs/worker";
import { DEFERRED_JOB_TYPES, deferredHandler, leaveDeferredSetForTests, restoreDeferredSetForTests } from "@/modules/jobs/deferred";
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

  async function seedRow(type: string, state: "NEEDS_REVIEW" | "LEASED") {
    await ownerQuery(
      `INSERT INTO commerce.outbox_jobs (unique_intent_key, type, entity_id, payload, due_at, state, lease_owner, lease_until, last_error_code)
       VALUES ($1, $2::commerce."JobType", $3::uuid, '{}'::jsonb, now(), $4::commerce."JobState", $5, $6, 'SEEDED')`,
      [key(), type, randomUUID(), state, state === "LEASED" ? "dead-worker" : null, state === "LEASED" ? new Date(Date.now() - 120_000) : null],
    );
  }

  it("deferred-type rows in review or with an expired lease raise no alert", async () => {
    const before = await opsSummary();
    for (const type of DEFERRED_JOB_TYPES) {
      await seedRow(type, "NEEDS_REVIEW");
      await seedRow(type, "LEASED");
    }
    const after = await opsSummary();
    expect(after.jobs).toEqual(before.jobs);
    expect(after.alerts).toEqual(before.alerts);
  });

  it("live-type rows in review or with an expired lease still raise their alerts", async () => {
    await seedRow("KYC_PURGE", "NEEDS_REVIEW");
    await seedRow("KYC_PURGE", "LEASED");
    const summary = await opsSummary();
    expect(summary.jobs).toMatchObject({ needsReview: 1, staleLeases: 1 });
    expect(summary.alerts).toEqual(expect.arrayContaining(["JOBS_NEED_REVIEW", "STALE_JOB_LEASES"]));
  });

  describe("activation of a deferred type", () => {
    const TYPE = "VENDOR_PAYOUT_EXECUTE" as const;
    const original = [...DEFERRED_JOB_TYPES];
    afterEach(() => {
      restoreDeferredSetForTests(original);
      registerJobHandler(TYPE, deferredHandler());
    });

    async function parkedAfter60Deferrals() {
      const intent = await enqueue(TYPE);
      for (let i = 0; i < 60; i++) {
        advanceSeconds(21_601);
        await runDueJobs({ batchSize: 1, maxRuntimeMs: 5_000 });
      }
      expect(await row(intent)).toMatchObject({ attempts: 60, last_error_code: "HANDLER_NOT_ENABLED" });
      return intent;
    }

    it("the real handler gets a fresh retry budget: RETRY once, then DONE", async () => {
      const intent = await parkedAfter60Deferrals();
      let calls = 0;
      leaveDeferredSetForTests(TYPE);
      registerJobHandler(TYPE, async () => (++calls === 1 ? { kind: "RETRY", afterSeconds: 5, errorCode: "TRANSIENT" } : { kind: "DONE" }));
      advanceSeconds(21_601);
      await runDueJobs({ batchSize: 1, maxRuntimeMs: 5_000 });
      expect(await row(intent)).toMatchObject({ state: "RETRY_DUE", attempts: 1, last_error_code: "TRANSIENT" });
      advanceSeconds(10);
      await runDueJobs({ batchSize: 1, maxRuntimeMs: 5_000 });
      expect(await row(intent)).toMatchObject({ state: "SUCCEEDED", attempts: 2 });
    });

    it("the budget resets once even when the first live claim is never settled", async () => {
      const intent = await parkedAfter60Deferrals();
      leaveDeferredSetForTests(TYPE);
      registerJobHandler(TYPE, async () => ({ kind: "RETRY", afterSeconds: 5, errorCode: "TRANSIENT" }));
      advanceSeconds(21_601);
      const first = await claimDueJobs({ batchSize: 1, leaseSeconds: 60, owner: "worker-a" });
      expect(first).toHaveLength(1);
      expect(first[0]!.attempts).toBe(1);
      advanceSeconds(61);
      const second = await claimDueJobs({ batchSize: 1, leaseSeconds: 60, owner: "worker-b" });
      expect(second[0]!.attempts).toBe(2);
      expect(await row(intent)).toMatchObject({ state: "LEASED", attempts: 2, last_error_code: null });
    });

    it("a direct claim that omits the deferred list never resets a still-deferred row", async () => {
      const intent = await parkedAfter60Deferrals();
      advanceSeconds(21_601);
      const [job] = await claimDueJobs({ batchSize: 1, leaseSeconds: 60, owner: "worker-a" });
      expect(job!.attempts).toBe(61);
      expect(await row(intent)).toMatchObject({ last_error_code: "HANDLER_NOT_ENABLED" });
    });

    it("an ordinary retry still exhausts at the normal limit after activation", async () => {
      const intent = await parkedAfter60Deferrals();
      leaveDeferredSetForTests(TYPE);
      registerJobHandler(TYPE, async () => ({ kind: "RETRY", afterSeconds: 5, errorCode: "TRANSIENT" }));
      for (let i = 0; i < 49; i++) {
        advanceSeconds(i === 0 ? 21_601 : 10);
        await runDueJobs({ batchSize: 1, maxRuntimeMs: 5_000 });
      }
      expect(await row(intent)).toMatchObject({ state: "RETRY_DUE", attempts: 49 });
      advanceSeconds(10);
      await runDueJobs({ batchSize: 1, maxRuntimeMs: 5_000 });
      expect(await row(intent)).toMatchObject({ state: "NEEDS_REVIEW", attempts: 50, last_error_code: "TRANSIENT" });
    });
  });

  it("an overdue job of a live type still raises the backlog alert", async () => {
    await transaction((tx) => enqueueJob(tx, { type: "KYC_PURGE", uniqueIntentKey: key(), entityId: randomUUID() }));
    advanceSeconds(3_600);
    const summary = await opsSummary();
    expect(summary.jobs.due).toBe(1);
    expect(summary.alerts).toContain("JOB_BACKLOG");
  });

  // M2a final-review carry-over (ruling in the M2a ledger): VENDOR_PUSH_SEND is the first type to leave
  // the deferred set, so during a rollback deferred rows may pile up. They must never fill a whole batch
  // ahead of a live job, and their share of one run is bounded.
  describe("queue fairness", () => {
    afterEach(() => registerJobHandler("PAYMENT_CHECK", handlePaymentCheck));

    async function backlog(count: number) {
      const intents: string[] = [];
      for (let i = 0; i < count; i++) intents.push(await enqueue("VENDOR_PAYOUT_EXECUTE"));
      advanceSeconds(60);
      const payment = key();
      // Due later than every deferred row, so due-time order alone would leave it out of the batch.
      await transaction((tx) => enqueueJob(tx, { type: "PAYMENT_CHECK", uniqueIntentKey: payment, entityId: randomUUID() }));
      return { intents, payment };
    }

    it("claims a due payment job in the same run as more due deferred rows than the batch size", async () => {
      const { payment } = await backlog(15);
      let ran = 0;
      registerJobHandler("PAYMENT_CHECK", async () => (ran++, { kind: "DONE" }));
      const result = await runDueJobs({ batchSize: 10, maxRuntimeMs: 5_000 });
      expect(ran).toBe(1);
      expect(await row(payment)).toMatchObject({ state: "SUCCEEDED", attempts: 1 });
      // The deferred share of one run is bounded; the rest wait for the next run.
      expect(result.claimed).toBe(1 + deferredClaimLimit(10));
      expect(await db().outboxJob.count({ where: { type: "VENDOR_PAYOUT_EXECUTE", state: "READY" } })).toBe(15 - deferredClaimLimit(10));
    });

    it("a direct claim puts live jobs first and keeps the deferred share bounded", async () => {
      const { payment } = await backlog(15);
      const jobs = await claimDueJobs({ batchSize: 10, leaseSeconds: 60, owner: "worker-a" });
      expect(jobs[0]).toMatchObject({ type: "PAYMENT_CHECK", uniqueIntentKey: payment });
      expect(jobs.filter((job) => job.type === "VENDOR_PAYOUT_EXECUTE")).toHaveLength(deferredClaimLimit(10));
    });

    it("deferred rows still fill the run when no live job is due, up to their share", async () => {
      await backlog(15);
      registerJobHandler("PAYMENT_CHECK", async () => ({ kind: "DONE" }));
      await runDueJobs({ batchSize: 10, maxRuntimeMs: 5_000 });
      advanceSeconds(1);
      const second = await runDueJobs({ batchSize: 10, maxRuntimeMs: 5_000 });
      expect(second.claimed).toBe(deferredClaimLimit(10));
    });

    it("a targeted claim still runs exactly that job, deferred or live", async () => {
      const { intents, payment } = await backlog(3);
      const target = await db().outboxJob.findUniqueOrThrow({ where: { uniqueIntentKey: intents[2]! } });
      const [only] = await claimDueJobs({ batchSize: 1, leaseSeconds: 60, owner: "worker-a", onlyJobId: target.id });
      expect(only).toMatchObject({ id: target.id, type: "VENDOR_PAYOUT_EXECUTE" });
      const live = await db().outboxJob.findUniqueOrThrow({ where: { uniqueIntentKey: payment } });
      let ran = 0;
      registerJobHandler("PAYMENT_CHECK", async () => (ran++, { kind: "DONE" }));
      const result = await runDueJobs({ batchSize: 1, maxRuntimeMs: 5_000, onlyJobId: live.id });
      expect(result).toMatchObject({ claimed: 1, completed: 1 });
      expect(ran).toBe(1);
    });
  });
});
