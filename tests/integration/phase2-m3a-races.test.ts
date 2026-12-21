import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient, db, setDbForTests, transaction } from "@/server/db";
import type { PrismaClient } from "@/generated/prisma/client";
import { encryptField } from "@/server/crypto";
import { setAdaptersForTests } from "@/adapters/registry";
import { FakePaymentAdapter } from "@/adapters/payments/fake";
import type { InitiationResult, RefundRequest, RefundStatus } from "@/adapters/payments/types";
import type { Actor } from "@/modules/audit/audit";
import { applyOrderCommand } from "@/modules/fulfillment/commands";
import { sellerBalances } from "@/modules/ledger/ledger";
import { cancelVendorOrder, resolveStockHold } from "@/modules/orders/slice-commands";
import { applyVerifiedSuccess } from "@/modules/payments/outcomes";
import { ingestProviderCallback } from "@/modules/payments/handlers";
import { reservePayout, PayoutRefusal } from "@/modules/payouts/payouts";
import { openRefundCase } from "@/modules/refunds/cases";
import { decideRefund, handleRefundCheck, receiptBudget, requestRefund, resolveRefundReview } from "@/modules/refunds/refunds";
import { acceptReturn } from "@/modules/returns/returns";
import { DomainError } from "@/modules/shared/errors";
import { now } from "@/modules/shared/clock";
import type { StaffIdentity } from "@/modules/staff/identity";
import * as orderCommands from "@/app/api/v1/staff/orders/[orderId]/commands/route";
import { call, seedThirdPartyOrder, staffIdentity } from "./vendor-helpers";
import { advanceSeconds, drainJobs, key, ledgerMismatches, ownerQuery, resetDatabase, seedShop } from "./harness";

// Phase 2 M3a Task 11: the exit-gate races. Several commands of the financial core run at the same
// time on one order (or one seller) through a pool of 3 connections, so they queue for connections
// as well as for row locks. Each must either win cleanly or be refused with a domain error, the
// global lock order (DR-011) must never deadlock, and the money must add up afterwards.
// Real PostgreSQL and domain code; third-party orders are synthetic fixtures (marketplace off).

const HOUR = 3_600_000;

let ops: StaffIdentity;
let finance: StaffIdentity;
let opsActor: Actor;

/**
 * The provider accepts every refund and settles it at once; `failing` refunds are reported FAILED.
 * Synthetic receipts have no simulated deposit, so the devsim refund table cannot hold them.
 */
class SettlesRefunds extends FakePaymentAdapter {
  private readonly amounts = new Map<string, number>();
  readonly failing = new Set<string>();
  override async initiateRefund(request: RefundRequest): Promise<InitiationResult> {
    this.amounts.set(request.refundId, request.amountRwf);
    return { kind: "ACCEPTED", providerStatus: "ACCEPTED" };
  }
  override async getRefund(refundId: string): Promise<RefundStatus> {
    const amountRwf = this.amounts.get(refundId);
    if (amountRwf === undefined) return { kind: "NOT_FOUND" };
    const evidence = { ref: `test:refund:${refundId}`, observedAt: new Date().toISOString() };
    if (this.failing.has(refundId)) return { kind: "FAILED", providerStatus: "FAILED", failureCode: "REFUND_FAILED", evidence };
    return { kind: "SUCCEEDED", providerStatus: "COMPLETED", amountRwf, currency: "RWF", evidence };
  }
}
let adapter: SettlesRefunds;

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  ops = await staffIdentity("OPERATIONS");
  finance = await staffIdentity("FINANCE");
  opsActor = { type: "STAFF", id: ops.staffId };
  adapter = new SettlesRefunds();
  setAdaptersForTests({ payments: adapter });
});

afterEach(() => {
  setAdaptersForTests({});
});

// ---------------------------------------------------------------------------------------------
// A pool of 3 that records every transaction error, including the ones transaction() retries.

type TxErrorLog = { deadlocks: number; lockTimeouts: number; serialization: number; statementTimeouts: number; domain: Record<string, number>; other: string[] };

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
  const log: TxErrorLog = { deadlocks: 0, lockTimeouts: 0, serialization: 0, statementTimeouts: 0, domain: {}, other: [] };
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

/** No statement timeout and no unclassified transaction error, whatever else the race recorded. */
function expectNoStrayErrors(log: TxErrorLog) {
  expect(log.statementTimeouts, "statement timeouts").toBe(0);
  expect(log.other, "unclassified transaction errors").toEqual([]);
}

/** What one raced call ended with: "ok", a domain refusal code, or the raw failure. */
type Outcome = { ok: true; value: unknown } | { ok: false; code: string | null; error: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, code: error instanceof DomainError ? error.code : null, error }),
  );
const jitter = (maxMs = 15) => new Promise((r) => setTimeout(r, Math.floor(Math.random() * maxMs)));
const label = (o: Outcome) => (o.ok ? "ok" : o.code ?? "UNEXPECTED");
function tally(counts: Record<string, Record<string, number>>, op: string, o: Outcome) {
  counts[op] ??= {};
  counts[op][label(o)] = (counts[op][label(o)] ?? 0) + 1;
}
/** Every failure must be a domain refusal (never a raw database error, lock timeout or deadlock). */
const unexpected = (o: Outcome) => !o.ok && o.code === null;
const describeFailure = (o: Outcome) => (o.ok ? "ok" : o.error instanceof Error ? `${o.error.name}: ${o.error.message}` : String(o.error));

