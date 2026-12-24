import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient, db, setDbForTests, transaction, type Tx } from "@/server/db";
import type { PrismaClient } from "@/generated/prisma/client";
import { encryptField } from "@/server/crypto";
import { setAdaptersForTests } from "@/adapters/registry";
import { FakePaymentAdapter } from "@/adapters/payments/fake";
import type { InitiationResult, RefundRequest, RefundStatus } from "@/adapters/payments/types";
import type { Actor } from "@/modules/audit/audit";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { MAX_PICKUP_CODE_ATTEMPTS, decryptPickupCode } from "@/modules/fulfillment/pickup-code";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import {
  acceptVendorOrder, confirmStopPickupByCode, ensureStopsForOrder, markVendorOrderReady, setOrderComplaintPayoutPause, splitOverrideFulfillment,
} from "@/modules/fulfillment/stops";
import type { ClaimedJob, JobOutcome } from "@/modules/jobs/outbox";
import { sellerBalances } from "@/modules/ledger/ledger";
import {
  SHOPPER_CHOICE_AUTO_CANCELLED, SHOPPER_CHOICE_RESPONDED, handleOrderChoiceDeadline, orderChoiceDeadlineKey, respondToShopperChoice,
} from "@/modules/orders/choice";
import { handleVendorOrderSlaCheck, vendorOrderSlaKey } from "@/modules/orders/sla";
import { VENDOR_ORDER_CANCELLED, cancelVendorOrder } from "@/modules/orders/slice-commands";
import { PAYOUT_HOLD_EVALUATED_ACTION } from "@/modules/payouts/hold";
import { PayoutRefusal, reservePayout } from "@/modules/payouts/payouts";
import { resolveRefundMismatch } from "@/modules/refunds/mismatch";
import { decideRefund, requestRefund } from "@/modules/refunds/refunds";
import { now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import type { StaffIdentity } from "@/modules/staff/identity";
import type { VendorContext } from "@/modules/vendors/identity";
import { seedThirdPartyOrder, staffIdentity, type ThirdPartySellerSeed } from "./vendor-helpers";
import { advanceSeconds, drainJobs, key, ledgerMismatches, ownerQuery, resetDatabase, seedShop, settleAndDrain } from "./harness";

// Phase 2 M3b-1 Task 9: the exit-gate races of the marketplace engine. As in the M3a races, the
// commands run at the same time through a pool of 3 connections, so they queue for connections as
// well as for row locks. Each must win cleanly or be refused with a domain error, the global lock
// order (DR-011) must never deadlock, and the slices, the money and the stock must add up afterwards.
// Real PostgreSQL and domain code; third-party orders are synthetic fixtures (marketplace off).

const HOUR = 3_600_000;
const MINUTE = 60_000;

let ops: StaffIdentity;
let finance: StaffIdentity;
let opsActor: Actor;

/** The provider settles every refund at once, but reports `shortBy` RWF less than was approved. */
class ShortPaysRefunds extends FakePaymentAdapter {
  private readonly amounts = new Map<string, number>();
  constructor(private readonly shortBy: number) {
    super();
  }
  override async initiateRefund(request: RefundRequest): Promise<InitiationResult> {
    this.amounts.set(request.refundId, request.amountRwf);
    return { kind: "ACCEPTED", providerStatus: "ACCEPTED" };
  }
  override async getRefund(refundId: string): Promise<RefundStatus> {
    const amountRwf = this.amounts.get(refundId);
    if (amountRwf === undefined) return { kind: "NOT_FOUND" };
    return {
      kind: "SUCCEEDED", providerStatus: "COMPLETED", amountRwf: amountRwf - this.shortBy, currency: "RWF",
      evidence: { ref: `test:refund:${refundId}`, observedAt: now().toISOString() },
    };
  }
}

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  ops = await staffIdentity("OPERATIONS");
  finance = await staffIdentity("FINANCE");
  opsActor = { type: "STAFF", id: ops.staffId };
});

afterEach(() => {
  setAdaptersForTests({});
});

// ---------------------------------------------------------------------------------------------
// A pool of 3 that records every transaction error, including the ones transaction() retries.

type TxErrorLog = { deadlocks: number; lockTimeouts: number; serialization: number; statementTimeouts: number; domain: Record<string, number>; other: string[] };
const emptyLog = (): TxErrorLog => ({ deadlocks: 0, lockTimeouts: 0, serialization: 0, statementTimeouts: 0, domain: {}, other: [] });

function recordTxError(log: TxErrorLog, error: unknown) {
  if (error instanceof DomainError) {
    log.domain[error.code] = (log.domain[error.code] ?? 0) + 1;
    return;
  }
  const meta = (error as { meta?: { code?: string } }).meta;
  const text = `${(error as { code?: string }).code ?? ""} ${meta?.code ?? ""} ${error instanceof Error ? error.message : String(error)}`;
  if (/40P01|deadlock detected/i.test(text)) log.deadlocks++;
  else if (/55P03|lock timeout|could not obtain lock/i.test(text)) log.lockTimeouts++;
  else if (/57014|statement timeout/i.test(text)) log.statementTimeouts++;
  else if (/40001|P2034|could not serialize/i.test(text)) log.serialization++;
  else log.other.push(text.slice(0, 300));
}

/** Database-wide deadlock count. Backends flush their statistics when they exit. */
async function deadlockStat(): Promise<number> {
  const result = await ownerQuery("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()");
  return Number(result.rows[0].deadlocks);
}