// ---------------------------------------------------------------------------------------------
// Fixtures.

const orderOf = (orderId: string) => db().order.findUniqueOrThrow({ where: { id: orderId } });
const sliceOf = (id: string) => db().vendorOrder.findUniqueOrThrow({ where: { id } });

/** A payout destination changed 72 hours ago and verified 60 hours ago (the cooldown is over). */
async function giveDestination(sellerId: string) {
  const at = now().getTime();
  await db().seller.update({
    where: { id: sellerId },
    data: {
      payoutMethod: "MTN_MOMO_RWA",
      payoutDestinationEncrypted: encryptField("0788 123 457"),
      payoutDestinationMasked: "0788 ••• 457",
      payoutAccountHolderName: "Test Owner",
      payoutDestinationVersion: 1,
      payoutAccountUpdatedAt: new Date(at - 72 * HOUR),
      payoutDestinationVerifiedAt: new Date(at - 60 * HOUR),
    },
  });
}

/** An earlier, already matured balance for the seller (a staff adjustment that cleared an hour ago). */
async function maturedBalance(sellerId: string, amountRwf: bigint) {
  await db().vendorLedgerEntry.create({
    data: { sellerId, type: "MANUAL_ADJUSTMENT", amountRwf, availableAt: new Date(now().getTime() - HOUR), dedupeKey: `adjustment:${randomUUID()}`, note: "Race fixture: matured balance" },
  });
}

/** A goodwill refund of the receipt, approved and submitted: the provider has it (PENDING). */
async function pendingRefund(orderId: string, receiptId: string, amountRwf: number) {
  const requested = await requestRefund(finance, { orderId, receiptId, amountRwf, reason: "Goodwill" }, key(), null);
  await decideRefund(finance, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason: "ok" }, key(), null);
  await drainJobs();
  const refund = await db().refund.findUniqueOrThrow({ where: { id: requested.id } });
  expect(refund.state).toBe("PENDING");
  const job = await db().outboxJob.findFirstOrThrow({ where: { type: "REFUND_CHECK", entityId: refund.id } });
  return { refund, job };
}

/** A signed (simulated) provider callback for a refund. `nonce` changes the body, so it is a new event. */
function refundCallback(providerRefundId: string, status: "COMPLETED" | "FAILED", nonce = "1") {
  const rawBody = Buffer.from(JSON.stringify({ refundId: providerRefundId, status, nonce }));
  const headers = new Headers({ "x-devsim-signature": FakePaymentAdapter.simulatedSignature(rawBody), "content-type": "application/json" });
  return ingestProviderCallback({ rawBody, headers, method: "POST", url: `${process.env.APP_ORIGIN}/api/v1/payments/callbacks/fake` });
}

const ledgerOf = (sellerId: string) => db().vendorLedgerEntry.findMany({ where: { sellerId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const total = (rows: { amountRwf: bigint }[]) => rows.reduce((n, r) => n + r.amountRwf, 0n);

/** Refunds holding the receipt's budget never exceed what it collected (DR-043 rule in code, trigger in the database). */
async function expectBudgetHolds(receiptId: string) {
  const budget = await receiptBudget(db(), receiptId);
  expect(budget.refunded + budget.reserved, `receipt ${receiptId} over budget`).toBeLessThanOrEqual(budget.collected);
  return budget;
}

// ---------------------------------------------------------------------------------------------

describe("lock order holds under pool 3", () => {
  it("cancel, return, refund success callback, payout reserve and delivery confirmation on one order, 30 rounds", async () => {
    const ROUNDS = 30;
    const counts: Record<string, Record<string, number>> = {};
    const failures: string[] = [];
    let totalDeadlocks = 0;
    let totalLockTimeouts = 0;
    let totalSerialization = 0;
    let deadlockStatDelta = 0;
    const domainSeen: Record<string, number> = {};
    let returnRounds = 0;
    let deliveredRounds = 0;
    let cancelledRounds = 0;
    const payoutAmounts: Record<string, number> = {};

    for (let round = 0; round < ROUNDS; round++) {
      // Even rounds: a dispatched order (delivery and return can win, cancel cannot). Odd rounds:
      // a paid order with committed stock (cancel can win, delivery and return cannot).
      const dispatched = round % 2 === 0;
      // One shop, 2 x 5,000 = 10,000 (net 9,000 at 10%) + 2,000 delivery = a 12,000 receipt.
      const seeded = await seedThirdPartyOrder({
        sellers: [{ subtotalRwf: 10_000n, lines: [{ quantity: 2, unitPriceRwf: 5_000n }] }],
        state: dispatched ? "DISPATCHED" : "PAID",
        ...(dispatched ? {} : { allocations: "COMMITTED" as const }),
      });
      const { orderId, receiptId } = seeded;
      const sellerId = seeded.sellerIds[0]!;
      const vendorOrderId = seeded.vendorOrderIds[0]!;
      const line = await db().orderLine.findFirstOrThrow({ where: { orderId } });
      await maturedBalance(sellerId, 18_000n);
      await giveDestination(sellerId);
      const goodwill = await pendingRefund(orderId, receiptId!, 1_000);
      const { version } = await orderOf(orderId);

      const ran = await underPool3(async () => {
        const run = async (op: () => Promise<unknown>, maxDelayMs = 15) => {
          await jitter(maxDelayMs);
          return settle(op());
        };
        // A return can only follow the delivery; it tries again briefly while the order is in transit.
        const returnWithRetry = async () => {
          let last: Outcome = { ok: false, code: "ACTION_NOT_ALLOWED", error: null };
          for (let i = 0; i < 4; i++) {
            last = await settle(acceptReturn(ops, {
              orderId, lines: [{ orderLineId: line.id, quantity: 1 }], reason: "FAULTY", sealed: false,
              disposition: "RETURN_TO_SELLER", collectionFeeRwf: 0, note: "Race return",
            }, key(), null));
            if (last.ok || last.code !== "ACTION_NOT_ALLOWED") return last;
            await new Promise((r) => setTimeout(r, 20));
          }
          return last;
        };
        const [cancel, ret, check, callback, reserve, confirm] = await Promise.all([
          run(() => cancelVendorOrder(opsActor, { orderId, vendorOrderId, expectedVersion: version, reason: "The shop ran out" }, key(), null)),
          (async () => { await jitter(); return returnWithRetry(); })(),
          run(() => handleRefundCheck({ ...goodwill.job, leaseOwner: "race" })),
          run(() => refundCallback(goodwill.refund.providerRefundId!, "COMPLETED", `round-${round}`)),
          // Every fourth round the reservation may start later, so it can also follow the return.
          run(() => reservePayout(finance, { sellerId }, key(), null), round % 4 === 0 ? 400 : 15),
          run(() => applyOrderCommand(ops, orderId, {
            action: "CONFIRM_DELIVERY", expectedVersion: version, reason: "Delivered", occurredAt: now().toISOString(), confirmationReference: "Race",
          }, key(), null)),
        ]);
        return { cancel: cancel!, ret: ret!, check: check!, callback: callback!, reserve: reserve!, confirm: confirm! };
      });

      const outcomes = ran.value;
      expectNoStrayErrors(ran.log);
      for (const [op, o] of Object.entries(outcomes)) {
        tally(counts, `${dispatched ? "dispatched" : "paid"}.${op}`, o);
        if (unexpected(o)) failures.push(`round ${round} ${op}: ${describeFailure(o)}`);
      }
      totalDeadlocks += ran.log.deadlocks;
      totalLockTimeouts += ran.log.lockTimeouts;
      totalSerialization += ran.log.serialization;
      deadlockStatDelta += ran.deadlockStatDelta;
      for (const [code, n] of Object.entries(ran.log.domain)) domainSeen[code] = (domainSeen[code] ?? 0) + n;
      failures.push(...ran.log.other.map((t) => `round ${round} transaction error: ${t}`));

      // What each command was allowed to do in this kind of round.
      if (dispatched) expect(outcomes.cancel.ok, `round ${round}: a dispatched slice cannot be cancelled`).toBe(false);
      else {
        expect(outcomes.confirm.ok, `round ${round}: a paid order cannot be delivered`).toBe(false);
        expect(outcomes.ret.ok, `round ${round}: an undelivered order cannot be returned`).toBe(false);
      }
      expect(outcomes.reserve.ok, `round ${round}: reserve ${describeFailure(outcomes.reserve)}`).toBe(true);
      expect(outcomes.check.ok, `round ${round}: refund check ${describeFailure(outcomes.check)}`).toBe(true);
      expect(outcomes.callback.ok, `round ${round}: callback ${describeFailure(outcomes.callback)}`).toBe(true);
      if (outcomes.ret.ok) expect(outcomes.confirm.ok).toBe(true);

      const delivered = outcomes.confirm.ok;
      const returned = outcomes.ret.ok;
      const cancelled = outcomes.cancel.ok;
      deliveredRounds += delivered ? 1 : 0;
      returnRounds += returned ? 1 : 0;
      cancelledRounds += cancelled ? 1 : 0;

      // The goodwill refund succeeded exactly once.
      expect(await db().refund.findUniqueOrThrow({ where: { id: goodwill.refund.id } })).toMatchObject({ state: "SUCCEEDED", verificationFlag: null });
      expect(await db().auditEvent.count({ where: { entityId: goodwill.refund.id, action: "REFUND_SUCCEEDED" } })).toBe(1);
      await expectBudgetHolds(receiptId!);

      // The ledger: the matured 18,000, the earning if delivered, the clawback if returned, minus one payout.
      const entries = await ledgerOf(sellerId);
      const payouts = await db().vendorPayout.findMany({ where: { sellerId } });
      expect(payouts).toHaveLength(1);
      const payout = payouts[0]!;
      payoutAmounts[String(payout.amountRwf)] = (payoutAmounts[String(payout.amountRwf)] ?? 0) + 1;
      const debits = entries.filter((e) => e.type === "PAYOUT_DEBIT");
      expect(debits.map((d) => d.amountRwf)).toEqual([-payout.amountRwf]);
      const earnings = entries.filter((e) => e.type === "EARNING");
      const returnEntries = entries.filter((e) => e.type.startsWith("RETURN_"));
      expect(earnings.map((e) => e.amountRwf)).toEqual(delivered ? [9_000n] : []);
      // A faulty first return claws back the unit's net (4,500) and charges the shop the refunded
      // 2,000 delivery fee (DR-172: the shop pays when it is not a change of mind).
      const returnCharges = returnEntries.map((e) => [e.type, e.amountRwf]).sort();
      expect(returnCharges).toEqual(returned ? [["RETURN_CLAWBACK", -4_500n], ["RETURN_DELIVERY_REFUND", -2_000n]] : []);
      // Return charges are due at once, so a reservation after the return pays 6,500 less.
      expect(returned ? [18_000n, 11_500n] : [18_000n]).toContain(payout.amountRwf);
      const expected = 18_000n + (delivered ? 9_000n : 0n) - (returned ? 6_500n : 0n) - payout.amountRwf;
      expect(total(entries), `round ${round} ledger total`).toBe(expected);
      const balances = await transaction((tx) => sellerBalances(tx, sellerId));
      expect(balances.totalRwf).toBe(expected);
      // The earning is still held; everything else is due now. A payout reserved before the return
      // leaves the shop owing the return charges (negative matured), covered by the held earning.
      expect(balances.pendingRwf).toBe(delivered ? 9_000n : 0n);
      expect(balances.maturedRwf).toBe(18_000n - (returned ? 6_500n : 0n) - payout.amountRwf);
      if (payout.amountRwf === 11_500n) expect(balances.maturedRwf).toBe(0n);
      if (delivered) {
        const fulfillment = await db().fulfillment.findFirstOrThrow({ where: { orderId } });
        expect(earnings[0]!.availableAt.getTime()).toBe(fulfillment.deliveredConfirmedAt!.getTime() + 168 * HOUR);
      }

      // Stock: a cancel of committed stock writes one UNCOMMIT per allocation and no RELEASE.
      if (!dispatched) {
        const lot = await db().inventoryLot.findFirstOrThrow({ where: { variantId: line.variantId } });
        const moves = await db().inventoryMovement.groupBy({ by: ["type"], where: { lotId: lot.id }, _count: true });
        const byType = Object.fromEntries(moves.map((m) => [m.type, m._count]));
        expect(byType.UNCOMMIT ?? 0).toBe(cancelled ? 1 : 0);
        expect(byType.RELEASE ?? 0).toBe(0);
        expect((await sliceOf(vendorOrderId)).state).toBe(cancelled ? "CANCELLED_BEFORE_PICKUP" : "PAID_PENDING_ACCEPT");
      }
    }

    expect(await ledgerMismatches()).toBe(0);
    console.log(`[races] lock order, ${ROUNDS} rounds under pool 3: outcomes ${JSON.stringify(counts)}`);
    console.log(`[races] delivered ${deliveredRounds}, returned ${returnRounds}, cancelled ${cancelledRounds}, payout amounts ${JSON.stringify(payoutAmounts)}`);
    console.log(`[races] transaction errors: deadlocks ${totalDeadlocks}, lock timeouts ${totalLockTimeouts}, serialization retries ${totalSerialization}, pg_stat deadlocks +${deadlockStatDelta}, domain ${JSON.stringify(domainSeen)}`);
    expect(failures).toEqual([]);
    expect(totalDeadlocks).toBe(0);
    expect(deadlockStatDelta).toBe(0);
    expect(totalLockTimeouts).toBe(0);
    // Both kinds of round exercised the winning paths the race is about.
    expect(deliveredRounds).toBeGreaterThan(0);
    expect(cancelledRounds).toBeGreaterThan(0);
  }, 600_000);
});

describe("reservePayout double-withdraw", () => {
  it("20 parallel reservations for one seller: one payout, one debit, 19 refusals", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 20_000n, lines: [{ quantity: 1, unitPriceRwf: 20_000n }] }], state: "DELIVERED" });
    const sellerId = seeded.sellerIds[0]!;
    advanceSeconds(169 * 3_600);
    await giveDestination(sellerId);
    const others = await Promise.all(Array.from({ length: 3 }, () => staffIdentity("FINANCE")));
    const staff = [finance, ...others];

    const ran = await underPool3(() =>
      Promise.all(Array.from({ length: 20 }, (_, i) => (async () => {
        await jitter();
        return settle(reservePayout(staff[i % staff.length]!, { sellerId }, key(), null));
      })())),
    );
    const outcomes = ran.value;
    expectNoStrayErrors(ran.log);
    const won = outcomes.filter((o) => o.ok);
    const refusedCodes = outcomes.filter((o) => !o.ok).map((o) => (!o.ok && o.error instanceof PayoutRefusal ? o.error.payoutCode : describeFailure(o)));
    console.log(`[races] double-withdraw x20: ${won.length} won, refusals ${JSON.stringify(refusedCodes.reduce<Record<string, number>>((m, c) => ({ ...m, [c]: (m[c] ?? 0) + 1 }), {}))}, deadlocks ${ran.log.deadlocks}, lock timeouts ${ran.log.lockTimeouts}, serialization retries ${ran.log.serialization}, pg_stat deadlocks +${ran.deadlockStatDelta}`);

    expect(won).toHaveLength(1);
    expect(refusedCodes).toEqual(Array(19).fill("PAYOUT_OUTSTANDING"));
    expect(ran.log.deadlocks).toBe(0);
    expect(ran.deadlockStatDelta).toBe(0);
    expect(ran.log.lockTimeouts).toBe(0);
    const payouts = await db().vendorPayout.findMany({ where: { sellerId } });
    expect(payouts.map((p) => p.amountRwf)).toEqual([18_000n]);
    const debits = await db().vendorLedgerEntry.findMany({ where: { sellerId, type: "PAYOUT_DEBIT" } });
    expect(debits.map((d) => [d.amountRwf, d.vendorPayoutId])).toEqual([[-18_000n, payouts[0]!.id]]);
    expect(await transaction((tx) => sellerBalances(tx, sellerId))).toEqual({ maturedRwf: 0n, pendingRwf: 0n, totalRwf: 0n });
  }, 120_000);
});