/** Runs fn with db() served by a fresh pool of 3 connections; returns what it saw. */
async function underPool3<T>(fn: () => Promise<T>): Promise<{ value: T; log: TxErrorLog; deadlockStatDelta: number }> {
  const original = db();
  const client = createPrismaClient(process.env.DATABASE_URL!, 3);
  const log = emptyLog();
  const recorded = new Proxy(client, {
    get(target, prop) {
      if (prop === "$transaction") {
        return async (...args: unknown[]) => {
          try {
            return await (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
          } catch (error) {
            recordTxError(log, error);
            throw error;
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as PrismaClient;
  // Open all three connections first, so the raced calls meet on row locks, not on connecting.
  await Promise.all(Array.from({ length: 3 }, () => client.$queryRaw`SELECT pg_sleep(0.02)::text`));
  const before = await deadlockStat();
  setDbForTests(recorded);
  let value: T;
  try {
    value = await fn();
  } finally {
    setDbForTests(original);
    await client.$disconnect();
  }
  // The pool's backends have exited and flushed their counters; give the collector a moment.
  await new Promise((r) => setTimeout(r, 250));
  return { value, log, deadlockStatDelta: (await deadlockStat()) - before };
}

/** What one raced call ended with: "ok", a domain refusal code, or the raw failure. */
type Outcome<T = unknown> = { ok: true; value: T } | { ok: false; code: string | null; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Outcome<T>> =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, code: error instanceof DomainError ? error.code : null, error }),
  );
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (maxMs = 15) => wait(Math.floor(Math.random() * maxMs));
const describeFailure = (o: Outcome) => (o.ok ? "ok" : o.error instanceof Error ? `${o.error.name}: ${o.error.message}` : String(o.error));
const payoutLabel = (o: Outcome) => (o.ok ? "ok" : o.error instanceof PayoutRefusal ? o.error.payoutCode : o.code ?? "UNEXPECTED");

/**
 * Keeps a two-sided race close. The sides do different work before they reach the lock, so with equal
 * starts one of them can win every round. After each round the winner gets a handicap: it doubles
 * until the other side wins, then halves around the crossing point. Both endings therefore come up
 * on a fast or a slow machine, and most rounds are run where the two sides nearly meet.
 */
class Stagger {
  private offsetMs = 0;
  private stepMs = 8;
  private last: "first" | "second" | null = null;
  /** How long each side waits before it starts, this round. */
  get firstMs() {
    return Math.max(0, this.offsetMs);
  }
  get secondMs() {
    return Math.max(0, -this.offsetMs);
  }
  won(side: "first" | "second") {
    if (this.last !== null) this.stepMs = this.last === side ? this.stepMs * 2 : Math.max(4, this.stepMs / 2);
    this.last = side;
    this.offsetMs = Math.max(-400, Math.min(400, this.offsetMs + (side === "first" ? this.stepMs : -this.stepMs)));
  }
}

/** Adds up one race's rounds: the outcomes by command, and every transaction error the pool saw. */
class RaceTally {
  private readonly log = emptyLog();
  private readonly counts: Record<string, Record<string, number>> = {};
  private readonly failures: string[] = [];
  private statDelta = 0;
  constructor(private readonly name: string) {}

  count(op: string, outcome: string) {
    this.counts[op] ??= {};
    this.counts[op][outcome] = (this.counts[op][outcome] ?? 0) + 1;
  }
  of(op: string, outcome: string) {
    return this.counts[op]?.[outcome] ?? 0;
  }
  /** Counts the outcome. A failure that is not a domain refusal fails the race. */
  outcome(op: string, o: Outcome, text = o.ok ? "ok" : o.code ?? "UNEXPECTED") {
    this.count(op, text);
    if (!o.ok && o.code === null) this.failures.push(`${op}: ${describeFailure(o)}`);
  }
  ran(run: { log: TxErrorLog; deadlockStatDelta: number }) {
    this.log.deadlocks += run.log.deadlocks;
    this.log.lockTimeouts += run.log.lockTimeouts;
    this.log.statementTimeouts += run.log.statementTimeouts;
    this.log.serialization += run.log.serialization;
    this.log.other.push(...run.log.other);
    for (const [code, n] of Object.entries(run.log.domain)) this.log.domain[code] = (this.log.domain[code] ?? 0) + n;
    this.statDelta += run.deadlockStatDelta;
  }
  /** Prints the totals, then requires no deadlock, no timeout and no unexpected error in any round. */
  expectClean() {
    const { deadlocks, lockTimeouts, statementTimeouts, serialization, domain, other } = this.log;
    console.log(`[races] ${this.name}: outcomes ${JSON.stringify(this.counts)}`);
    console.log(
      `[races] ${this.name}: deadlocks ${deadlocks}, pg_stat deadlocks +${this.statDelta}, lock timeouts ${lockTimeouts}, statement timeouts ${statementTimeouts}, ` +
        `serialization retries ${serialization}, unexpected ${other.length + this.failures.length}, domain refusals ${JSON.stringify(domain)}`,
    );
    expect(this.failures, "calls that failed with something other than a domain refusal").toEqual([]);
    expect(other, "unclassified transaction errors").toEqual([]);
    expect({ deadlocks, statDelta: this.statDelta, lockTimeouts, statementTimeouts, serialization }).toEqual({
      deadlocks: 0, statDelta: 0, lockTimeouts: 0, statementTimeouts: 0, serialization: 0,
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Fixtures.

const SHOP_A: ThirdPartySellerSeed = { subtotalRwf: 4_000n, lines: [{ quantity: 2, unitPriceRwf: 2_000n }], legDeliveryRwf: 1_500n };
const SHOP_B: ThirdPartySellerSeed = { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n };
/** BeautyBOX's own goods: small enough that cancelling them never opens the shopper's choice (F1). */
const OWN: ThirdPartySellerSeed = { subtotalRwf: 3_000n, lines: [{ quantity: 3, unitPriceRwf: 1_000n }], legDeliveryRwf: 1_500n, firstParty: true };

const orderOf = (orderId: string) => db().order.findUniqueOrThrow({ where: { id: orderId } });
const sliceOf = (id: string) => db().vendorOrder.findUniqueOrThrow({ where: { id } });
const stopOf = (vendorOrderId: string) => db().fulfillmentStop.findFirstOrThrow({ where: { vendorOrderId } });
const auditCount = (entityId: string, action: string) => db().auditEvent.count({ where: { entityId, action } });
const partialCancelsOf = (orderId: string) =>
  db().refundObligation.findMany({ where: { orderId, source: "PARTIAL_CANCEL" }, select: { vendorOrderId: true, amountRwf: true, dedupeKey: true } });

/** Moves the test clock to an instant. The clock keeps running, so later reads are a little after it. */
const setNow = (at: Date) => advanceSeconds((at.getTime() - now().getTime()) / 1000);

/** Plans the first rider trip and one pickup stop per live slice, as payment success does. */
async function planStops(orderId: string) {
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await lockOrderAggregate(tx, orderId);
    const fulfillment = await ensurePrimaryFulfillment(tx, orderId);
    await ensureStopsForOrder(tx, orderId, fulfillment.id);
  });
}

/** The shop's own signed-in owner, as the seller app sends it. */
async function vendorOf(sellerId: string): Promise<VendorContext> {
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId }, include: { seller: true } });
  return {
    authUserId: member.authUserId, email: member.email, membershipId: member.id, sellerId: member.sellerId, role: member.role,
    mfaState: member.mfaState, sellerStatus: member.seller.status, sellerSlug: member.seller.slug, sessionId: randomUUID(),
    credentialEpoch: member.credentialEpoch, aal: "aal2", amrMethods: ["password", "totp"], passwordVerifiedAt: null, totpVerifiedAt: null,
    firstFactor: "password", oauthVerifiedAt: null, providers: ["email"], ipHash: "test", userAgentHash: "test",
  };
}

async function command(orderId: string, cmd: Record<string, unknown>) {
  const { version } = await orderOf(orderId);
  await applyOrderCommand(ops, orderId, { ...cmd, expectedVersion: version } as OrderCommand, key(), null);
}

/** The shop accepts and packs its slice, leaving the stop READY_FOR_PICKUP. */
async function acceptAndPack(orderId: string, vendorOrderId: string, sellerId: string) {
  const vendor = await vendorOf(sellerId);
  await acceptVendorOrder(vendor, { orderId, vendorOrderId, expectedOrderVersion: (await orderOf(orderId)).version }, key(), null);
  await markVendorOrderReady(vendor, { orderId, vendorOrderId, expectedOrderVersion: (await orderOf(orderId)).version }, key(), null);
  return vendor;
}

const codeOf = async (vendorOrderId: string) => decryptPickupCode((await stopOf(vendorOrderId)).pickupCodeEncrypted!);

const claimed = (type: ClaimedJob["type"], entityId: string, uniqueIntentKey: string): ClaimedJob => ({
  id: randomUUID(), type, entityId, payload: {}, attempts: 1, uniqueIntentKey, leaseOwner: "race",
});

/** Runs a job handler as the worker would, again after each RETRY, until it is finished with. */
async function runJob(handler: (job: ClaimedJob) => Promise<JobOutcome>, job: ClaimedJob): Promise<{ last: JobOutcome; runs: number }> {
  let last: JobOutcome = { kind: "DONE" };
  for (let runs = 1; runs <= 5; runs++) {
    last = await handler(job);
    if (last.kind !== "RETRY") return { last, runs };
  }
  return { last, runs: 5 };
}

/** Sends a command again with the fresh version while the other command keeps changing the order first. */
async function untilSettled(orderId: string, op: (version: number) => Promise<unknown>, startAfterMs = 0): Promise<Outcome> {
  let last: Outcome = { ok: false, code: null, error: new Error("never ran") };
  await wait(startAfterMs);
  for (let i = 0; i < 6; i++) {
    await jitter();
    last = await settle(op((await orderOf(orderId)).version));
    if (last.ok || last.code !== "VERSION_CONFLICT") return last;
  }
  return last;
}

type Lot = { lotId: string; seeded: number; onHand: number; committed: number; reserved: number; ship: number; uncommit: number; other: number; allocations: string[] };

/** The stock of each slice of the order, one seeded lot per line, with its movements and allocations. */
async function stockOf(orderId: string, sellerId: string): Promise<Lot> {
  const line = await db().orderLine.findFirstOrThrow({ where: { orderId, variant: { product: { sellerId } } }, include: { allocations: true } });
  const lot = await db().inventoryLot.findFirstOrThrow({ where: { variantId: line.variantId }, include: { movements: true } });
  const moves = (type: string) => lot.movements.filter((m) => m.type === type).length;
  const moved = lot.movements.filter((m) => m.orderId === orderId);
  return {
    lotId: lot.id, seeded: line.quantity, onHand: lot.quantityOnHand, committed: lot.committedQty, reserved: lot.reservedQty,
    ship: moves("SHIP"), uncommit: moves("UNCOMMIT"), other: moved.filter((m) => !["COMMIT", "SHIP", "UNCOMMIT"].includes(m.type)).length,
    allocations: line.allocations.map((a) => `${a.state}:${a.quantity}`),
  };
}

/** Where a slice's units must be: with the rider, back on the shelf, or still set aside. Moved at most once. */
function expectStock(lot: Lot, where: "SHIPPED" | "RELEASED" | "COMMITTED", label: string) {
  const { seeded } = lot;
  expect(lot, label).toEqual({
    lotId: lot.lotId, seeded,
    onHand: where === "SHIPPED" ? 0 : seeded,
    committed: where === "COMMITTED" ? seeded : 0,
    reserved: 0,
    ship: where === "SHIPPED" ? 1 : 0,
    uncommit: where === "RELEASED" ? 1 : 0,
    other: 0,
    allocations: [`${where}:${seeded}`],
  });
}

// ---------------------------------------------------------------------------------------------

describe("the recorder itself", () => {
  it("sees a deadlock that transaction() retries silently, a lock timeout and a statement timeout", async () => {
    // Without this control, a recorder that missed them would report the same zeros as a clean race.
    const { sellerIds: [one, two] } = await seedThirdPartyOrder({ sellers: [SHOP_A, SHOP_B] });
    const lock = (tx: Tx, id: string) => tx.$queryRaw`SELECT id FROM commerce.sellers WHERE id = ${id}::uuid FOR UPDATE`;
    const inOrder = (first: string, second: string) =>
      transaction(async (tx) => {
        await lock(tx, first);
        await wait(150);
        await lock(tx, second);
      });
    // Opposite orders, against DR-011: PostgreSQL kills one, and transaction() runs it again.
    const crossed = await underPool3(() => Promise.all([settle(inOrder(one!, two!)), settle(inOrder(two!, one!))]));
    expect(crossed.value.map((o) => o.ok)).toEqual([true, true]);
    expect(crossed.log.deadlocks).toBeGreaterThan(0);
    expect(crossed.deadlockStatDelta).toBe(crossed.log.deadlocks);

    const timedOut = await underPool3(() =>
      Promise.all([
        settle(transaction(async (tx) => { await lock(tx, one!); await wait(500); })),
        (async () => {
          await wait(150);
          return settle(transaction(async (tx) => { await tx.$executeRaw`SET LOCAL lock_timeout = '50ms'`; await lock(tx, one!); }));
        })(),
        settle(transaction(async (tx) => { await tx.$executeRaw`SET LOCAL statement_timeout = '50ms'`; await tx.$queryRaw`SELECT pg_sleep(1)::text`; })),
      ]),
    );
    expect(timedOut.value.map((o) => o.ok)).toEqual([true, false, false]);
    expect(timedOut.log).toMatchObject({ deadlocks: 0, lockTimeouts: 1, statementTimeouts: 1, other: [] });
  }, 60_000);
});

describe("VENDOR_ORDER_SLA_CHECK at minute 60 racing acceptVendorOrder", () => {
  it("the shop's accept or the automatic cancel wins, never both, 10 rounds", async () => {
    const ROUNDS = 10;
    const race = new RaceTally(`SLA cancel vs accept, ${ROUNDS} rounds`);
    const stagger = new Stagger(); // first = accept, second = the job
    for (let round = 0; round < ROUNDS; round++) {
      // Cancelling shop A (4,000 of 10,000) does not open the shopper's choice, so the order goes on.
      const seeded = await seedThirdPartyOrder({ sellers: [SHOP_A, SHOP_B], allocations: "COMMITTED" });
      const { orderId } = seeded;
      const [a, b] = seeded.vendorOrderIds as [string, string];
      const [sellerA, sellerB] = seeded.sellerIds as [string, string];
      await planStops(orderId);
      const vendor = await vendorOf(sellerA);
      const before = await orderOf(orderId);
      const paidAt = before.paidAt!.getTime();
      // The nudge and the call alert are behind it: only the cancel is left, and its minute has come.
      await db().vendorOrder.update({
        where: { id: a },
        data: { slaDeadlineAt: new Date(paidAt + 60 * MINUTE), slaNudgeSentAt: new Date(paidAt + 15 * MINUTE), slaAlertSentAt: new Date(paidAt + 30 * MINUTE) },
      });
      setNow(new Date(paidAt + 60 * MINUTE));

      const job = claimed("VENDOR_ORDER_SLA_CHECK", a, vendorOrderSlaKey(a, "cancel"));
      const ran = await underPool3(async () => {
        const [accept, sla] = await Promise.all([
          (async () => {
            await wait(stagger.firstMs);
            await jitter(4);
            return settle(acceptVendorOrder(vendor, { orderId, vendorOrderId: a, expectedOrderVersion: before.version }, key(), null));
          })(),
          (async () => {
            await wait(stagger.secondMs);
            await jitter(4);
            return settle(runJob(handleVendorOrderSlaCheck, job));
          })(),
        ]);
        return { accept, sla };
      });
      race.ran(ran);
      const { accept, sla } = ran.value;
      race.outcome("accept", accept);
      race.outcome("slaJob", sla, sla.ok ? `${sla.value.last.kind} after ${sla.value.runs}` : undefined);

      const label = `round ${round}: accept ${describeFailure(accept)}`;
      const slice = await sliceOf(a);
      const accepted = accept.ok;
      race.count("winner", accepted ? "accepted" : "auto-cancelled");
      stagger.won(accepted ? "first" : "second");
      expect(sla, label).toMatchObject({ ok: true, value: { last: { kind: "DONE" } } });
      if (!accept.ok) expect(["VERSION_CONFLICT", "ACTION_NOT_ALLOWED"], label).toContain(accept.code);

      // Exactly one winner, recorded exactly once.
      expect(slice.state, label).toBe(accepted ? "ACCEPTED" : "CANCELLED_BEFORE_PICKUP");
      expect([slice.acceptedAt !== null, slice.cancelledAt !== null], label).toEqual([accepted, !accepted]);
      expect([await auditCount(a, "VENDOR_ORDER_ACCEPTED"), await auditCount(a, VENDOR_ORDER_CANCELLED)], label).toEqual(accepted ? [1, 0] : [0, 1]);
      expect((await orderOf(orderId)).version, label).toBe(before.version + 1);
      // The refund is owed only for a cancel: 4,000 of goods and the 1,000 the extra pickup cost.
      expect(await partialCancelsOf(orderId), label).toEqual(
        accepted ? [] : [{ vendorOrderId: a, amountRwf: 5_000n, dedupeKey: `partial-cancel:${a}:1` }],
      );
      expect((await stopOf(a)).state, label).toBe(accepted ? "PENDING_PACK" : "CANCELLED");
      expectStock(await stockOf(orderId, sellerA), accepted ? "COMMITTED" : "RELEASED", label);

      // The loser stays lost: the job run again changes nothing, and a cancelled slice cannot be accepted.
      expect(await handleVendorOrderSlaCheck(job), label).toEqual({ kind: "DONE" });
      if (!accepted) {
        const { version } = await orderOf(orderId);
        expect(await settle(acceptVendorOrder(vendor, { orderId, vendorOrderId: a, expectedOrderVersion: version }, key(), null)), label).toMatchObject({ ok: false, code: "ACTION_NOT_ALLOWED" });
      }
      expect(await auditCount(a, VENDOR_ORDER_CANCELLED), label).toBe(accepted ? 0 : 1);

      // Shop B and the order are untouched.
      expect(await orderOf(orderId), label).toMatchObject({ state: "PAID", shopperChoiceState: null });
      expect((await sliceOf(b)).state, label).toBe("PAID_PENDING_ACCEPT");
      expectStock(await stockOf(orderId, sellerB), "COMMITTED", label);
    }
    expect(await ledgerMismatches()).toBe(0);
    race.expectClean();
    // The rounds covered both ways the race can end.
    expect(race.of("winner", "accepted")).toBeGreaterThan(0);
    expect(race.of("winner", "auto-cancelled")).toBeGreaterThan(0);
  }, 300_000);
});

describe("ORDER_CHOICE_DEADLINE racing respondToShopperChoice", () => {
  it("the shopper's answer or the deadline decides, never both, 10 rounds", async () => {
    const ROUNDS = 10;
    const race = new RaceTally(`choice deadline vs answer, ${ROUNDS} rounds`);
    const stagger = new Stagger(); // first = the answer, second = the deadline job
    for (let round = 0; round < ROUNDS; round++) {
      const choice = round % 2 === 0 ? ("DELIVER_REMAINING" as const) : ("CANCEL_REST" as const);
      const seeded = await seedThirdPartyOrder({ sellers: [SHOP_A, SHOP_B], allocations: "COMMITTED" });
      const { orderId } = seeded;
      const [a, b] = seeded.vendorOrderIds as [string, string];
      const [sellerA, sellerB] = seeded.sellerIds as [string, string];
      await planStops(orderId);
      // Shop B's 6,000 is more than half of the 10,000, so the shopper is asked about the rest (F1).
      await cancelVendorOrder(opsActor, { orderId, vendorOrderId: b, expectedVersion: (await orderOf(orderId)).version, reason: "The shop ran out" }, key(), null);
      const asked = await orderOf(orderId);
      expect(asked.shopperChoiceState).toBe("PENDING");
      setNow(new Date(asked.shopperChoiceDeadlineAt!.getTime() + 1_000));
      const guest = { guestSession: await db().guestSession.findUniqueOrThrow({ where: { id: asked.guestSessionId }, select: { id: true, expiresAt: true } }), orderSessionTokens: [], customer: null };
      // The shopper answers in most rounds, Operations answers for them in the others.
      const who = round % 3 === 2 ? ops : guest;

      const job = claimed("ORDER_CHOICE_DEADLINE", orderId, orderChoiceDeadlineKey(orderId));
      const ran = await underPool3(async () => {
        const [answer, deadline] = await Promise.all([
          (async () => {
            await wait(stagger.firstMs);
            await jitter(4);
            return settle(respondToShopperChoice(who, { orderId, expectedVersion: asked.version, choice }, key(), null));
          })(),
          (async () => {
            await wait(stagger.secondMs);
            await jitter(4);
            return settle(runJob(handleOrderChoiceDeadline, job));
          })(),
        ]);
        return { answer, deadline };
      });
      race.ran(ran);
      const { answer, deadline } = ran.value;
      race.outcome(`answer ${choice}`, answer);
      race.outcome("deadlineJob", deadline, deadline.ok ? deadline.value.last.kind : undefined);

      const label = `round ${round} ${choice}: answer ${describeFailure(answer)}`;
      const answered = answer.ok;
      race.count("winner", answered ? choice : "AUTO_CANCELLED");
      stagger.won(answered ? "first" : "second");
      expect(deadline, label).toMatchObject({ ok: true, value: { last: { kind: "DONE" }, runs: 1 } });
      if (!answer.ok) expect(["VERSION_CONFLICT", "ACTION_NOT_ALLOWED"], label).toContain(answer.code);

      // Exactly one decision, recorded exactly once.
      const restCancelled = !answered || choice === "CANCEL_REST";
      const after = await orderOf(orderId);
      expect(after, label).toMatchObject({ shopperChoiceState: answered ? choice : "AUTO_CANCELLED", state: restCancelled ? "CANCELLED" : "PAID" });
      expect(after.shopperChoiceRespondedAt, label).not.toBeNull();
      expect([await auditCount(orderId, SHOPPER_CHOICE_RESPONDED), await auditCount(orderId, SHOPPER_CHOICE_AUTO_CANCELLED)], label).toEqual(answered ? [1, 0] : [0, 1]);
      expect((await sliceOf(a)).state, label).toBe(restCancelled ? "CANCELLED_BEFORE_PICKUP" : "PAID_PENDING_ACCEPT");
      expect([await auditCount(a, VENDOR_ORDER_CANCELLED), await auditCount(b, VENDOR_ORDER_CANCELLED)], label).toEqual([restCancelled ? 1 : 0, 1]);

      // Shop B owes 6,000 + 1,500 of delivery; the rest, when cancelled, 4,000 + 1,500: the whole 13,000 once.
      const obligations = await db().refundObligation.findMany({ where: { orderId }, select: { vendorOrderId: true, amountRwf: true } });
      expect(obligations.find((o) => o.vendorOrderId === b)?.amountRwf, label).toBe(7_500n);
      expect(obligations.reduce((n, o) => n + o.amountRwf, 0n), label).toBe(restCancelled ? 13_000n : 7_500n);
      expect(obligations.filter((o) => o.vendorOrderId === a).map((o) => o.amountRwf), label).toEqual(restCancelled ? [5_500n] : []);
      expectStock(await stockOf(orderId, sellerA), restCancelled ? "RELEASED" : "COMMITTED", label);
      expectStock(await stockOf(orderId, sellerB), "RELEASED", label);

      // The loser stays lost.
      expect(await handleOrderChoiceDeadline(job), label).toEqual({ kind: "DONE" });
      expect(await settle(respondToShopperChoice(who, { orderId, expectedVersion: after.version, choice }, key(), null)), label).toMatchObject({ ok: false, code: "ACTION_NOT_ALLOWED" });
      expect((await orderOf(orderId)).version, label).toBe(after.version);
    }
    expect(await ledgerMismatches()).toBe(0);
    race.expectClean();
    expect(race.of("winner", "AUTO_CANCELLED")).toBeGreaterThan(0);
    expect(race.of("winner", "DELIVER_REMAINING") + race.of("winner", "CANCEL_REST")).toBeGreaterThan(0);
  }, 300_000);
});

describe("concurrent wrong pickup codes", () => {
  it("8 wrong guesses at once: 5 counted, the stop locks once, the right code is refused after it, 5 rounds", async () => {
    const ROUNDS = 5;
    const GUESSES = 8;
    const race = new RaceTally(`pickup code lockout, ${ROUNDS} rounds of ${GUESSES} guesses`);
    for (let round = 0; round < ROUNDS; round++) {
      const { orderId, vendorOrderIds: [sliceId], sellerIds: [sellerId] } = await seedThirdPartyOrder({ sellers: [SHOP_A], allocations: "COMMITTED" });
      await planStops(orderId);
      const vendor = await acceptAndPack(orderId, sliceId!, sellerId!);
      const right = await codeOf(sliceId!);
      const { version } = await orderOf(orderId);
      // Eight different wrong codes, each its own request (its own idempotency key).
      const wrong = Array.from({ length: GUESSES }, (_, i) => String((Number(right) + 1 + i) % 10_000).padStart(4, "0"));

      const ran = await underPool3(() =>
        Promise.all(wrong.map(async (code) => {
          await jitter();
          return settle(confirmStopPickupByCode(vendor, { orderId, vendorOrderId: sliceId!, code }, key(), null));
        })),
      );
      race.ran(ran);
      for (const o of ran.value) race.outcome("wrongCode", o);

      const label = `round ${round}`;
      const codes = ran.value.map((o) => (o.ok ? "ok" : o.code));
      expect(codes.filter((c) => c === "VALIDATION_ERROR"), label).toHaveLength(MAX_PICKUP_CODE_ATTEMPTS);
      expect(codes.filter((c) => c === "ACTION_NOT_ALLOWED"), label).toHaveLength(GUESSES - MAX_PICKUP_CODE_ATTEMPTS);
      // One at a time: each counted guess was told a different number of tries left, 4 down to none.
      const told = ran.value.flatMap((o) => (!o.ok && o.code === "VALIDATION_ERROR" ? [(o.error as DomainError).message] : []));
      const triesLeft = told.map((message) => Number(/(\d) (?:try|tries) left/.exec(message)?.[1] ?? (/now locked/.test(message) ? 0 : NaN)));
      expect(triesLeft.sort(), label).toEqual([0, 1, 2, 3, 4]);

      const locked = await stopOf(sliceId!);
      expect(locked, label).toMatchObject({ state: "READY_FOR_PICKUP", pickupCodeAttempts: MAX_PICKUP_CODE_ATTEMPTS });
      expect(locked.pickupCodeLockedAt, label).not.toBeNull();
      expect(await auditCount(locked.id, "STOP_PICKUP_CODE_LOCKED"), label).toBe(1);

      // The right code is refused once the stop is locked, and nothing about the stop changes.
      expect(await settle(confirmStopPickupByCode(vendor, { orderId, vendorOrderId: sliceId!, code: right }, key(), null)), label).toMatchObject({ ok: false, code: "ACTION_NOT_ALLOWED" });
      expect(await stopOf(sliceId!), label).toEqual(locked);
      expect((await sliceOf(sliceId!)).state, label).toBe("READY_FOR_PICKUP");
      expect((await orderOf(orderId)).version, label).toBe(version);
      expectStock(await stockOf(orderId, sellerId!), "COMMITTED", label);
    }
    expect(await ledgerMismatches()).toBe(0);
    race.expectClean();
  }, 300_000);
});

describe("reservePayout racing the complaint pause and a refund mismatch resolution", () => {
  const MATURED = 18_000n;

  /** A verified payout destination, past its cooldown, and an earlier balance that has matured. */
  async function readyToPay(sellerId: string) {
    const at = now().getTime();
    await db().seller.update({
      where: { id: sellerId },
      data: {
        payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField("0788 123 457"), payoutDestinationMasked: "0788 ••• 457",
        payoutAccountHolderName: "Test Owner", payoutDestinationVersion: 1,
        payoutAccountUpdatedAt: new Date(at - 72 * HOUR), payoutDestinationVerifiedAt: new Date(at - 60 * HOUR),
      },
    });
    await db().vendorLedgerEntry.create({
      data: { sellerId, type: "MANUAL_ADJUSTMENT", amountRwf: MATURED, availableAt: new Date(at - HOUR), dedupeKey: `adjustment:${randomUUID()}`, note: "Race fixture: matured balance" },
    });
  }

  it("no payout is reserved once the hold is on, and every balance is exact, 12 rounds", async () => {
    const ROUNDS = 12;
    const race = new RaceTally(`payout vs pause vs mismatch, ${ROUNDS} rounds`);
    const stagger = new Stagger(); // first = the reservations, second = the pause
    for (let round = 0; round < ROUNDS; round++) {
      // One delivered order from two shops: the pause locks both of them, each reservation one.
      // Their earnings (3,600 and 5,400 after 10%) are still inside the 168-hour hold.
      const { orderId, receiptId, sellerIds } = await seedThirdPartyOrder({ sellers: [SHOP_A, SHOP_B], state: "DELIVERED" });
      const pending = new Map([[sellerIds[0]!, 3_600n], [sellerIds[1]!, 5_400n]]);
      for (const sellerId of sellerIds) await readyToPay(sellerId);
      // A 2,000 goodwill refund on the same order, of which the provider reports only 1,500 paid.
      setAdaptersForTests({ payments: new ShortPaysRefunds(500) });
      const requested = await requestRefund(finance, { orderId, receiptId: receiptId!, amountRwf: 2_000, reason: "Goodwill" }, key(), null);
      await decideRefund(finance, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason: "ok" }, key(), null);
      await drainJobs();
      await settleAndDrain(10);
      const refund = await db().refund.findUniqueOrThrow({ where: { id: requested.id } });
      expect(refund).toMatchObject({ state: "SUCCEEDED", verificationFlag: "MISMATCH", providerAmountRwf: 1_500n });

      const reserve = (sellerId: string) => settle(reservePayout(finance, { sellerId }, key(), null));
      const ran = await underPool3(async () => {
        const [pause, resolve, ...reserves] = await Promise.all([
          (async () => {
            await wait(stagger.secondMs);
            await jitter();
            const paused = await settle(setOrderComplaintPayoutPause(ops, { orderId, paused: true, reason: "Customer complaint" }, key(), null));
            // The hold is committed: a reservation that starts now must be refused for both shops.
            const late = await Promise.all(sellerIds.map(reserve));
            return { paused, late };
          })(),
          (async () => {
            await jitter();
            return settle(resolveRefundMismatch(finance, refund.id, {
              expectedVersion: refund.version, reference: `statement-${round}`, reason: "Matches the provider statement", resolution: "ACCEPT_PROVIDER_AMOUNT",
            }, key(), null));
          })(),
          ...sellerIds.map(async (sellerId) => {
            await wait(stagger.firstMs);
            await jitter();
            return reserve(sellerId);
          }),
        ]);
        return { ...pause, resolve, reserves };
      });
      race.ran(ran);
      const { paused, late, resolve, reserves } = ran.value;
      const label = `round ${round}`;
      race.outcome("pause", paused);
      race.outcome("resolve", resolve);
      for (const o of reserves) race.outcome("reserve", o, payoutLabel(o));
      for (const o of late) race.outcome("reserve after the pause", o, payoutLabel(o));
      stagger.won(reserves.some((o) => o.ok) ? "first" : "second");
      expect(paused, `${label}: ${describeFailure(paused)}`).toMatchObject({ ok: true, value: { complaintPayoutHoldActive: true } });
      expect(resolve.ok, `${label}: ${describeFailure(resolve)}`).toBe(true);

      // The mismatch was resolved once, whatever else was going on.
      expect(await db().refund.findUniqueOrThrow({ where: { id: refund.id } }), label).toMatchObject({ state: "SUCCEEDED", verificationFlag: null, amountRwf: 1_500n });
      expect(await auditCount(refund.id, "REFUND_MISMATCH_RESOLVED"), label).toBe(1);

      for (const [i, sellerId] of sellerIds.entries()) {
        const payouts = await db().vendorPayout.findMany({ where: { sellerId } });
        const reserved = reserves[i]!;
        expect(payouts.map((p) => p.amountRwf), label).toEqual(reserved.ok ? [MATURED] : []);
        if (!reserved.ok) expect(payoutLabel(reserved), label).toBe("PAYOUT_ON_HOLD");
        expect(payoutLabel(late[i]!), label).toBe(reserved.ok ? "PAYOUT_OUTSTANDING" : "PAYOUT_ON_HOLD");

        // The hold went on once. Both the payout and the hold are timed under the seller's lock, so a
        // payout that exists was reserved before the hold: none slipped in after it.
        expect((await db().seller.findUniqueOrThrow({ where: { id: sellerId } })).payoutHoldActive, label).toBe(true);
        const holds = await db().auditEvent.findMany({ where: { entityId: sellerId, action: PAYOUT_HOLD_EVALUATED_ACTION } });
        expect(holds, label).toHaveLength(1);
        for (const payout of payouts) expect(payout.createdAt.getTime(), label).toBeLessThanOrEqual(holds[0]!.occurredAt.getTime());

        // Exact money: the matured balance, less the payout when there is one, and the held earning.
        const debits = await db().vendorLedgerEntry.findMany({ where: { sellerId, type: "PAYOUT_DEBIT" } });
        expect(debits.map((d) => [d.amountRwf, d.vendorPayoutId]), label).toEqual(payouts.map((p) => [-MATURED, p.id]));
        const maturedRwf = reserved.ok ? 0n : MATURED;
        const pendingRwf = pending.get(sellerId)!;
        expect(await transaction((tx) => sellerBalances(tx, sellerId)), label).toEqual({ maturedRwf, pendingRwf, totalRwf: maturedRwf + pendingRwf });
      }

      // Settling the complaint lets a shop that was refused be paid the same balance, once.
      await setOrderComplaintPayoutPause(ops, { orderId, paused: false, reason: "Complaint settled" }, key(), null);
      for (const [i, sellerId] of sellerIds.entries()) {
        expect(payoutLabel(await reserve(sellerId)), label).toBe(reserves[i]!.ok ? "PAYOUT_OUTSTANDING" : "ok");
        expect((await transaction((tx) => sellerBalances(tx, sellerId))).maturedRwf, label).toBe(0n);
      }
    }
    expect(await ledgerMismatches()).toBe(0);
    race.expectClean();
    // Both orders happened: a payout reserved before the pause, and one refused because of it.
    expect(race.of("reserve", "ok")).toBeGreaterThan(0);
    expect(race.of("reserve", "PAYOUT_ON_HOLD")).toBeGreaterThan(0);
  }, 600_000);
});

describe("HAND_OVER racing a slice cancel and a split", () => {
  const RIDER = "RIDER-1";
  const handOver = (orderId: string, version: number, extra: { riderReference?: string; fulfillmentId?: string } = {}) =>
    applyOrderCommand(ops, orderId, {
      action: "HAND_OVER", expectedVersion: version, reason: "Handed to the rider", riderReference: RIDER, occurredAt: now().toISOString(), ...extra,
    }, key(), null);

  /**
   * One trip with an assigned rider: shop A's goods collected, and a second pickup the rider has not
   * collected yet: BeautyBOX's own goods (collected with the handover itself), or shop B's.
   */
  async function assignedTrip(second: ThirdPartySellerSeed) {
    const seeded = await seedThirdPartyOrder({ sellers: [second, SHOP_A], allocations: "COMMITTED" });
    const { orderId } = seeded;
    const [secondSlice, sliceA] = seeded.vendorOrderIds as [string, string];
    const [secondSeller, sellerA] = seeded.sellerIds as [string, string];
    await planStops(orderId);
    const vendor = await acceptAndPack(orderId, sliceA, sellerA);
    if (!second.firstParty) await acceptAndPack(orderId, secondSlice, secondSeller);
    await command(orderId, { action: "START_PREPARATION", reason: "Packing" });
    await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: RIDER });
    await confirmStopPickupByCode(vendor, { orderId, vendorOrderId: sliceA, code: await codeOf(sliceA) }, key(), null);
    return { orderId, secondSlice, secondSeller, sliceA, sellerA };
  }

  it("each unit ships, is released or stays set aside, exactly once, 24 rounds", async () => {
    const ROUNDS = 24;
    const KINDS = ["cancel", "split", "cancel and split"] as const;
    const race = new RaceTally(`hand-over vs cancel vs split, ${ROUNDS} rounds`);
    // first = the hand-over, second = the cancel and the split
    const staggers = { cancel: new Stagger(), split: new Stagger(), "cancel and split": new Stagger() };
    for (let round = 0; round < ROUNDS; round++) {
      const kind = KINDS[round % KINDS.length]!;
      const { orderId, secondSlice: own, secondSeller: ownSeller, sliceA, sellerA } = await assignedTrip(OWN);
      const stagger = staggers[kind];
      const { firstMs: handOverLater, secondMs: othersLater } = stagger;

      const ran = await underPool3(async () => {
        const [handed, cancelled, split] = await Promise.all([
          untilSettled(orderId, (v) => handOver(orderId, v), handOverLater),
          kind === "split" ? null : untilSettled(orderId, (v) => cancelVendorOrder(opsActor, { orderId, vendorOrderId: own, expectedVersion: v, reason: "Damaged on the shelf" }, key(), null), othersLater),
          kind === "cancel" ? null : untilSettled(orderId, (v) => splitOverrideFulfillment(ops, { orderId, expectedOrderVersion: v, vendorOrderIds: [own], reason: "Send our own items later" }, key(), null), othersLater),
        ]);
        return { handed, cancelled, split };
      });
      race.ran(ran);
      const { handed, cancelled, split } = ran.value;
      race.outcome(`${kind}: handOver`, handed);
      if (cancelled) race.outcome(`${kind}: cancel`, cancelled);
      if (split) race.outcome(`${kind}: split`, split);

      // The hand-over is always allowed, with or without BeautyBOX's own goods on the trip.
      const label = `round ${round} (${kind}): handOver ${describeFailure(handed)}, cancel ${cancelled ? describeFailure(cancelled) : "-"}, split ${split ? describeFailure(split) : "-"}`;
      expect(handed.ok, label).toBe(true);
      for (const o of [cancelled, split]) if (o && !o.ok) expect(o.code, label).toBe("ACTION_NOT_ALLOWED");
      expect(await orderOf(orderId), label).toMatchObject({ state: "DISPATCHED", shopperChoiceState: null });
      expect(await auditCount(orderId, "ORDER_HAND_OVER"), label).toBe(1);

      // Shop A's goods were on the trip and left with it.
      expect((await sliceOf(sliceA)).state, label).toBe("IN_TRANSIT");
      expectStock(await stockOf(orderId, sellerA), "SHIPPED", label);

      // The own goods: released by the cancel, held back for the second trip, or gone with the rider.
      const fate = cancelled?.ok ? "RELEASED" : split?.ok ? "COMMITTED" : "SHIPPED";
      race.count(`${kind}: own goods`, fate);
      stagger.won(fate === "SHIPPED" ? "first" : "second");
      expect((await sliceOf(own)).state, label).toBe({ RELEASED: "CANCELLED_BEFORE_PICKUP", COMMITTED: "ACCEPTED", SHIPPED: "IN_TRANSIT" }[fate]);
      expect((await stopOf(own)).state, label).toBe({ RELEASED: "CANCELLED", COMMITTED: "PENDING_PACK", SHIPPED: "COLLECTED" }[fate]);
      expectStock(await stockOf(orderId, ownSeller), fate, label);
      expect(await auditCount(own, VENDOR_ORDER_CANCELLED), label).toBe(cancelled?.ok ? 1 : 0);
      expect(await partialCancelsOf(orderId), label).toHaveLength(cancelled?.ok ? 1 : 0);
      expect(await auditCount(orderId, "SPLIT_OVERRIDE"), label).toBe(split?.ok ? 1 : 0);
      expect(await db().fulfillment.count({ where: { orderId } }), label).toBe(split?.ok ? 2 : 1);

      // What the split held back ships once, with its own trip and no other goods.
      if (fate === "COMMITTED") {
        const trip = await db().fulfillment.findUniqueOrThrow({ where: { orderId_sequence: { orderId, sequence: 2 } } });
        expect((await stopOf(own)).fulfillmentId, label).toBe(trip.id);
        await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-2", fulfillmentId: trip.id });
        await handOver(orderId, (await orderOf(orderId)).version, { riderReference: "RIDER-2", fulfillmentId: trip.id });
        expectStock(await stockOf(orderId, ownSeller), "SHIPPED", label);
        expectStock(await stockOf(orderId, sellerA), "SHIPPED", label);
      }
    }
    expect(await ledgerMismatches()).toBe(0);
    race.expectClean();
    // Every way the race can end came up.
    for (const kind of KINDS) expect(race.of(`${kind}: own goods`, "SHIPPED"), `${kind}: hand-over first`).toBeGreaterThan(0);
    expect(race.of("cancel: own goods", "RELEASED")).toBeGreaterThan(0);
    expect(race.of("split: own goods", "COMMITTED")).toBeGreaterThan(0);
  }, 600_000);

  it("a shop the rider has not collected from never ships, whether or not the split comes first, 10 rounds", async () => {
    const ROUNDS = 10;
    const race = new RaceTally(`hand-over vs split of an uncollected shop, ${ROUNDS} rounds`);
    const stagger = new Stagger(); // first = the hand-over, second = the split
    for (let round = 0; round < ROUNDS; round++) {
      const { orderId, secondSlice: b, secondSeller: sellerB, sliceA, sellerA } = await assignedTrip(SHOP_B);
      const ran = await underPool3(async () => {
        const [handed, split] = await Promise.all([
          untilSettled(orderId, (v) => handOver(orderId, v), stagger.firstMs),
          untilSettled(orderId, (v) => splitOverrideFulfillment(ops, { orderId, expectedOrderVersion: v, vendorOrderIds: [b], reason: "Shop B goes later" }, key(), null), stagger.secondMs),
        ]);
        return { handed, split };
      });
      race.ran(ran);
      const { handed, split } = ran.value;
      race.outcome("handOver", handed);
      race.outcome("split", split);
      stagger.won(handed.ok ? "second" : "first");
      const label = `round ${round}: handOver ${describeFailure(handed)}, split ${describeFailure(split)}`;
      // The split always lands: a hand-over before it is refused, because shop B is still on the trip.
      expect(split.ok, label).toBe(true);
      if (!handed.ok) expect(handed.code, label).toBe("ACTION_NOT_ALLOWED");
      expect((await orderOf(orderId)).state, label).toBe(handed.ok ? "DISPATCHED" : "PREPARING");
      expect((await sliceOf(sliceA)).state, label).toBe(handed.ok ? "IN_TRANSIT" : "PICKED_UP");
      expect((await sliceOf(b)).state, label).toBe("READY_FOR_PICKUP");
      expectStock(await stockOf(orderId, sellerA), handed.ok ? "SHIPPED" : "COMMITTED", label);
      expectStock(await stockOf(orderId, sellerB), "COMMITTED", label);
    }
    expect(await ledgerMismatches()).toBe(0);
    race.expectClean();
    expect(race.of("handOver", "ok")).toBeGreaterThan(0);
    expect(race.of("handOver", "ACTION_NOT_ALLOWED")).toBeGreaterThan(0);
  }, 300_000);
});