describe("resolveStockHold racing a late payment success", () => {
  it("the hold is resolved once and the late collection becomes an overpayment, whichever commits first", async () => {
    const ROUNDS = 10;
    const counts: Record<string, Record<string, number>> = {};
    const failures: string[] = [];
    let deadlocks = 0;
    let statDelta = 0;
    for (let round = 0; round < ROUNDS; round++) {
      // Two shops on a stock hold (paid 13,000 with the case the payment path opens), and a second
      // payment attempt for the same total still with the provider.
      const seeded = await seedThirdPartyOrder({
        state: "ON_HOLD",
        sellers: [
          { subtotalRwf: 4_000n, lines: [{ quantity: 2, unitPriceRwf: 2_000n }], legDeliveryRwf: 1_500n },
          { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n },
        ],
      });
      const { orderId, receiptId } = seeded;
      const [a] = seeded.vendorOrderIds;
      await db().order.update({ where: { id: orderId }, data: { holdReason: "STOCK_UNAVAILABLE" } });
      await transaction((tx) => openRefundCase(tx, { orderId, receiptId: receiptId!, source: "STOCK_HOLD", reason: "Paid order could not be fully allocated; resolve stock or refund" }));
      const first = await db().paymentAttempt.findFirstOrThrow({ where: { orderId } });
      const late = await db().paymentAttempt.create({ data: {
        orderId, provider: "FAKE", providerDepositId: randomUUID(), orderSnapshotRevision: 1, amountRwf: first.amountRwf, method: first.method,
        payerPhoneEncrypted: first.payerPhoneEncrypted, payerPhoneMasked: first.payerPhoneMasked, state: "PENDING", initiationAcceptedAt: now(),
      } });
      const { version } = await orderOf(orderId);
      const resolveInput = { orderId, expectedVersion: version, cancelVendorOrderIds: [a!], reason: "Shop A has no stock" };

      const ran = await underPool3(async () => {
        const [resolved, paid] = await Promise.all([
          (async () => { await jitter(); return settle(resolveStockHold(ops, resolveInput, key(), null)); })(),
          (async () => {
            await jitter();
            return settle(applyVerifiedSuccess(late.id, {
              amountRwf: Number(late.amountRwf), currency: "RWF", providerTransactionId: `late-${randomUUID()}`, providerStatus: "COMPLETED", evidenceRef: "test:late",
            }));
          })(),
        ]);
        return { resolved: resolved!, paid: paid! };
      });
      const { resolved, paid } = ran.value;
      expectNoStrayErrors(ran.log);
      tally(counts, "resolveStockHold", resolved);
      tally(counts, "lateSuccess", paid);
      deadlocks += ran.log.deadlocks + ran.log.lockTimeouts;
      statDelta += ran.deadlockStatDelta;
      for (const o of [resolved, paid]) if (unexpected(o)) failures.push(`round ${round}: ${describeFailure(o)}`);
      failures.push(...ran.log.other.map((t) => `round ${round} transaction error: ${t}`));

      // The late collection is always an overpayment of its own receipt, held for refund.
      expect(paid).toMatchObject({ ok: true, value: "OVERPAYMENT" });
      const lateReceipt = await db().paymentReceipt.findUniqueOrThrow({ where: { attemptId: late.id } });
      expect(lateReceipt.disposition).toBe("OVERPAYMENT");
      expect(await db().refundCase.count({ where: { receiptId: lateReceipt.id, source: "OVERPAYMENT" } })).toBe(1);

      // The hold refuses while the late attempt is with the provider; once it is resolved, the
      // same command goes through.
      if (!resolved.ok) {
        expect(resolved.code).toBe("ACTION_NOT_ALLOWED");
        const again = await orderOf(orderId);
        await resolveStockHold(ops, { ...resolveInput, expectedVersion: again.version }, key(), null);
      }
      // Either way: slice A cancelled once, its obligation on the receipt that paid for the order.
      expect((await sliceOf(a!)).state).toBe("CANCELLED_BEFORE_PICKUP");
      const obligations = await db().refundObligation.findMany({ where: { orderId, source: "PARTIAL_CANCEL" } });
      expect(obligations.map((o) => [o.vendorOrderId, o.receiptId, o.amountRwf])).toEqual([[a, receiptId, 5_000n]]);
      expect(await db().auditEvent.count({ where: { entityId: orderId, action: "ORDER_STOCK_HOLD_RESOLVED" } })).toBe(1);
      await expectBudgetHolds(receiptId!);
      await expectBudgetHolds(lateReceipt.id);
    }
    expect(await ledgerMismatches()).toBe(0);
    console.log(`[races] stock hold vs late success, ${ROUNDS} rounds: ${JSON.stringify(counts)}, deadlocks or lock timeouts ${deadlocks}, pg_stat deadlocks +${statDelta}`);
    expect(failures).toEqual([]);
    expect(deadlocks).toBe(0);
    expect(statDelta).toBe(0);
  }, 300_000);
});

describe("UNCOMMIT only under a concurrent cancel", () => {
  /** Two shops, paid, every line's units committed on its own lot. */
  const committedTwoShops = () =>
    seedThirdPartyOrder({
      sellers: [
        { subtotalRwf: 4_000n, lines: [{ quantity: 2, unitPriceRwf: 2_000n }], legDeliveryRwf: 1_500n },
        { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n },
      ],
      allocations: "COMMITTED",
    });

  /** Retries a command refused only because the other one changed the order first. */
  async function untilSettled(op: (version: number) => Promise<unknown>, orderId: string): Promise<Outcome> {
    let last: Outcome = { ok: false, code: null, error: null };
    for (let i = 0; i < 5; i++) {
      await jitter();
      last = await settle(op((await orderOf(orderId)).version));
      if (last.ok || last.code !== "VERSION_CONFLICT") return last;
    }
    return last;
  }

  async function movesByLot(orderId: string) {
    const lines = await db().orderLine.findMany({ where: { orderId } });
    const lots = await db().inventoryLot.findMany({ where: { variantId: { in: lines.map((l) => l.variantId) } }, orderBy: { id: "asc" } });
    return Promise.all(lots.map(async (lot) => ({
      lot,
      uncommit: await db().inventoryMovement.count({ where: { lotId: lot.id, type: "UNCOMMIT" } }),
      release: await db().inventoryMovement.count({ where: { lotId: lot.id, type: "RELEASE" } }),
    })));
  }

  it("a slice cancel racing the whole-order cancel moves each committed unit back exactly once", async () => {
    const ROUNDS = 10;
    const counts: Record<string, Record<string, number>> = {};
    let deadlocks = 0;
    let statDelta = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const { orderId, vendorOrderIds: [a] } = await committedTwoShops();
      const ran = await underPool3(async () => {
        const [slice, whole] = await Promise.all([
          untilSettled((v) => cancelVendorOrder(opsActor, { orderId, vendorOrderId: a!, expectedVersion: v, reason: "The shop ran out" }, key(), null), orderId),
          untilSettled((v) => applyOrderCommand(ops, orderId, { action: "CANCEL", expectedVersion: v, reason: "Customer asked" }, key(), null), orderId),
        ]);
        return { slice: slice!, whole: whole! };
      });
      const { slice, whole } = ran.value;
      expectNoStrayErrors(ran.log);
      tally(counts, "sliceCancel", slice);
      tally(counts, "orderCancel", whole);
      deadlocks += ran.log.deadlocks + ran.log.lockTimeouts;
      statDelta += ran.deadlockStatDelta;
      expect(unexpected(slice) || unexpected(whole), `${describeFailure(slice)} / ${describeFailure(whole)}`).toBe(false);
      // The whole-order cancel always lands (after the slice cancel or instead of it).
      expect(whole.ok).toBe(true);
      expect(await orderOf(orderId)).toMatchObject({ state: "CANCELLED" });
      for (const m of await movesByLot(orderId)) {
        expect(m.uncommit, `lot ${m.lot.id}`).toBe(1);
        expect(m.release).toBe(0);
        expect(m.lot.committedQty).toBe(0);
      }
      expect(await db().allocation.count({ where: { orderLine: { orderId }, state: { not: "RELEASED" } } })).toBe(0);
    }
    expect(await ledgerMismatches()).toBe(0);
    console.log(`[races] UNCOMMIT only (slice vs order cancel), ${ROUNDS} rounds: ${JSON.stringify(counts)}, deadlocks or lock timeouts ${deadlocks}, pg_stat deadlocks +${statDelta}`);
    expect(deadlocks).toBe(0);
    expect(statDelta).toBe(0);
  }, 300_000);

  it("two slices cancelled at once: one UNCOMMIT per lot and the order ends cancelled", async () => {
    const ROUNDS = 10;
    const counts: Record<string, Record<string, number>> = {};
    let deadlocks = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const { orderId, vendorOrderIds } = await committedTwoShops();
      const cancel = (vendorOrderId: string) =>
        untilSettled((v) => cancelVendorOrder(opsActor, { orderId, vendorOrderId, expectedVersion: v, reason: "The shop ran out" }, key(), null), orderId);
      const ran = await underPool3(() => Promise.all(vendorOrderIds.map(cancel)));
      expectNoStrayErrors(ran.log);
      for (const o of ran.value) {
        tally(counts, "sliceCancel", o);
        expect(o.ok, describeFailure(o)).toBe(true);
      }
      deadlocks += ran.log.deadlocks + ran.log.lockTimeouts + ran.deadlockStatDelta;
      expect(await orderOf(orderId)).toMatchObject({ state: "CANCELLED" });
      for (const m of await movesByLot(orderId)) {
        expect(m.uncommit).toBe(1);
        expect(m.release).toBe(0);
      }
      // Each slice owes its own share once; the residual tops up to the receipt.
      const obligations = await db().refundObligation.findMany({ where: { orderId } });
      expect(obligations.filter((o) => o.source === "PARTIAL_CANCEL").map((o) => o.vendorOrderId).sort()).toEqual([...vendorOrderIds].sort());
      expect(total(obligations.filter((o) => o.source !== "SHORTFALL_PLATFORM"))).toBe(13_000n);
    }
    expect(await ledgerMismatches()).toBe(0);
    console.log(`[races] UNCOMMIT only (two slices), ${ROUNDS} rounds: ${JSON.stringify(counts)}, deadlocks or lock timeouts ${deadlocks}`);
    expect(deadlocks).toBe(0);
  }, 300_000);
});

describe("backdated delivery hold rejection", () => {
  it("a delivery confirmed through the staff route with occurredAt 10 days ago matures 168 h after the server confirmation", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 20_000n, lines: [{ quantity: 1, unitPriceRwf: 20_000n }] }], state: "DISPATCHED" });
    const { orderId } = seeded;
    const sellerId = seeded.sellerIds[0]!;
    await giveDestination(sellerId);
    const order = await orderOf(orderId);
    const occurredAt = new Date(now().getTime() - 10 * 24 * HOUR).toISOString();

    const response = await call(orderCommands.POST, "POST", `/staff/orders/${orderId}/commands`, {
      staff: `${ops.authUserId}:aal2`,
      params: { orderId },
      body: { action: "CONFIRM_DELIVERY", expectedVersion: order.version, reason: "Delivered", occurredAt, confirmationReference: "Signed by the recipient" },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.state).toBe("DELIVERED");

    const fulfillment = await db().fulfillment.findFirstOrThrow({ where: { orderId } });
    expect(fulfillment.deliveredAt!.toISOString()).toBe(occurredAt);
    const confirmedAt = fulfillment.deliveredConfirmedAt!;
    expect(confirmedAt.getTime()).toBeGreaterThan(new Date(occurredAt).getTime() + 9 * 24 * HOUR);
    const [earning] = await db().vendorLedgerEntry.findMany({ where: { sellerId, type: "EARNING" } });
    expect(earning).toMatchObject({ amountRwf: 18_000n });
    expect(earning!.availableAt.getTime()).toBe(confirmedAt.getTime() + 168 * HOUR);

    // The backdated time buys nothing: refused now, and still refused an hour before the hold ends.
    const refusedWith = async () => {
      const error = await reservePayout(finance, { sellerId }, key(), null).then(() => null, (e: unknown) => e);
      return error instanceof PayoutRefusal ? error.payoutCode : error === null ? "ok" : String(error);
    };
    expect(await refusedWith()).toBe("PAYOUT_BELOW_MINIMUM");
    advanceSeconds((confirmedAt.getTime() + 167 * HOUR - now().getTime()) / 1000);
    expect(await refusedWith()).toBe("PAYOUT_BELOW_MINIMUM");
    expect(await db().vendorPayout.count({ where: { sellerId } })).toBe(0);

    // At 168 h the earning has matured and the payout goes through.
    advanceSeconds(3_600);
    const payout = await reservePayout(finance, { sellerId }, key(), null);
    expect(payout).toMatchObject({ amountRwf: 18_000n, state: "DRAFT" });
  });
});

describe("DR-043 contradictory callback", () => {
  /** A paid shop order with a 4,000 goodwill refund the provider holds (PENDING). */
  async function refundWithProvider() {
    const seeded = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 10_000n, lines: [{ quantity: 1, unitPriceRwf: 10_000n }] }] });
    const { refund, job } = await pendingRefund(seeded.orderId, seeded.receiptId!, 4_000);
    adapter.failing.add(refund.providerRefundId!);
    return { ...seeded, refund, job };
  }
  const refundOf = (id: string) => db().refund.findUniqueOrThrow({ where: { id } });
  const allocationsOf = (refundId: string) => db().refundAllocation.findMany({ where: { refundId } });
  const actions = (refundId: string) =>
    db().auditEvent.findMany({ where: { entityType: "refund", entityId: refundId }, orderBy: [{ occurredAt: "asc" }, { id: "asc" }], select: { action: true } }).then((r) => r.map((e) => e.action));

  it("a verified COMPLETED callback, then a FAILED status check: failed under review, budget and allocations kept", async () => {
    const p = await refundWithProvider();
    expect(await refundCallback(p.refund.providerRefundId!, "COMPLETED")).toMatchObject({ accepted: true });
    const event = await db().providerEvent.findFirstOrThrow({ where: { kind: "REFUND", reference: p.refund.providerRefundId! } });
    expect(event).toMatchObject({ claimedStatus: "COMPLETED", signatureStatus: "SIMULATED", outcome: "REFUND_CHECK_SCHEDULED" });

    const job = await db().outboxJob.findFirstOrThrow({ where: { type: "REFUND_CHECK", entityId: p.refund.id } });
    expect(await handleRefundCheck({ ...job, leaseOwner: "test" })).toEqual({ kind: "DONE" });

    const flagged = await refundOf(p.refund.id);
    expect(flagged).toMatchObject({ state: "FAILED", failureCode: "REFUND_FAILED", verificationFlag: "NEEDS_REVIEW" });
    expect(await actions(p.refund.id)).toContain("REFUND_FAILED_CONTRADICTED");
    // The money may have left: the refund keeps its budget and its allocation stays reserved.
    expect((await receiptBudget(db(), p.receiptId!)).reserved).toBe(4_000);
    expect(await allocationsOf(p.refund.id)).toMatchObject([{ intendedAmountRwf: 4_000n, releasedAt: null }]);
    // The reconcile operation the check answers reports the review.
    expect(await db().operation.count({ where: { type: "REFUND_RECONCILE", subjectId: p.refund.id, state: "SUCCEEDED" } })).toBe(0);

    // A second signed COMPLETED for the failed refund is recorded as a contradiction, not applied.
    await refundCallback(p.refund.providerRefundId!, "COMPLETED", "again");
    expect(await actions(p.refund.id)).toContain("REFUND_CALLBACK_CONTRADICTS_FAILURE");
    expect(await refundOf(p.refund.id)).toMatchObject({ state: "FAILED", verificationFlag: "NEEDS_REVIEW" });
    // A later check does not reopen it.
    expect(await handleRefundCheck({ ...job, leaseOwner: "test" })).toEqual({ kind: "DONE" });
    expect(await refundOf(p.refund.id)).toMatchObject({ state: "FAILED", verificationFlag: "NEEDS_REVIEW" });

    // Finance confirms it was paid: the budget trigger accepts it because the amount stayed reserved.
    const current = await refundOf(p.refund.id);
    const resolved = await resolveRefundReview(finance, p.refund.id, { expectedVersion: current.version, outcome: "PAID_BY_PROVIDER", providerReference: "PP-DR043", reason: "Dashboard shows it completed" }, key(), null);
    expect(resolved).toMatchObject({ state: "SUCCEEDED", amountRwf: 4_000 });
    const budget = await expectBudgetHolds(p.receiptId!);
    expect(budget).toMatchObject({ refunded: 4_000, reserved: 0 });
  });

  it("the FAILED status check first, then the COMPLETED callback: flagged by the callback, budget kept", async () => {
    const p = await refundWithProvider();
    expect(await handleRefundCheck({ ...p.job, leaseOwner: "test" })).toEqual({ kind: "DONE" });
    expect(await refundOf(p.refund.id)).toMatchObject({ state: "FAILED", verificationFlag: null });
    expect((await receiptBudget(db(), p.receiptId!)).reserved).toBe(0);

    await refundCallback(p.refund.providerRefundId!, "COMPLETED");
    expect(await refundOf(p.refund.id)).toMatchObject({ state: "FAILED", verificationFlag: "NEEDS_REVIEW" });
    expect(await actions(p.refund.id)).toEqual(expect.arrayContaining(["REFUND_FAILED", "REFUND_CALLBACK_CONTRADICTS_FAILURE"]));
    const event = await db().providerEvent.findFirstOrThrow({ where: { kind: "REFUND", reference: p.refund.providerRefundId! } });
    expect(event.outcome).toBe("CONTRADICTS_FAILED_REFUND");
    // Flagged again, the failed refund holds its 4,000 of the budget until Finance resolves it.
    expect((await receiptBudget(db(), p.receiptId!)).reserved).toBe(4_000);
    await expectBudgetHolds(p.receiptId!);
  });

  it("the check and the callback racing under pool 3: the contradiction is never lost", async () => {
    const ROUNDS = 10;
    const counts: Record<string, number> = {};
    let deadlocks = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const p = await refundWithProvider();
      const ran = await underPool3(() => Promise.all([
        (async () => { await jitter(); return settle(handleRefundCheck({ ...p.job, leaseOwner: "race" })); })(),
        // On odd rounds the callback may arrive well after the check.
        (async () => { await jitter(round % 2 ? 80 : 15); return settle(refundCallback(p.refund.providerRefundId!, "COMPLETED")); })(),
      ]));
      expectNoStrayErrors(ran.log);
      for (const o of ran.value) expect(o.ok, describeFailure(o)).toBe(true);
      deadlocks += ran.log.deadlocks + ran.log.lockTimeouts + ran.deadlockStatDelta;
      const refund = await refundOf(p.refund.id);
      expect(refund).toMatchObject({ state: "FAILED", verificationFlag: "NEEDS_REVIEW" });
      const seen = await actions(p.refund.id);
      const path = seen.includes("REFUND_FAILED_CONTRADICTED") ? "callback first" : seen.includes("REFUND_CALLBACK_CONTRADICTS_FAILURE") ? "check first" : "lost";
      counts[path] = (counts[path] ?? 0) + 1;
      expect(path).not.toBe("lost");
      expect((await receiptBudget(db(), p.receiptId!)).reserved).toBe(4_000);
      await expectBudgetHolds(p.receiptId!);
    }
    console.log(`[races] DR-043 check vs callback, ${ROUNDS} rounds: ${JSON.stringify(counts)}, deadlocks or lock timeouts ${deadlocks}`);
    expect(deadlocks).toBe(0);
  }, 300_000);
});
