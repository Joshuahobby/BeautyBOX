import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, transaction, type Tx } from "@/server/db";
import { HOURS_PRESETS } from "@/lib/weekly-hours";
import type { Actor } from "@/modules/audit/audit";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { decryptPickupCode } from "@/modules/fulfillment/pickup-code";
import {
  acceptVendorOrder, confirmStopPickupByCode, ensureStopsForOrder, getDispatchBrief, markVendorOrderReady, opsPickupOverride, splitOverrideFulfillment,
} from "@/modules/fulfillment/stops";
import { DEFERRED_JOB_TYPES } from "@/modules/jobs/deferred";
import { enqueueJob, type ClaimedJob } from "@/modules/jobs/outbox";
import { handledJobTypes, runDueJobs } from "@/modules/jobs/worker";
import { opsSummary } from "@/modules/ops/summary";
import type { OrderViewer } from "@/modules/orders/access";
import { handleOrderChoiceDeadline, orderChoiceDeadlineKey, respondToShopperChoice, shopperChoiceDeadline } from "@/modules/orders/choice";
import { exchangePrivateLink, issuePrivateLink, revokeOrderAccess } from "@/modules/orders/private-links";
import { addOpenMinutes, handleVendorOrderSlaCheck, openMinutesBetween, vendorOrderSlaKey } from "@/modules/orders/sla";
import { ORDER_DELIVERED_AFTER_SLICE_CANCEL, cancelSuspendedSliceAndDispatch, cancelVendorOrder, resolveStockHold } from "@/modules/orders/slice-commands";
import { openRefundCase } from "@/modules/refunds/cases";
import { getOrderReturns } from "@/modules/returns/read";
import { acceptReturn, type AcceptReturnInput } from "@/modules/returns/returns";
import { now } from "@/modules/shared/clock";
import { lockOrderAggregate, lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import type { StaffIdentity } from "@/modules/staff/identity";
import type { VendorContext } from "@/modules/vendors/identity";
import { captureSql, seedThirdPartyOrder, staffIdentity } from "./vendor-helpers";
import { advanceSeconds, expectDomainError, key, ownerQuery, resetDatabase, seedShop } from "./harness";

// Phase 2 M3b-1 Task 7: the shop acceptance SLA (nudge at 15 open minutes, call alert at 30, automatic
// cancel at 60), the shopper's choice after a large partial cancel (F1, DR-149), and the slice
// command changes that go with them. Real PostgreSQL and domain code; orders are synthetic fixtures.

const MINUTE = 60_000;
const MON_SAT = HOURS_PRESETS.MON_SAT.hours; // 08:00-19:00, closed on Sunday

let ops: StaffIdentity;
let actor: Actor;

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  ops = await staffIdentity("OPERATIONS");
  actor = { type: "STAFF", id: ops.staffId };
});

// ---- clock ------------------------------------------------------------------------------------

const DAY_INDEX = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 } as const;

/** A Kigali wall-clock time on the next such weekday, at least two days from the real date. Kigali is UTC+2 all year. */
function kigali(day: keyof typeof DAY_INDEX, clock: string, plusDays = 0): Date {
  const local = new Date(Date.now() + 2 * 86_400_000 + 2 * 3_600_000);
  const ahead = (DAY_INDEX[day] - local.getUTCDay() + 7) % 7;
  const [hour, minute] = clock.split(":").map(Number) as [number, number];
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + ahead + plusDays, hour - 2, minute));
}

/** Moves the test clock to an instant. The clock keeps running, so later reads are a little after it. */
function setNow(at: Date) {
  advanceSeconds((at.getTime() - now().getTime()) / 1000);
}

const plus = (at: Date, minutes: number) => new Date(Math.round(at.getTime() + minutes * MINUTE));

// ---- fixtures ---------------------------------------------------------------------------------

/** Shop A: 2 x 2,000 = 4,000 (leg 1,500). Shop B: 1 x 6,000 (leg 2,000). Delivery 3,000, total 13,000. */
const twoShops = (opts: Omit<Parameters<typeof seedThirdPartyOrder>[0], "sellers"> = {}) =>
  seedThirdPartyOrder({
    sellers: [
      { subtotalRwf: 4_000n, lines: [{ quantity: 2, unitPriceRwf: 2_000n }], legDeliveryRwf: 1_500n },
      { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n },
    ],
    ...opts,
  });

const orderOf = (orderId: string) => db().order.findUniqueOrThrow({ where: { id: orderId } });
const sliceOf = (id: string) => db().vendorOrder.findUniqueOrThrow({ where: { id } });
const jobOf = (uniqueIntentKey: string) => db().outboxJob.findUnique({ where: { uniqueIntentKey } });
const stopOf = (vendorOrderId: string) => db().fulfillmentStop.findFirstOrThrow({ where: { vendorOrderId }, orderBy: { createdAt: "desc" } });
const audits = (entityId: string, action: string) => db().auditEvent.findMany({ where: { entityId, action } });
const obligationsOf = (orderId: string) => db().refundObligation.findMany({ where: { orderId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });

const setHours = (sellerId: string, hours: unknown) =>
  db().dispatchLocation.updateMany({ where: { sellerId }, data: { hours: hours as object } });

async function cancelSlice(orderId: string, vendorOrderId: string) {
  return cancelVendorOrder(actor, { orderId, vendorOrderId, expectedVersion: (await orderOf(orderId)).version, reason: "The shop ran out" }, key(), null);
}

async function command(orderId: string, cmd: Omit<OrderCommand, "expectedVersion"> & Record<string, unknown>) {
  await applyOrderCommand(ops, orderId, { ...cmd, expectedVersion: (await orderOf(orderId)).version } as OrderCommand, key(), null);
}

/** Plans the first rider trip and one pickup stop per live slice. */
async function planStops(orderId: string) {
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await lockOrderAggregate(tx, orderId);
    const fulfillment = await ensurePrimaryFulfillment(tx, orderId);
    await ensureStopsForOrder(tx, orderId, fulfillment.id);
  });
}

const accept = async (orderId: string, vendorOrderId: string) =>
  acceptVendorOrder(ops, { orderId, vendorOrderId, expectedOrderVersion: (await orderOf(orderId)).version }, key(), null);

const pickupOverride = async (orderId: string, vendorOrderId: string) =>
  opsPickupOverride(ops, { orderId, vendorOrderId, expectedOrderVersion: (await orderOf(orderId)).version, reason: "Rider confirmed by phone" }, key(), null);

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

/** The shop slice's SLA marks as they stand when only the cancel is left, with the clock just past the deadline. */
async function atCancelDeadline(orderId: string, sliceId: string) {
  const paidAt = (await orderOf(orderId)).paidAt!;
  await db().vendorOrder.update({ where: { id: sliceId }, data: { slaDeadlineAt: plus(paidAt, 60), slaNudgeSentAt: plus(paidAt, 15), slaAlertSentAt: plus(paidAt, 30) } });
  setNow(plus(paidAt, 61));
}

const tripOf = (orderId: string, sequence: number) => db().fulfillment.findUniqueOrThrow({ where: { orderId_sequence: { orderId, sequence } } });

/**
 * A two-shop order in preparation, both shops accepted, split over two rider trips: shop A's pickup
 * on the first trip (RIDER-1), shop B's on a second trip (RIDER-2).
 */
async function splitOrder() {
  setNow(kigali("tue", "10:00"));
  const seeded = await twoShops({ allocations: "COMMITTED" });
  const { orderId, vendorOrderIds: [a, b] } = seeded;
  await planStops(orderId);
  await accept(orderId, a!);
  await accept(orderId, b!);
  await command(orderId, { action: "START_PREPARATION", reason: "Packing" });
  await splitOverrideFulfillment(ops, { orderId, expectedOrderVersion: (await orderOf(orderId)).version, vendorOrderIds: [b!], reason: "Shop B goes later" }, key(), null);
  const secondTripId = (await tripOf(orderId, 2)).id;
  await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-1" });
  await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-2", fulfillmentId: secondTripId });
  expect(await tripOf(orderId, 2)).toMatchObject({ state: "ASSIGNED", riderReference: "RIDER-2" });
  expect((await stopOf(b!)).fulfillmentId).toBe(secondTripId);
  return { ...seeded, secondTripId };
}

const CHOICE_PENDING_REFUSAL =
  "The shopper has been asked whether to deliver the rest of this order or cancel it. Wait for their answer before collecting these items.";

/** A claimed SLA job, as the worker hands it to the handler. Without a stage it is the first check that payment queues. */
const slaJob = (sliceId: string, stage?: "nudge" | "alert" | "cancel", payload: ClaimedJob["payload"] = {}): ClaimedJob => ({
  id: randomUUID(), type: "VENDOR_ORDER_SLA_CHECK", entityId: sliceId, payload, attempts: 1,
  uniqueIntentKey: vendorOrderSlaKey(sliceId, stage), leaseOwner: "test",
});

const choiceJob = (orderId: string): ClaimedJob => ({
  id: randomUUID(), type: "ORDER_CHOICE_DEADLINE", entityId: orderId, payload: {}, attempts: 1,
  uniqueIntentKey: orderChoiceDeadlineKey(orderId), leaseOwner: "test",
});

/** The browser that placed the order, as the route sees it: its guest session and no private-link session. */
const guestOf = async (orderId: string): Promise<OrderViewer> => {
  const order = await orderOf(orderId);
  return { guestSession: await db().guestSession.findUniqueOrThrow({ where: { id: order.guestSessionId }, select: { id: true, expiresAt: true } }), orderSessionTokens: [], customer: null };
};

const respond = async (who: Parameters<typeof respondToShopperChoice>[0], orderId: string, choice: "DELIVER_REMAINING" | "CANCEL_REST", idempotencyKey = key()) =>
  respondToShopperChoice(who, { orderId, expectedVersion: (await orderOf(orderId)).version, choice, reason: "The customer answered" }, idempotencyKey, null);

/** Resolves once some session is waiting for a row lock: the command under test, queued behind a blocker. */
async function someoneWaitsForALock() {
  for (let i = 0; i < 120; i++) {
    const [row] = await db().$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*) AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`;
    if (row && row.waiting > 0n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("no session started waiting for a lock");
}

/**
 * Runs `attempt` while another transaction holds the rows `lock` takes, lets that transaction make
 * `change` and commit only once the attempt is queued behind it, and returns the error the attempt
 * ended with (null when it succeeded).
 */
async function raceBehind(lock: (tx: Tx) => Promise<unknown>, change: (tx: Tx) => Promise<unknown>, attempt: () => Promise<unknown>) {
  let locked!: () => void;
  let release!: () => void;
  const hasLocks = new Promise<void>((resolve) => (locked = resolve));
  const mayCommit = new Promise<void>((resolve) => (release = resolve));
  const blocker = transaction(async (tx) => {
    await lock(tx);
    locked();
    await mayCommit;
    await change(tx);
  });
  await hasLocks;
  const outcome = attempt().then(() => null, (error: unknown) => error);
  try {
    await someoneWaitsForALock();
  } finally {
    release();
    await blocker;
  }
  return outcome;
}

/** Everything a refused command on an order must leave untouched. */
async function everythingOf(orderId: string) {
  const variantIds = (await db().orderLine.findMany({ where: { orderId }, select: { variantId: true } })).map((l) => l.variantId);
  return {
    order: await orderOf(orderId),
    slices: await db().vendorOrder.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    stops: await db().fulfillmentStop.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    lots: await db().inventoryLot.findMany({ where: { variantId: { in: variantIds } }, orderBy: { id: "asc" } }),
    allocations: await db().allocation.findMany({ where: { orderLine: { orderId } }, orderBy: { id: "asc" } }),
    obligations: await db().refundObligation.count({ where: { orderId } }),
    cases: await db().refundCase.count({ where: { orderId } }),
    idempotencyRecords: await db().idempotencyRecord.count(),
    audits: await db().auditEvent.count(),
    notifications: await db().vendorNotification.count(),
  };
}

async function sqlOf(fn: () => Promise<unknown>) {
  const run = await captureSql(fn);
  if (run.error) throw run.error;
  return run.queries.map((q) => q.query);
}
const firstIndex = (queries: string[], pattern: RegExp) => queries.findIndex((q) => pattern.test(q));

/** A paid order held because its stock could not be allocated, as payment leaves it. */
async function stockHeldOrder(sliceState: "ON_HOLD" | "AWAITING_PAYMENT" = "ON_HOLD") {
  const seeded = await twoShops({ state: "ON_HOLD" });
  await db().order.update({ where: { id: seeded.orderId }, data: { holdReason: "STOCK_UNAVAILABLE" } });
  await db().vendorOrder.updateMany({ where: { orderId: seeded.orderId }, data: { state: sliceState } });
  await transaction((tx) => openRefundCase(tx, { orderId: seeded.orderId, receiptId: seeded.receiptId, source: "STOCK_HOLD", reason: "Paid order could not be fully allocated" }));
  return seeded;
}

const resolveHold = async (orderId: string, cancelVendorOrderIds: string[]) =>
  resolveStockHold(ops, { orderId, expectedVersion: (await orderOf(orderId)).version, cancelVendorOrderIds, reason: "Shop A has no stock" }, key(), null);

/** Writes a new settings version with other values, as Staff -> Settings would after the order was placed. */
async function newSettingsVersion(patch: Record<string, unknown>) {
  await ownerQuery(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'Test settings') || $1::jsonb)).*
       FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
    [JSON.stringify(patch)],
  );
}

// ---- open minutes ------------------------------------------------------------------------------

describe("open minutes in Africa/Kigali", () => {
  it("counts only the minutes a shop is open", () => {
    const start = kigali("tue", "10:00");
    expect(addOpenMinutes(start, 60, MON_SAT)).toEqual(kigali("tue", "11:00"));
    expect(openMinutesBetween(start, kigali("tue", "11:00"), MON_SAT)).toBe(60);
    expect(openMinutesBetween(kigali("tue", "11:00"), start, MON_SAT)).toBe(-60);
    // Before opening: the clock starts when the shop opens.
    expect(addOpenMinutes(kigali("tue", "06:00"), 15, MON_SAT)).toEqual(kigali("tue", "08:15"));
  });

  it("pauses overnight and on a closed Sunday", () => {
    // 10 open minutes are left on Tuesday; the other 50 run from Wednesday 08:00.
    expect(addOpenMinutes(kigali("tue", "18:50"), 60, MON_SAT)).toEqual(kigali("tue", "08:50", 1));
    expect(openMinutesBetween(kigali("tue", "18:50"), kigali("tue", "08:50", 1), MON_SAT)).toBe(60);
    // Saturday 18:30 + 60: 30 minutes on Saturday, none on Sunday, 30 on Monday.
    const saturday = kigali("sat", "18:30");
    expect(addOpenMinutes(saturday, 60, MON_SAT)).toEqual(kigali("sat", "08:30", 2));
    expect(openMinutesBetween(kigali("sat", "19:00"), kigali("sat", "08:00", 2), MON_SAT)).toBe(0);
    expect(openMinutesBetween(saturday, kigali("sat", "12:00", 1), MON_SAT)).toBe(30);
  });

  it("falls back to wall-clock minutes when the hours are missing, malformed or all closed", () => {
    const night = kigali("sat", "23:00");
    const allClosed = { timezone: "Africa/Kigali", mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null };
    const malformed = { ...MON_SAT, mon: { opens: "25:00", closes: "07:00" } };
    for (const hours of [null, undefined, "08:00-19:00", malformed, allClosed, { ...MON_SAT, timezone: "UTC" }]) {
      expect(addOpenMinutes(night, 60, hours)).toEqual(plus(night, 60));
      expect(openMinutesBetween(night, plus(night, 90), hours)).toBe(90);
    }
  });
});

// ---- the shop acceptance SLA -------------------------------------------------------------------

describe("handleVendorOrderSlaCheck", () => {
  it("nudges at 15 open minutes, alerts at 30 and cancels at 60", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [a, b], sellerIds: [sellerA] } = await twoShops({ allocations: "COMMITTED" });
    await setHours(sellerA!, MON_SAT);
    await planStops(orderId);
    const paidAt = (await orderOf(orderId)).paidAt!;
    // As payment queues it (Task 6): the deadline it writes is replaced by the cancel deadline.
    await db().vendorOrder.update({ where: { id: a! }, data: { slaDeadlineAt: plus(paidAt, 30) } });

    // Minute 5: too early. The nudge is queued for the exact minute.
    setNow(plus(paidAt, 5));
    expect(await handleVendorOrderSlaCheck(slaJob(a!))).toEqual({ kind: "DONE" });
    expect(await sliceOf(a!)).toMatchObject({ slaDeadlineAt: plus(paidAt, 60), slaNudgeSentAt: null, slaAlertSentAt: null });
    expect(await jobOf(vendorOrderSlaKey(a!, "nudge"))).toMatchObject({ type: "VENDOR_ORDER_SLA_CHECK", entityId: a, dueAt: plus(paidAt, 15) });
    expect(await db().vendorNotification.count()).toBe(0);

    // Minute 15: the seller is reminded; the call alert is queued for minute 30.
    setNow(plus(paidAt, 15));
    expect(await handleVendorOrderSlaCheck(slaJob(a!, "nudge"))).toEqual({ kind: "DONE" });
    expect((await sliceOf(a!)).slaNudgeSentAt).not.toBeNull();
    expect(await audits(a!, "VENDOR_SLA_NUDGE")).toMatchObject([{ actorType: "SYSTEM", entityType: "vendor_order" }]);
    const owner = await db().sellerMembership.findFirstOrThrow({ where: { sellerId: sellerA! } });
    const notices = await db().vendorNotification.findMany();
    expect(notices).toMatchObject([{ sellerId: sellerA, eventType: "VENDOR_ORDER_SLA_REMINDER", recipientEmail: owner.email, dedupeKey: `vendor-order-sla-reminder:${a}` }]);
    expect(await jobOf(`vendor-email:${notices[0]!.id}`)).toMatchObject({ type: "VENDOR_NOTIFICATION_SEND" });
    expect(await jobOf(`vendor-push:${notices[0]!.id}`)).toMatchObject({ type: "VENDOR_PUSH_SEND" });
    expect(await jobOf(vendorOrderSlaKey(a!, "alert"))).toMatchObject({ entityId: a, dueAt: plus(paidAt, 30) });
    // A second run of the same stage changes nothing.
    await handleVendorOrderSlaCheck(slaJob(a!, "nudge"));
    expect(await audits(a!, "VENDOR_SLA_NUDGE")).toHaveLength(1);
    expect(await db().vendorNotification.count()).toBe(1);

    // Minute 30: Operations is alerted to call the shop; the cancel is queued for the deadline.
    setNow(plus(paidAt, 30));
    expect(await handleVendorOrderSlaCheck(slaJob(a!, "alert"))).toEqual({ kind: "DONE" });
    expect((await sliceOf(a!)).slaAlertSentAt).not.toBeNull();
    expect(await audits(a!, "VENDOR_SLA_CALL_ALERT")).toHaveLength(1);
    expect(await jobOf(vendorOrderSlaKey(a!, "cancel"))).toMatchObject({ entityId: a, dueAt: plus(paidAt, 60) });
    expect((await sliceOf(a!)).state).toBe("PAID_PENDING_ACCEPT");

    // Minute 60: the slice is cancelled by the system, its refund is owed and its pickup stop is closed.
    setNow(plus(paidAt, 60));
    expect(await handleVendorOrderSlaCheck(slaJob(a!, "cancel"))).toEqual({ kind: "DONE" });
    expect(await sliceOf(a!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
    expect(await audits(a!, "VENDOR_ORDER_CANCELLED")).toMatchObject([{ actorType: "SYSTEM", actorId: null }]);
    expect(await obligationsOf(orderId)).toMatchObject([{ source: "PARTIAL_CANCEL", amountRwf: 5_000n, vendorOrderId: a, dedupeKey: `partial-cancel:${a}:1` }]);
    expect(await stopOf(a!)).toMatchObject({ state: "CANCELLED", pickupCodeEncrypted: null, pickupCodeHash: null });
    // The other shop and the order go on.
    expect((await sliceOf(b!)).state).toBe("PAID_PENDING_ACCEPT");
    expect(await stopOf(b!)).toMatchObject({ state: "PENDING_PACK" });
    expect(await orderOf(orderId)).toMatchObject({ state: "PAID", effectiveDeliveryRwf: 2_000n, shopperChoiceState: null });
    // A late duplicate is a no-op.
    expect(await handleVendorOrderSlaCheck(slaJob(a!, "cancel"))).toEqual({ kind: "DONE" });
    expect(await obligationsOf(orderId)).toHaveLength(1);
  });

  it("closed hours do not burn SLA time: a Saturday evening order runs on into Monday", async () => {
    setNow(kigali("sat", "18:50"));
    const { vendorOrderIds: [a], sellerIds: [sellerA], orderId } = await twoShops({ allocations: "COMMITTED" });
    await setHours(sellerA!, MON_SAT);
    const paidAt = (await orderOf(orderId)).paidAt!;
    const monday = kigali("sat", "08:00", 2);
    const openLeftOnSaturday = (kigali("sat", "19:00").getTime() - paidAt.getTime()) / MINUTE; // a little under 10

    // Saturday 19:30, closed: nothing is sent; the nudge waits for Monday morning.
    setNow(kigali("sat", "19:30"));
    expect(await handleVendorOrderSlaCheck(slaJob(a!))).toEqual({ kind: "DONE" });
    expect(await sliceOf(a!)).toMatchObject({ slaDeadlineAt: plus(monday, 60 - openLeftOnSaturday), slaNudgeSentAt: null });
    expect(await jobOf(vendorOrderSlaKey(a!, "nudge"))).toMatchObject({ dueAt: plus(monday, 15 - openLeftOnSaturday) });

    // Sunday noon: a stage woken early waits for its minute; it never nudges or cancels a closed shop.
    setNow(kigali("sat", "12:00", 1));
    const early = await handleVendorOrderSlaCheck(slaJob(a!, "nudge"));
    expect(early.kind).toBe("RETRY");
    expect((early as { afterSeconds: number }).afterSeconds).toBeGreaterThan(19 * 3_600);
    expect((await sliceOf(a!)).slaNudgeSentAt).toBeNull();
    expect(await handleVendorOrderSlaCheck(slaJob(a!, "cancel"))).toMatchObject({ kind: "DONE" });
    expect((await sliceOf(a!)).state).toBe("PAID_PENDING_ACCEPT");

    // Monday: 08:06 nudge, 08:21 alert, 08:51 cancel.
    setNow(kigali("sat", "08:06", 2));
    await handleVendorOrderSlaCheck(slaJob(a!, "nudge"));
    expect((await sliceOf(a!)).slaNudgeSentAt).not.toBeNull();
    expect((await sliceOf(a!)).slaAlertSentAt).toBeNull();
    setNow(kigali("sat", "08:21", 2));
    await handleVendorOrderSlaCheck(slaJob(a!, "alert"));
    expect((await sliceOf(a!)).slaAlertSentAt).not.toBeNull();
    expect((await sliceOf(a!)).state).toBe("PAID_PENDING_ACCEPT");
    setNow(kigali("sat", "08:51", 2));
    await handleVendorOrderSlaCheck(slaJob(a!, "cancel"));
    expect((await sliceOf(a!)).state).toBe("CANCELLED_BEFORE_PICKUP");
  });

  it("uses wall-clock minutes when the shop has no usable hours", async () => {
    const allClosed = { timezone: "Africa/Kigali", mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null };
    for (const hours of [undefined, { ...MON_SAT, sat: { opens: "25:00", closes: "07:00" } }, allClosed]) {
      setNow(kigali("sat", "23:00"));
      const { orderId, vendorOrderIds: [a], sellerIds: [sellerA] } = await twoShops({ allocations: "COMMITTED" });
      if (hours) await setHours(sellerA!, hours);
      const paidAt = (await orderOf(orderId)).paidAt!;
      setNow(plus(paidAt, 20));
      // The first check runs late, at minute 20: it is the nudge.
      expect(await handleVendorOrderSlaCheck(slaJob(a!))).toEqual({ kind: "DONE" });
      expect(await sliceOf(a!)).toMatchObject({ slaDeadlineAt: plus(paidAt, 60) });
      expect((await sliceOf(a!)).slaNudgeSentAt).not.toBeNull();
      expect(await jobOf(vendorOrderSlaKey(a!, "alert"))).toMatchObject({ dueAt: plus(paidAt, 30) });
    }
  });

  it("starts from the time in the job when the slice was opened after payment", async () => {
    setNow(kigali("tue", "10:00"));
    const { vendorOrderIds: [a] } = await twoShops();
    const startedAt = kigali("tue", "14:00");
    setNow(plus(startedAt, 16));
    await handleVendorOrderSlaCheck(slaJob(a!, undefined, { startedAt: startedAt.toISOString() }));
    expect(await sliceOf(a!)).toMatchObject({ slaDeadlineAt: plus(startedAt, 60) });
    expect((await sliceOf(a!)).slaNudgeSentAt).not.toBeNull();
  });

  it("does nothing once the slice is accepted or cancelled, or the order is cancelled", async () => {
    setNow(kigali("tue", "10:00"));
    const accepted = await twoShops({ allocations: "COMMITTED" });
    await accept(accepted.orderId, accepted.vendorOrderIds[0]!);
    const cancelled = await twoShops({ allocations: "COMMITTED" });
    await cancelSlice(cancelled.orderId, cancelled.vendorOrderIds[0]!);
    const whole = await twoShops({ allocations: "COMMITTED" });
    await command(whole.orderId, { action: "CANCEL", reason: "The customer cancelled" });
    const jobsBefore = await db().outboxJob.count();
    const auditsBefore = await db().auditEvent.count();

    advanceSeconds(3 * 3_600);
    for (const sliceId of [accepted.vendorOrderIds[0]!, cancelled.vendorOrderIds[0]!, whole.vendorOrderIds[0]!, randomUUID()]) {
      for (const stage of [undefined, "nudge", "alert", "cancel"] as const) {
        expect(await handleVendorOrderSlaCheck(slaJob(sliceId, stage))).toEqual({ kind: "DONE" });
      }
    }
    expect(await db().outboxJob.count()).toBe(jobsBefore);
    expect(await db().auditEvent.count()).toBe(auditsBefore);
    expect(await db().vendorNotification.count()).toBe(0);
    expect((await sliceOf(accepted.vendorOrderIds[0]!)).state).toBe("ACCEPTED");
  });

  it("minute 60 against a change to the order: the cancel retries on VERSION_CONFLICT and an accept wins", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [a] } = await twoShops({ allocations: "COMMITTED" });
    const paidAt = (await orderOf(orderId)).paidAt!;
    await db().vendorOrder.update({ where: { id: a! }, data: { slaDeadlineAt: plus(paidAt, 60), slaNudgeSentAt: plus(paidAt, 15), slaAlertSentAt: plus(paidAt, 30) } });
    setNow(plus(paidAt, 61));

    // Another command holds the order and changes it while the SLA job has already read it.
    let locked!: () => void;
    let release!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const holder = transaction(async (tx) => {
      await setCommandTimeouts(tx);
      await lockOrderAggregate(tx, orderId);
      await tx.order.update({ where: { id: orderId }, data: { version: { increment: 1 } } });
      locked();
      await gate;
    });
    await isLocked;
    const running = handleVendorOrderSlaCheck(slaJob(a!, "cancel"));
    await new Promise((resolve) => setTimeout(resolve, 700));
    release();
    await holder;
    const outcome = await running;
    expect(outcome).toMatchObject({ kind: "RETRY", errorCode: "VERSION_CONFLICT" });
    expect((outcome as { afterSeconds: number }).afterSeconds).toBeLessThanOrEqual(30);
    expect((await sliceOf(a!)).state).toBe("PAID_PENDING_ACCEPT");
    expect(await obligationsOf(orderId)).toHaveLength(0);

    // The shop accepts before the retry: the retry finds nothing to cancel.
    await accept(orderId, a!);
    expect(await handleVendorOrderSlaCheck(slaJob(a!, "cancel"))).toEqual({ kind: "DONE" });
    expect((await sliceOf(a!)).state).toBe("ACCEPTED");
    expect(await obligationsOf(orderId)).toHaveLength(0);

    // With nothing in the way the retry cancels.
    const late = await twoShops({ allocations: "COMMITTED" });
    const lateSlice = late.vendorOrderIds[0]!;
    await db().vendorOrder.update({ where: { id: lateSlice }, data: { slaDeadlineAt: plus(paidAt, 60), slaNudgeSentAt: plus(paidAt, 15), slaAlertSentAt: plus(paidAt, 30) } });
    expect(await handleVendorOrderSlaCheck(slaJob(lateSlice, "cancel"))).toEqual({ kind: "DONE" });
    expect((await sliceOf(lateSlice)).state).toBe("CANCELLED_BEFORE_PICKUP");
  });

  /**
   * A two-shop order split over two trips. Shop A accepted and its items left on the first trip, so
   * the order is DISPATCHED. Shop B never answered: its slice waits, uncollected, on the second trip.
   */
  async function firstTripGone() {
    setNow(kigali("tue", "10:00"));
    const seeded = await twoShops({ allocations: "COMMITTED" });
    const { orderId, vendorOrderIds: [a, b] } = seeded;
    await planStops(orderId);
    await accept(orderId, a!);
    await command(orderId, { action: "START_PREPARATION", reason: "Packing" });
    await splitOverrideFulfillment(ops, { orderId, expectedOrderVersion: (await orderOf(orderId)).version, vendorOrderIds: [b!], reason: "Shop B goes later" }, key(), null);
    await pickupOverride(orderId, a!);
    await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-1" });
    await command(orderId, { action: "HAND_OVER", reason: "Collected", riderReference: "RIDER-1", occurredAt: now().toISOString() });
    expect((await orderOf(orderId)).state).toBe("DISPATCHED");
    expect((await sliceOf(b!)).state).toBe("PAID_PENDING_ACCEPT");
    return { ...seeded, secondTripId: (await tripOf(orderId, 2)).id };
  }

  const lotOf = async (orderId: string, sellerId: string) => {
    const line = await db().orderLine.findFirstOrThrow({ where: { orderId, variant: { product: { sellerId } } } });
    return db().inventoryLot.findFirstOrThrow({ where: { variantId: line.variantId } });
  };

  it("on a split order whose first trip has left, a silent shop waiting on the second trip is cancelled at minute 60", async () => {
    const { orderId, vendorOrderIds: [a, b], sellerIds: [, sellerB] } = await firstTripGone();
    const committed = await lotOf(orderId, sellerB!);
    expect(committed.committedQty).toBe(1);

    await atCancelDeadline(orderId, b!);
    const queries = await sqlOf(async () => expect(await handleVendorOrderSlaCheck(slaJob(b!, "cancel"))).toEqual({ kind: "DONE" }));

    // Shop B's slice is cancelled like any other: stock back on the shelf, its pickup closed, the refund owed.
    expect(await sliceOf(b!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
    expect(await db().inventoryLot.findUniqueOrThrow({ where: { id: committed.id } })).toMatchObject({ committedQty: 0, reservedQty: 0, quantityOnHand: committed.quantityOnHand });
    expect(await db().allocation.findFirstOrThrow({ where: { lotId: committed.id } })).toMatchObject({ state: "RELEASED" });
    expect(await stopOf(b!)).toMatchObject({ state: "CANCELLED", pickupCodeHash: null, pickupCodeEncrypted: null });
    expect(await obligationsOf(orderId)).toMatchObject([{ source: "PARTIAL_CANCEL", vendorOrderId: b, amountRwf: 7_500n }]);
    expect(await audits(b!, "VENDOR_ORDER_CANCELLED")).toMatchObject([{ actorType: "SYSTEM" }]);
    // The stops of the slice are read through the order, never by scanning the table.
    const stopReads = queries.filter((q) => /FROM "commerce"\."fulfillment_stops"/.test(q) && /"vendor_order_id"/.test(q) && !/UPDATE/.test(q));
    expect(stopReads.length).toBeGreaterThan(0);
    for (const q of stopReads) expect(q).toMatch(/"order_id"/);

    // Shop A's items are still on their way: the order stays DISPATCHED and no choice is asked.
    expect(await orderOf(orderId)).toMatchObject({ state: "DISPATCHED", shopperChoiceState: null });
    expect((await sliceOf(a!)).state).toBe("IN_TRANSIT");
    expect(await audits(orderId, ORDER_DELIVERED_AFTER_SLICE_CANCEL)).toHaveLength(0);
    // The first trip's delivery then completes the order as usual.
    await command(orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: now().toISOString(), confirmationReference: "Signed" });
    expect((await orderOf(orderId)).state).toBe("DELIVERED");
    expect((await sliceOf(a!)).state).toBe("DELIVERED");

    // The worker runs the same job to the end: nothing is left for Operations.
    const again = await firstTripGone();
    await atCancelDeadline(again.orderId, again.vendorOrderIds[1]!);
    await transaction((tx) => enqueueJob(tx, { type: "VENDOR_ORDER_SLA_CHECK", uniqueIntentKey: vendorOrderSlaKey(again.vendorOrderIds[1]!, "cancel"), entityId: again.vendorOrderIds[1]! }));
    await runDueJobs({ batchSize: 20, maxRuntimeMs: 20_000 });
    expect(await jobOf(vendorOrderSlaKey(again.vendorOrderIds[1]!, "cancel"))).toMatchObject({ state: "SUCCEEDED" });
    expect((await sliceOf(again.vendorOrderIds[1]!)).state).toBe("CANCELLED_BEFORE_PICKUP");
  });

  it("when the first trip is already delivered, cancelling the silent shop's slice completes the order: DELIVERED, the shopper told, returns open", async () => {
    const { orderId, vendorOrderIds: [a, b], sellerIds: [sellerA] } = await firstTripGone();
    await command(orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: now().toISOString(), confirmationReference: "Signed" });
    // Shop B's trip has not left, so the order is still out.
    expect((await orderOf(orderId)).state).toBe("DISPATCHED");
    expect((await sliceOf(a!)).state).toBe("DELIVERED");
    expect(await getOrderReturns(ops, orderId)).toMatchObject({ deliveredConfirmedAt: null, canRecord: false });
    // The shopper's browser asked to be told about this order, and order alerts are switched on.
    await newSettingsVersion({ pwa_push: true });
    const enrollment = await db().pushEnrollment.create({
      data: { orderId, deviceHash: randomUUID(), subscription: "synthetic", locale: "en", expiresAt: plus(now(), 7 * 24 * 60) },
    });
    const confirmedAt = (await tripOf(orderId, 1)).deliveredConfirmedAt!;
    const before = await orderOf(orderId);

    await atCancelDeadline(orderId, b!);
    expect(await handleVendorOrderSlaCheck(slaJob(b!, "cancel"))).toEqual({ kind: "DONE" });

    expect((await sliceOf(b!)).state).toBe("CANCELLED_BEFORE_PICKUP");
    expect(await stopOf(b!)).toMatchObject({ state: "CANCELLED", pickupCodeEncrypted: null });
    expect(await obligationsOf(orderId)).toMatchObject([{ source: "PARTIAL_CANCEL", vendorOrderId: b, amountRwf: 7_500n }]);
    // Nothing is left to deliver: the order is DELIVERED, once, by the system.
    const after = await orderOf(orderId);
    expect(after).toMatchObject({ state: "DELIVERED", shopperChoiceState: null });
    expect(after.version).toBeGreaterThan(before.version);
    expect(await audits(orderId, ORDER_DELIVERED_AFTER_SLICE_CANCEL)).toMatchObject([
      { actorType: "SYSTEM", entityType: "order", afterSummary: { state: "DELIVERED", vendorOrderId: b } },
    ]);
    expect(await db().pushDelivery.findMany({ where: { enrollmentId: enrollment.id } })).toMatchObject([{ event: "DELIVERED" }]);
    expect((await sliceOf(a!)).state).toBe("DELIVERED");
    expect(await tripOf(orderId, 2)).toMatchObject({ deliveredAt: null, collectedAt: null });

    // Shop A's delivered items can now be returned; the window runs from their own delivery.
    expect(await getOrderReturns(ops, orderId)).toMatchObject({ deliveredConfirmedAt: confirmedAt.toISOString(), withinWindow: true, canRecord: true });
    const line = await db().orderLine.findFirstOrThrow({ where: { orderId, variant: { product: { sellerId: sellerA! } } } });
    const returned = await acceptReturn(
      ops,
      { orderId, lines: [{ orderLineId: line.id, quantity: 1 }], reason: "FAULTY", sealed: false, disposition: "RETURN_TO_SELLER", collectionFeeRwf: 0, note: "Pump broken on arrival" },
      key(),
      null,
    );
    expect(returned.id).not.toBeNull();
    expect(returned.outsideWindowReason).toBeNull();
    // A second run of the job finds nothing to do.
    expect(await handleVendorOrderSlaCheck(slaJob(b!, "cancel"))).toEqual({ kind: "DONE" });
    expect(await audits(orderId, ORDER_DELIVERED_AFTER_SLICE_CANCEL)).toHaveLength(1);
  });

  it("staff and the shop itself can cancel a slice still waiting for a later trip, but not one whose trip has left", async () => {
    // Staff cancel shop B's waiting slice of a dispatched order.
    const first = await firstTripGone();
    expect(await cancelSlice(first.orderId, first.vendorOrderIds[1]!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", orderCancelled: false, needsShopperChoice: false });
    expect((await orderOf(first.orderId)).state).toBe("DISPATCHED");
    // Shop A's own slice left with the rider: nobody cancels it.
    await expectDomainError(cancelSlice(first.orderId, first.vendorOrderIds[0]!), "ACTION_NOT_ALLOWED");

    // The shop cancels its own waiting slice.
    const second = await firstTripGone();
    const vendorB = await vendorOf(second.sellerIds[1]!);
    const byShop = await cancelVendorOrder(
      vendorB,
      { orderId: second.orderId, vendorOrderId: second.vendorOrderIds[1]!, expectedVersion: (await orderOf(second.orderId)).version, reason: "Out of stock" },
      key(),
      null,
    );
    expect(byShop).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", orderCancelled: false });
    expect(await audits(second.vendorOrderIds[1]!, "VENDOR_ORDER_CANCELLED")).toMatchObject([{ actorType: "VENDOR", actorId: vendorB.membershipId }]);
  });

  it("a cancel refused for good goes to Operations at once: the slice's own pickup was collected, its trip has left, or the order is delivered", async () => {
    const refusedForGood = async (orderId: string, sliceId: string) => {
      const before = { slice: await sliceOf(sliceId), obligations: (await obligationsOf(orderId)).length };
      await atCancelDeadline(orderId, sliceId);
      expect(await handleVendorOrderSlaCheck(slaJob(sliceId, "cancel"))).toEqual({ kind: "NEEDS_REVIEW", errorCode: "VENDOR_SLA_CANCEL_REFUSED" });
      expect(await sliceOf(sliceId)).toMatchObject({ state: before.slice.state, version: before.slice.version });
      expect(await obligationsOf(orderId)).toHaveLength(before.obligations);
    };
    /** A shop slice put back to waiting, as a late SLA check would find a slice that was never accepted. */
    const neverAccepted = (sliceId: string) => db().vendorOrder.update({ where: { id: sliceId }, data: { state: "PAID_PENDING_ACCEPT", acceptedAt: null } });

    // 1. The slice's own pickup on the waiting trip was already collected by the rider.
    const collected = await firstTripGone();
    const collectedSlice = collected.vendorOrderIds[1]!;
    await db().fulfillmentStop.updateMany({ where: { vendorOrderId: collectedSlice }, data: { state: "COLLECTED", collectedAt: now() } });
    await refusedForGood(collected.orderId, collectedSlice);
    expect((await stopOf(collectedSlice)).state).toBe("COLLECTED");

    // 2. The slice's trip has left with the rider, though its own stop was never marked.
    const departed = await firstTripGone();
    const departedSlice = departed.vendorOrderIds[1]!;
    await db().fulfillment.update({ where: { id: departed.secondTripId }, data: { state: "COLLECTED", collectedAt: now() } });
    await refusedForGood(departed.orderId, departedSlice);
    expect((await stopOf(departedSlice)).state).not.toBe("CANCELLED");

    // 3. A dispatched order with no pickup stop for the slice: it rode the first trip.
    const stopFree = await twoShops({ state: "DISPATCHED", allocations: "COMMITTED" });
    await neverAccepted(stopFree.vendorOrderIds[1]!);
    expect(await db().fulfillmentStop.count({ where: { orderId: stopFree.orderId } })).toBe(0);
    await refusedForGood(stopFree.orderId, stopFree.vendorOrderIds[1]!);

    // 4. The order is delivered.
    const done = await twoShops({ state: "DELIVERED", paid: true });
    await neverAccepted(done.vendorOrderIds[1]!);
    await refusedForGood(done.orderId, done.vendorOrderIds[1]!);
    expect((await orderOf(done.orderId)).state).toBe("DELIVERED");

    // The worker parks the job for Operations on its first run, with no retries in between.
    await transaction((tx) => enqueueJob(tx, { type: "VENDOR_ORDER_SLA_CHECK", uniqueIntentKey: vendorOrderSlaKey(departedSlice, "cancel"), entityId: departedSlice }));
    await runDueJobs({ batchSize: 20, maxRuntimeMs: 20_000 });
    expect(await jobOf(vendorOrderSlaKey(departedSlice, "cancel"))).toMatchObject({ state: "NEEDS_REVIEW", attempts: 1, lastErrorCode: "VENDOR_SLA_CANCEL_REFUSED" });
  });

  it("a cancel refused only because a payment is unfinished is tried again, and goes through once the payment is settled", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [a] } = await twoShops({ allocations: "COMMITTED" });
    // Another payment intent of this order is still with the provider (ruling R10).
    const paid = await db().paymentAttempt.findFirstOrThrow({ where: { orderId } });
    const unfinished = await db().paymentAttempt.create({
      data: {
        orderId, provider: paid.provider, providerDepositId: randomUUID(), orderSnapshotRevision: paid.orderSnapshotRevision, amountRwf: paid.amountRwf,
        method: paid.method, payerPhoneEncrypted: paid.payerPhoneEncrypted, payerPhoneMasked: paid.payerPhoneMasked, state: "PENDING", initiationAcceptedAt: now(),
      },
    });
    await atCancelDeadline(orderId, a!);
    expect(await handleVendorOrderSlaCheck(slaJob(a!, "cancel"))).toEqual({ kind: "RETRY", afterSeconds: 300, errorCode: "VENDOR_SLA_CANCEL_REFUSED" });
    expect((await sliceOf(a!)).state).toBe("PAID_PENDING_ACCEPT");

    await db().paymentAttempt.update({ where: { id: unfinished.id }, data: { state: "FAILED", resolvedAt: now() } });
    expect(await handleVendorOrderSlaCheck(slaJob(a!, "cancel"))).toEqual({ kind: "DONE" });
    expect((await sliceOf(a!)).state).toBe("CANCELLED_BEFORE_PICKUP");
  });
});

// ---- the worker --------------------------------------------------------------------------------

describe("worker", () => {
  it("runs both job types with their real handlers", async () => {
    expect([...DEFERRED_JOB_TYPES]).toEqual(["VENDOR_PAYOUT_BATCH"]);
    expect(handledJobTypes()).toEqual(expect.arrayContaining(["VENDOR_ORDER_SLA_CHECK", "ORDER_CHOICE_DEADLINE"]));

    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [a] } = await twoShops({ allocations: "COMMITTED" });
    const paidAt = (await orderOf(orderId)).paidAt!;
    // The job as payment queues it: entity = the slice, first due 15 minutes after payment.
    await transaction(async (tx) => {
      await enqueueJob(tx, { type: "VENDOR_ORDER_SLA_CHECK", uniqueIntentKey: "vendor-order-sla:" + a, entityId: a!, dueAt: plus(paidAt, 15) });
      await enqueueJob(tx, { type: "ORDER_CHOICE_DEADLINE", uniqueIntentKey: orderChoiceDeadlineKey(orderId), entityId: orderId });
    });
    await runDueJobs({ batchSize: 20, maxRuntimeMs: 20_000 });
    expect(await jobOf("vendor-order-sla:" + a)).toMatchObject({ state: "READY", attempts: 0 });
    // No choice is open on this order: the deadline job has nothing to do.
    expect(await jobOf(orderChoiceDeadlineKey(orderId))).toMatchObject({ state: "SUCCEEDED", lastErrorCode: null });

    setNow(plus(paidAt, 15));
    await runDueJobs({ batchSize: 20, maxRuntimeMs: 20_000 });
    expect(await jobOf("vendor-order-sla:" + a)).toMatchObject({ state: "SUCCEEDED", lastErrorCode: null });
    expect((await sliceOf(a!)).slaNudgeSentAt).not.toBeNull();
    expect(await jobOf(vendorOrderSlaKey(a!, "alert"))).toMatchObject({ state: "READY", dueAt: plus(paidAt, 30) });
  });
});

// ---- F1: the shopper's choice ------------------------------------------------------------------

describe("shopper choice (F1, DR-149)", () => {
  it("the deadline is the next Kigali cutoff that leaves at least an hour", () => {
    expect(shopperChoiceDeadline(kigali("tue", "10:00"), "16:30")).toEqual(kigali("tue", "16:30"));
    expect(shopperChoiceDeadline(kigali("tue", "15:30"), "16:30")).toEqual(kigali("tue", "16:30"));
    expect(shopperChoiceDeadline(kigali("tue", "15:31"), "16:30")).toEqual(kigali("tue", "16:30", 1));
    expect(shopperChoiceDeadline(kigali("tue", "17:00"), "16:30")).toEqual(kigali("tue", "16:30", 1));
    expect(shopperChoiceDeadline(kigali("tue", "00:30"), "16:30")).toEqual(kigali("tue", "16:30"));
    // A stored cutoff that is not a clock time falls back to 16:30.
    expect(shopperChoiceDeadline(kigali("tue", "10:00"), "soon")).toEqual(kigali("tue", "16:30"));
  });

  it("opens when more than half is cancelled: PENDING, a deadline at the cutoff and its job", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [a, b] } = await twoShops({ allocations: "COMMITTED" });
    const shopperMessagesBefore = await db().outboxJob.count({ where: { type: "NOTIFICATION_SEND" } });

    const result = await cancelSlice(orderId, b!); // 6,000 of 10,000
    expect(result).toMatchObject({ needsShopperChoice: true, orderCancelled: false });
    const deadline = kigali("tue", "16:30");
    expect(await orderOf(orderId)).toMatchObject({ state: "PAID", shopperChoiceState: "PENDING", shopperChoiceDeadlineAt: deadline, shopperChoiceRespondedAt: null });
    expect(await jobOf(orderChoiceDeadlineKey(orderId))).toMatchObject({ type: "ORDER_CHOICE_DEADLINE", entityId: orderId, dueAt: deadline, state: "READY" });
    const [choice] = await audits(orderId, "PARTIAL_CANCEL_NEEDS_CHOICE");
    expect(choice!.afterSummary).toMatchObject({ vendorOrderIds: [b], cancelledRwf: 6_000, remainingSubtotalRwf: 4_000, deadlineAt: deadline.toISOString() });
    // No shopper message has a template for this yet, so none is queued.
    expect(await db().outboxJob.count({ where: { type: "NOTIFICATION_SEND" } })).toBe(shopperMessagesBefore);
    expect((await sliceOf(a!)).state).toBe("PAID_PENDING_ACCEPT");
  });

  it("opens when what remains costs less than its delivery, after the cutoff with tomorrow's deadline; a small cancel opens nothing", async () => {
    setNow(kigali("tue", "17:00"));
    const { orderId, vendorOrderIds: [, b] } = await seedThirdPartyOrder({
      sellers: [
        { subtotalRwf: 1_000n, lines: [{ quantity: 1, unitPriceRwf: 1_000n }], legDeliveryRwf: 2_000n },
        { subtotalRwf: 1_000n, lines: [{ quantity: 1, unitPriceRwf: 1_000n }], legDeliveryRwf: 1_500n },
      ],
    });
    expect(await cancelSlice(orderId, b!)).toMatchObject({ needsShopperChoice: true });
    expect(await orderOf(orderId)).toMatchObject({ shopperChoiceState: "PENDING", shopperChoiceDeadlineAt: kigali("tue", "16:30", 1) });

    const calm = await twoShops();
    expect(await cancelSlice(calm.orderId, calm.vendorOrderIds[0]!)).toMatchObject({ needsShopperChoice: false });
    expect(await orderOf(calm.orderId)).toMatchObject({ shopperChoiceState: null, shopperChoiceDeadlineAt: null });
    expect(await jobOf(orderChoiceDeadlineKey(calm.orderId))).toBeNull();
  });

  it("HAND_OVER waits for the choice; DELIVER_REMAINING lets the order go", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [a, b] } = await twoShops({ state: "PREPARING", allocations: "COMMITTED" });
    await planStops(orderId);
    // Shop A's items are collected first: once the choice is open, nothing more is collected until it is answered.
    await pickupOverride(orderId, a!);
    await cancelSlice(orderId, b!);
    expect((await orderOf(orderId)).shopperChoiceState).toBe("PENDING");
    await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-1" });
    const handOver = () => command(orderId, { action: "HAND_OVER", reason: "Collected", riderReference: "RIDER-1", occurredAt: now().toISOString() });
    await expectDomainError(handOver(), "ACTION_NOT_ALLOWED");
    expect((await orderOf(orderId)).state).toBe("PREPARING");

    // Only the order's own shopper, or staff who may cancel, can answer.
    const stranger = await db().guestSession.create({ data: { tokenHash: randomUUID(), expiresAt: plus(now(), 60) }, select: { id: true, expiresAt: true } });
    await expectDomainError(respond({ guestSession: stranger, orderSessionTokens: [], customer: null }, orderId, "DELIVER_REMAINING"), "NOT_FOUND");
    await expectDomainError(respond(await staffIdentity("FINANCE"), orderId, "DELIVER_REMAINING"), "FORBIDDEN");
    const guest = await guestOf(orderId);
    const stale = (await orderOf(orderId)).version - 1;
    await expectDomainError(respondToShopperChoice(guest, { orderId, expectedVersion: stale, choice: "DELIVER_REMAINING" }, key(), null), "VERSION_CONFLICT");
    expect((await orderOf(orderId)).shopperChoiceState).toBe("PENDING");

    const idempotencyKey = key();
    const input = { orderId, expectedVersion: (await orderOf(orderId)).version, choice: "DELIVER_REMAINING" as const };
    const answered = await respondToShopperChoice(guest, input, idempotencyKey, null);
    expect(answered).toMatchObject({ state: "PREPARING", shopperChoiceState: "DELIVER_REMAINING", orderCancelled: false, cancelled: [] });
    const order = await orderOf(orderId);
    expect(order).toMatchObject({ shopperChoiceState: "DELIVER_REMAINING", version: input.expectedVersion + 1 });
    expect(order.shopperChoiceRespondedAt).not.toBeNull();
    expect(await audits(orderId, "ORDER_SHOPPER_CHOICE_RESPONDED")).toMatchObject([{ actorType: "CUSTOMER", actorId: guest.guestSession!.id }]);
    // A replay returns the first answer; a second answer is refused.
    expect(await respondToShopperChoice(guest, input, idempotencyKey, null)).toEqual(answered);
    await expectDomainError(respond(guest, orderId, "CANCEL_REST"), "ACTION_NOT_ALLOWED");

    await handOver();
    expect((await orderOf(orderId)).state).toBe("DISPATCHED");
    // The deadline job finds the choice answered.
    setNow(kigali("tue", "16:31"));
    expect(await handleOrderChoiceDeadline(choiceJob(orderId))).toEqual({ kind: "DONE" });
    expect(await orderOf(orderId)).toMatchObject({ state: "DISPATCHED", shopperChoiceState: "DELIVER_REMAINING" });
  });

  it("CANCEL_REST cancels every remaining slice and the order, refunding all of it", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [a, b] } = await twoShops({ allocations: "COMMITTED" });
    await planStops(orderId);
    await cancelSlice(orderId, b!);

    const answered = await respond(ops, orderId, "CANCEL_REST");
    expect(answered).toMatchObject({ state: "CANCELLED", shopperChoiceState: "CANCEL_REST", orderCancelled: true });
    expect(answered.cancelled).toMatchObject([{ vendorOrderId: a, state: "CANCELLED_BEFORE_PICKUP", obligationRwf: 5_500, orderCancelled: true }]);
    const order = await orderOf(orderId);
    expect(order).toMatchObject({ state: "CANCELLED", shopperChoiceState: "CANCEL_REST", shopperChoiceDeadlineAt: kigali("tue", "16:30"), effectiveDeliveryRwf: 0n });
    expect(order.shopperChoiceRespondedAt).not.toBeNull();
    expect((await sliceOf(a!)).state).toBe("CANCELLED_BEFORE_PICKUP");
    // 7,500 for shop B, then 5,500 for shop A: the whole 13,000 receipt.
    const owed = (await obligationsOf(orderId)).filter((o) => o.source === "PARTIAL_CANCEL");
    expect(owed.map((o) => [o.vendorOrderId, o.amountRwf])).toEqual([[b, 7_500n], [a, 5_500n]]);
    expect(await db().fulfillmentStop.count({ where: { orderId, state: { not: "CANCELLED" } } })).toBe(0);
    expect(await db().allocation.count({ where: { orderLine: { orderId }, state: "COMMITTED" } })).toBe(0);
    expect(await audits(orderId, "ORDER_SHOPPER_CHOICE_RESPONDED")).toMatchObject([{ actorType: "STAFF", actorId: ops.staffId }]);
    expect(await handleOrderChoiceDeadline(choiceJob(orderId))).toEqual({ kind: "DONE" });
  });

  it("the deadline job waits when woken early, then cancels the rest; afterwards it is a no-op", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [a, b] } = await twoShops({ allocations: "COMMITTED" });
    await cancelSlice(orderId, b!);

    setNow(kigali("tue", "12:30"));
    const early = await handleOrderChoiceDeadline(choiceJob(orderId));
    expect(early.kind).toBe("RETRY");
    const wait = (early as { afterSeconds: number }).afterSeconds;
    expect(wait).toBeGreaterThan(4 * 3_600 - 60);
    expect(wait).toBeLessThanOrEqual(4 * 3_600);
    expect(await orderOf(orderId)).toMatchObject({ state: "PAID", shopperChoiceState: "PENDING" });

    setNow(kigali("tue", "16:30"));
    expect(await handleOrderChoiceDeadline(choiceJob(orderId))).toEqual({ kind: "DONE" });
    const order = await orderOf(orderId);
    expect(order).toMatchObject({ state: "CANCELLED", shopperChoiceState: "AUTO_CANCELLED", shopperChoiceDeadlineAt: kigali("tue", "16:30") });
    expect(order.shopperChoiceRespondedAt).not.toBeNull();
    expect((await sliceOf(a!)).state).toBe("CANCELLED_BEFORE_PICKUP");
    expect(await audits(a!, "VENDOR_ORDER_CANCELLED")).toMatchObject([{ actorType: "SYSTEM" }]);
    expect(await audits(orderId, "ORDER_SHOPPER_CHOICE_AUTO_CANCELLED")).toHaveLength(1);
    const total = (await obligationsOf(orderId)).filter((o) => o.source === "PARTIAL_CANCEL").reduce((sum, o) => sum + o.amountRwf, 0n);
    expect(total).toBe(13_000n);

    const auditsBefore = await db().auditEvent.count();
    expect(await handleOrderChoiceDeadline(choiceJob(orderId))).toEqual({ kind: "DONE" });
    expect(await handleOrderChoiceDeadline(choiceJob(randomUUID()))).toEqual({ kind: "DONE" });
    expect(await db().auditEvent.count()).toBe(auditsBefore);
    await expectDomainError(respond(await guestOf(orderId), orderId, "DELIVER_REMAINING"), "ACTION_NOT_ALLOWED");
  });

  it("the deadline job leaves an order that staff cancelled while the choice was open", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [, b] } = await twoShops({ allocations: "COMMITTED" });
    await cancelSlice(orderId, b!);
    await command(orderId, { action: "CANCEL", reason: "The customer called" });
    // The cancellation closed the choice with no answer.
    expect(await orderOf(orderId)).toMatchObject({ state: "CANCELLED", shopperChoiceState: null, shopperChoiceDeadlineAt: null, shopperChoiceRespondedAt: null });
    setNow(kigali("tue", "16:31"));
    expect(await handleOrderChoiceDeadline(choiceJob(orderId))).toEqual({ kind: "DONE" });
    expect(await audits(orderId, "ORDER_SHOPPER_CHOICE_AUTO_CANCELLED")).toHaveLength(0);
  });

  it("an answer racing the deadline: exactly one wins", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [, b] } = await twoShops({ allocations: "COMMITTED" });
    await cancelSlice(orderId, b!);
    const guest = await guestOf(orderId);
    setNow(kigali("tue", "16:30"));

    const [answer, deadline] = await Promise.allSettled([respond(guest, orderId, "DELIVER_REMAINING"), handleOrderChoiceDeadline(choiceJob(orderId))]);
    const order = await orderOf(orderId);
    if (answer.status === "fulfilled") {
      expect(order).toMatchObject({ state: "PAID", shopperChoiceState: "DELIVER_REMAINING" });
      expect(await audits(orderId, "ORDER_SHOPPER_CHOICE_AUTO_CANCELLED")).toHaveLength(0);
    } else {
      expect((answer.reason as { code?: string }).code).toMatch(/^(ACTION_NOT_ALLOWED|VERSION_CONFLICT)$/);
      expect(order).toMatchObject({ state: "CANCELLED", shopperChoiceState: "AUTO_CANCELLED" });
      expect(await audits(orderId, "ORDER_SHOPPER_CHOICE_RESPONDED")).toHaveLength(0);
    }
    // Neither deadlocks nor times out: the job always settles.
    expect(deadline).toMatchObject({ status: "fulfilled", value: { kind: "DONE" } });
  });

  it("while the choice is open no rider collects: both pickup commands refuse and the brief hides the codes; accepting and packing go on", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [a, b], sellerIds: [sellerA] } = await twoShops({ allocations: "COMMITTED" });
    await planStops(orderId);
    const code = decryptPickupCode((await stopOf(a!)).pickupCodeEncrypted!);
    // Before anything is cancelled the brief carries each shop's code.
    const before = await getDispatchBrief(ops, orderId);
    expect(before.trips[0]!.stops.map((stop) => stop.pickupCode !== null)).toEqual([true, true]);
    const spaced = before.trips[0]!.stops.find((stop) => stop.vendorOrderId === a)!.pickupCode!.spaced;
    expect(before.text).toContain(`Pickup code: ${spaced}`);
    expect(before.text).not.toContain("ON HOLD");

    await cancelSlice(orderId, b!); // 6,000 of 10,000: the shopper is asked
    expect((await orderOf(orderId)).shopperChoiceState).toBe("PENDING");

    // The shop may still accept and pack while the shopper decides.
    await accept(orderId, a!);
    await markVendorOrderReady(ops, { orderId, vendorOrderId: a!, expectedOrderVersion: (await orderOf(orderId)).version }, key(), null);
    expect(await sliceOf(a!)).toMatchObject({ state: "READY_FOR_PICKUP" });
    expect(await stopOf(a!)).toMatchObject({ state: "READY_FOR_PICKUP" });

    // Neither the shop's code nor an Operations override collects anything.
    const vendor = await vendorOf(sellerA!);
    const byCode = await expectDomainError(confirmStopPickupByCode(vendor, { orderId, vendorOrderId: a!, code }, key(), null), "ACTION_NOT_ALLOWED");
    expect((byCode as { message: string }).message).toBe(CHOICE_PENDING_REFUSAL);
    const byOverride = await expectDomainError(pickupOverride(orderId, a!), "ACTION_NOT_ALLOWED");
    expect((byOverride as { message: string }).message).toBe(CHOICE_PENDING_REFUSAL);
    const waiting = await stopOf(a!);
    expect(waiting).toMatchObject({ state: "READY_FOR_PICKUP", pickupCodeAttempts: 0, pickupCodeLockedAt: null, collectedAt: null });
    expect(waiting.pickupCodeEncrypted).not.toBeNull();
    expect((await sliceOf(a!)).state).toBe("READY_FOR_PICKUP");

    // The brief shows no code at all and says the order is on hold.
    const held = await getDispatchBrief(ops, orderId);
    expect(held.trips[0]!.stops).toMatchObject([{ vendorOrderId: a, state: "READY_FOR_PICKUP", pickupCode: null, pickupCodeLocked: false }]);
    expect(held.text).toContain("ON HOLD");
    expect(held.text).toContain("On hold: do not collect yet.");
    expect(held.text).not.toContain("Pickup code:");
    expect(held.text).not.toContain(spaced);

    // Answered: the code is back in the brief and the very same code collects.
    await respond(ops, orderId, "DELIVER_REMAINING");
    const released = await getDispatchBrief(ops, orderId);
    expect(released.trips[0]!.stops).toMatchObject([{ vendorOrderId: a, pickupCode: { spaced } }]);
    expect(released.text).toContain(`Pickup code: ${spaced}`);
    expect(released.text).not.toContain("ON HOLD");
    await confirmStopPickupByCode(vendor, { orderId, vendorOrderId: a!, code }, key(), null);
    expect(await stopOf(a!)).toMatchObject({ state: "COLLECTED", pickupCodeEncrypted: null });
    expect((await sliceOf(a!)).state).toBe("PICKED_UP");
  });

  it("the deadline cannot cancel what a rider collected before the choice opened: the job is left for Operations", async () => {
    setNow(kigali("tue", "10:00"));
    const { orderId, vendorOrderIds: [a, b] } = await twoShops({ state: "PREPARING", allocations: "COMMITTED" });
    await planStops(orderId);
    await pickupOverride(orderId, a!);
    await cancelSlice(orderId, b!);
    expect(await orderOf(orderId)).toMatchObject({ state: "PREPARING", shopperChoiceState: "PENDING" });

    setNow(kigali("tue", "16:30"));
    expect(await handleOrderChoiceDeadline(choiceJob(orderId))).toEqual({ kind: "NEEDS_REVIEW", errorCode: "ORDER_CHOICE_AUTO_CANCEL_REFUSED" });
    // Nothing was cancelled or decided for the shopper.
    expect(await orderOf(orderId)).toMatchObject({ state: "PREPARING", shopperChoiceState: "PENDING", shopperChoiceRespondedAt: null });
    expect((await sliceOf(a!)).state).toBe("PICKED_UP");
    expect(await audits(orderId, "ORDER_SHOPPER_CHOICE_AUTO_CANCELLED")).toHaveLength(0);
    expect((await obligationsOf(orderId)).map((o) => o.vendorOrderId)).toEqual([b]);
  });

  describe("a second partial cancel after DELIVER_REMAINING asks the shopper again", () => {
    /** Shop A 2,500, shop B 3,000, shop C 6,000: products 11,500. Cancelling C, then B, crosses the half twice. */
    const threeShops = () => seedThirdPartyOrder({
      sellers: [
        { subtotalRwf: 2_500n, lines: [{ quantity: 1, unitPriceRwf: 2_500n }], legDeliveryRwf: 1_500n },
        { subtotalRwf: 3_000n, lines: [{ quantity: 1, unitPriceRwf: 3_000n }], legDeliveryRwf: 1_500n },
        { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n },
      ],
      allocations: "COMMITTED",
    });

    it("re-opens PENDING with a new deadline and moves the waiting job to it", async () => {
      setNow(kigali("tue", "10:00"));
      const { orderId, vendorOrderIds: [a, b, c] } = await threeShops();
      expect(await cancelSlice(orderId, c!)).toMatchObject({ needsShopperChoice: true });
      expect(await jobOf(orderChoiceDeadlineKey(orderId))).toMatchObject({ state: "READY", dueAt: kigali("tue", "16:30") });
      await respond(await guestOf(orderId), orderId, "DELIVER_REMAINING");
      const answered = await orderOf(orderId);
      expect(answered).toMatchObject({ shopperChoiceState: "DELIVER_REMAINING" });
      expect(answered.shopperChoiceRespondedAt).not.toBeNull();

      // Tuesday 17:00, the first deadline's job has not run yet: shop B's items are cancelled too.
      setNow(kigali("tue", "17:00"));
      expect(await cancelSlice(orderId, b!)).toMatchObject({ needsShopperChoice: true, orderCancelled: false });
      const tomorrow = kigali("tue", "16:30", 1);
      expect(await orderOf(orderId)).toMatchObject({ state: "PAID", shopperChoiceState: "PENDING", shopperChoiceDeadlineAt: tomorrow, shopperChoiceRespondedAt: null });
      // Still one job for the order, now due at the new deadline, not at Tuesday's.
      expect(await db().outboxJob.count({ where: { type: "ORDER_CHOICE_DEADLINE", entityId: orderId } })).toBe(1);
      expect(await jobOf(orderChoiceDeadlineKey(orderId))).toMatchObject({ state: "RETRY_DUE", dueAt: tomorrow, leaseOwner: null });
      const asked = await audits(orderId, "PARTIAL_CANCEL_NEEDS_CHOICE");
      expect(asked.map((event) => (event.afterSummary as { vendorOrderIds: string[] }).vendorOrderIds)).toEqual(expect.arrayContaining([[c], [b]]));
      expect(asked).toHaveLength(2);
      // The handover waits again, and the shopper can answer again.
      expect((await sliceOf(a!)).state).toBe("PAID_PENDING_ACCEPT");
      expect(await respond(await guestOf(orderId), orderId, "DELIVER_REMAINING")).toMatchObject({ shopperChoiceState: "DELIVER_REMAINING", orderCancelled: false });
    });

    it("re-arms a deadline job that had already finished: the worker cancels the rest at the new deadline", async () => {
      setNow(kigali("tue", "10:00"));
      const { orderId, vendorOrderIds: [a, b, c] } = await threeShops();
      await cancelSlice(orderId, c!);
      await respond(ops, orderId, "DELIVER_REMAINING");
      // Tuesday's deadline passes: its job runs, finds the choice answered and finishes.
      setNow(kigali("tue", "16:31"));
      await runDueJobs({ batchSize: 20, maxRuntimeMs: 20_000 });
      expect(await jobOf(orderChoiceDeadlineKey(orderId))).toMatchObject({ state: "SUCCEEDED" });
      expect(await orderOf(orderId)).toMatchObject({ state: "PAID", shopperChoiceState: "DELIVER_REMAINING" });

      // Shop B's items are cancelled afterwards: the shopper is asked again, with tomorrow's deadline.
      expect(await cancelSlice(orderId, b!)).toMatchObject({ needsShopperChoice: true });
      const tomorrow = kigali("tue", "16:30", 1);
      expect(await orderOf(orderId)).toMatchObject({ shopperChoiceState: "PENDING", shopperChoiceDeadlineAt: tomorrow, shopperChoiceRespondedAt: null });
      expect(await jobOf(orderChoiceDeadlineKey(orderId))).toMatchObject({ state: "RETRY_DUE", dueAt: tomorrow });

      // Before the new deadline the worker leaves it; at the deadline it cancels what is left.
      setNow(kigali("tue", "12:00", 1));
      await runDueJobs({ batchSize: 20, maxRuntimeMs: 20_000 });
      expect(await orderOf(orderId)).toMatchObject({ state: "PAID", shopperChoiceState: "PENDING" });
      setNow(tomorrow);
      await runDueJobs({ batchSize: 20, maxRuntimeMs: 20_000 });
      expect(await orderOf(orderId)).toMatchObject({ state: "CANCELLED", shopperChoiceState: "AUTO_CANCELLED" });
      expect((await sliceOf(a!)).state).toBe("CANCELLED_BEFORE_PICKUP");
      expect(await jobOf(orderChoiceDeadlineKey(orderId))).toMatchObject({ state: "SUCCEEDED" });
    });

    it("does not ask again once the shopper chose to cancel the rest", async () => {
      setNow(kigali("tue", "10:00"));
      const cancelled = await threeShops();
      await cancelSlice(cancelled.orderId, cancelled.vendorOrderIds[2]!);
      await respond(ops, cancelled.orderId, "CANCEL_REST");
      expect(await orderOf(cancelled.orderId)).toMatchObject({ state: "CANCELLED", shopperChoiceState: "CANCEL_REST" });
      expect(await audits(cancelled.orderId, "PARTIAL_CANCEL_NEEDS_CHOICE")).toHaveLength(1);
      expect(await jobOf(orderChoiceDeadlineKey(cancelled.orderId))).toMatchObject({ state: "READY", dueAt: kigali("tue", "16:30") });
    });
  });
});

// ---- slice commands ----------------------------------------------------------------------------

describe("slice commands (M3b-1)", () => {
  it("lockPaymentSide locks in DR-011 order: orders, vendor_orders, fulfillments, fulfillment_stops, payment_attempts", async () => {
    const { orderId, vendorOrderIds: [a] } = await twoShops({ allocations: "COMMITTED" });
    await planStops(orderId);
    const queries = await sqlOf(() => cancelSlice(orderId, a!));
    const order = firstIndex(queries, /FROM commerce\.orders .*FOR UPDATE/);
    const slices = firstIndex(queries, /FROM commerce\.vendor_orders .*FOR UPDATE/);
    const fulfillments = firstIndex(queries, /FROM commerce\.fulfillments .*FOR UPDATE/);
    const stops = firstIndex(queries, /FROM commerce\.fulfillment_stops .*FOR UPDATE/);
    const attempts = firstIndex(queries, /FROM commerce\.payment_attempts .*FOR UPDATE/);
    expect(order).toBeGreaterThanOrEqual(0);
    expect(order).toBeLessThan(slices);
    expect(slices).toBeLessThan(fulfillments);
    expect(fulfillments).toBeLessThan(stops);
    expect(stops, "fulfillment_stops before payment_attempts").toBeLessThan(attempts);
    // The stop is written only after it was locked.
    expect(stops).toBeLessThan(firstIndex(queries, /UPDATE "?commerce"?\."?fulfillment_stops"?/));
  });

  it("the extra-stop rate snapshotted on the order outlives a settings change; a legacy order reads the settings", async () => {
    const threeShops = () => seedThirdPartyOrder({
      sellers: [
        { subtotalRwf: 5_000n, lines: [{ quantity: 1, unitPriceRwf: 5_000n }], legDeliveryRwf: 2_000n },
        { subtotalRwf: 5_000n, lines: [{ quantity: 1, unitPriceRwf: 5_000n }], legDeliveryRwf: 1_500n },
        { subtotalRwf: 2_000n, lines: [{ quantity: 1, unitPriceRwf: 2_000n }], legDeliveryRwf: 1_200n },
      ],
    });
    // Delivery 2,000 + 2 x 1,000 = 4,000 at the rate of the day.
    const snapshotted = await threeShops();
    await db().order.update({ where: { id: snapshotted.orderId }, data: { extraStopRateRwfSnapshot: 1_000n } });
    const legacy = await threeShops();
    expect((await orderOf(legacy.orderId)).effectiveDeliveryRwf).toBe(4_000n);
    await newSettingsVersion({ extra_stop_delivery_rwf: 5_000 });

    // Snapshot: 2,000 + 1 x 1,000 = 3,000, a drop of 1,000.
    expect(await cancelSlice(snapshotted.orderId, snapshotted.vendorOrderIds[2]!)).toMatchObject({ deliveryDropRwf: 1_000, obligationRwf: 3_000 });
    expect((await orderOf(snapshotted.orderId)).effectiveDeliveryRwf).toBe(3_000n);
    // No snapshot: today's 5,000 rate gives 7,000, and the fee never rises, so nothing drops.
    expect(await cancelSlice(legacy.orderId, legacy.vendorOrderIds[2]!)).toMatchObject({ deliveryDropRwf: 0, obligationRwf: 2_000 });
    expect((await orderOf(legacy.orderId)).effectiveDeliveryRwf).toBe(4_000n);
  });

  it("an overridden delivery fee (isDeliveryOverridden) stays until the last slice goes", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await twoShops();
    await db().order.update({ where: { id: orderId }, data: { isDeliveryOverridden: true } });
    expect(await cancelSlice(orderId, a!)).toMatchObject({ deliveryDropRwf: 0, obligationRwf: 4_000 });
    expect((await orderOf(orderId)).effectiveDeliveryRwf).toBe(3_000n);
    expect(await cancelSlice(orderId, b!)).toMatchObject({ deliveryDropRwf: 3_000, obligationRwf: 9_000, orderCancelled: true });
  });

  it("resolveStockHold wakes a surviving shop: PAID_PENDING_ACCEPT with a deadline, a stop, the SLA check and the seller notice", async () => {
    for (const sliceState of ["ON_HOLD", "AWAITING_PAYMENT"] as const) {
      setNow(kigali("tue", "10:00"));
      const { orderId, vendorOrderIds: [a, b], sellerIds: [, sellerB] } = await stockHeldOrder(sliceState);
      await setHours(sellerB!, MON_SAT);

      const result = await resolveHold(orderId, [a!]);
      expect(result).toMatchObject({ state: "PAID", allocated: true, orderCancelled: false, needsShopperChoice: false });
      const woken = await sliceOf(b!);
      expect(woken).toMatchObject({ state: "PAID_PENDING_ACCEPT", slaNudgeSentAt: null, slaAlertSentAt: null });
      const startedAt = woken.updatedAt;
      expect(woken.slaDeadlineAt).toEqual(plus(startedAt, 60));
      // The shop's own stock is committed for it.
      expect(await db().allocation.count({ where: { orderLine: { orderId }, state: "COMMITTED" } })).toBe(1);
      const stop = await stopOf(b!);
      expect(stop).toMatchObject({ state: "PENDING_PACK", orderId });
      expect(stop.pickupCodeHash).not.toBeNull();
      expect(await db().fulfillment.count({ where: { orderId, sequence: 1 } })).toBe(1);
      expect(await db().fulfillmentStop.count({ where: { vendorOrderId: a! } })).toBe(0);
      expect(await jobOf("vendor-order-sla:" + b)).toMatchObject({ type: "VENDOR_ORDER_SLA_CHECK", entityId: b, dueAt: plus(startedAt, 15), state: "READY" });
      expect(await db().vendorNotification.findMany({ where: { sellerId: sellerB! } })).toMatchObject([{ eventType: "VENDOR_ORDER_PAID", dedupeKey: `vendor-order-paid:${b}` }]);

      // Its first check, at minute 15, is the nudge, counted from the wake-up and not from the payment.
      setNow(plus(startedAt, 15));
      await runDueJobs({ batchSize: 20, maxRuntimeMs: 20_000 });
      expect(await sliceOf(b!)).toMatchObject({ state: "PAID_PENDING_ACCEPT", slaDeadlineAt: plus(startedAt, 60) });
      expect((await sliceOf(b!)).slaNudgeSentAt).not.toBeNull();
    }
  });

  it("resolveStockHold refuses to wake a shop that is suspended", async () => {
    const { orderId, vendorOrderIds: [a, b], sellerIds: [, sellerB] } = await stockHeldOrder();
    await db().seller.update({ where: { id: sellerB! }, data: { status: "SUSPENDED" } });
    await expectDomainError(resolveHold(orderId, [a!]), "ACTION_NOT_ALLOWED");
    expect(await orderOf(orderId)).toMatchObject({ state: "ON_HOLD", holdReason: "STOCK_UNAVAILABLE" });
    expect((await sliceOf(b!)).state).toBe("ON_HOLD");
    expect((await sliceOf(a!)).state).toBe("ON_HOLD");
  });

  it("cancelSuspendedSliceAndDispatch cancels only a suspended shop's slice and leaves the rest to go", async () => {
    const { orderId, vendorOrderIds: [a, b], sellerIds: [sellerA] } = await twoShops({ allocations: "COMMITTED" });
    await planStops(orderId);
    const run = async (staff: StaffIdentity, vendorOrderId: string, idempotencyKey = key()) =>
      cancelSuspendedSliceAndDispatch(staff, { orderId, vendorOrderId, expectedVersion: (await orderOf(orderId)).version, reason: "Shop suspended" }, idempotencyKey, null);

    // Not suspended yet: refused.
    await expectDomainError(run(ops, a!), "ACTION_NOT_ALLOWED");
    await db().seller.update({ where: { id: sellerA! }, data: { status: "SUSPENDED" } });
    await db().vendorOrder.update({ where: { id: a! }, data: { state: "ON_HOLD" } });
    await expectDomainError(run(await staffIdentity("FINANCE"), a!), "FORBIDDEN");
    await expectDomainError(run(ops, b!), "ACTION_NOT_ALLOWED");
    await expectDomainError(
      cancelSuspendedSliceAndDispatch(ops, { orderId, vendorOrderId: a!, expectedVersion: (await orderOf(orderId)).version - 1, reason: "Shop suspended" }, key(), null),
      "VERSION_CONFLICT",
    );

    const idempotencyKey = key();
    const input = { orderId, vendorOrderId: a!, expectedVersion: (await orderOf(orderId)).version, reason: "Shop suspended" };
    const result = await cancelSuspendedSliceAndDispatch(ops, input, idempotencyKey, null);
    expect(result).toEqual({
      vendorOrderId: a, state: "CANCELLED_BEFORE_PICKUP", deliveryDropRwf: 1_000, obligationRwf: 5_000, orderCancelled: false, needsShopperChoice: false,
      orderState: "PAID", remainingVendorOrderIds: [b],
    });
    expect(await sliceOf(a!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: "Shop suspended" });
    expect(await stopOf(a!)).toMatchObject({ state: "CANCELLED", pickupCodeEncrypted: null });
    expect(await sliceOf(b!)).toMatchObject({ state: "PAID_PENDING_ACCEPT" });
    expect(await stopOf(b!)).toMatchObject({ state: "PENDING_PACK" });
    expect(await obligationsOf(orderId)).toMatchObject([{ source: "PARTIAL_CANCEL", amountRwf: 5_000n, vendorOrderId: a }]);
    expect(await audits(orderId, "VENDOR_SUSPENDED_SLICE_CANCELLED")).toMatchObject([{ actorType: "STAFF", actorId: ops.staffId, reason: "Shop suspended" }]);
    expect(await cancelSuspendedSliceAndDispatch(ops, input, idempotencyKey, null)).toEqual(result);
    expect(await obligationsOf(orderId)).toHaveLength(1);
  });

  it("resolveStockHold refuses while any surviving shop is suspended, closed or switched off, whatever state its slice is in", async () => {
    for (const [gone, back, sliceState] of [
      [{ status: "CLOSED" }, { status: "APPROVED" }, "ACCEPTED"],
      [{ isActive: false }, { isActive: true }, "ACCEPTED"],
      [{ status: "SUSPENDED" }, { status: "APPROVED" }, "READY_FOR_PICKUP"],
      [{ isActive: false }, { isActive: true }, "ON_HOLD"],
    ] as const) {
      const { orderId, vendorOrderIds: [a, b], sellerIds: [, sellerB] } = await stockHeldOrder();
      // Shop B's slice survives the hold; in the first three cases it is not one the command would wake.
      await db().vendorOrder.update({ where: { id: b! }, data: { state: sliceState, acceptedAt: sliceState === "ON_HOLD" ? null : now() } });
      await db().seller.update({ where: { id: sellerB! }, data: gone });
      await expectDomainError(resolveHold(orderId, [a!]), "ACTION_NOT_ALLOWED");
      expect(await orderOf(orderId)).toMatchObject({ state: "ON_HOLD", holdReason: "STOCK_UNAVAILABLE" });
      expect((await sliceOf(a!)).state).toBe("ON_HOLD");
      expect((await sliceOf(b!)).state).toBe(sliceState);
      expect(await obligationsOf(orderId)).toHaveLength(0);

      // Positive control: with the shop trading again the same command resolves the hold.
      await db().seller.update({ where: { id: sellerB! }, data: back });
      expect(await resolveHold(orderId, [a!])).toMatchObject({ state: "PAID", allocated: true, orderCancelled: false });
      expect((await sliceOf(a!)).state).toBe("CANCELLED_BEFORE_PICKUP");
    }
  });

  it("ids that are not UUIDs are NOT_FOUND for the shopper's answer and for the suspended-slice cancel, and change nothing", async () => {
    const { orderId, vendorOrderIds: [a], sellerIds: [sellerA] } = await twoShops({ allocations: "COMMITTED" });
    await db().seller.update({ where: { id: sellerA! }, data: { status: "SUSPENDED" } });
    const guest = await guestOf(orderId);
    const version = (await orderOf(orderId)).version;
    const recordsBefore = await db().idempotencyRecord.count();
    for (const bad of ["not-a-uuid", "", "42", `${orderId}0`, "' OR 1=1 --"]) {
      await expectDomainError(respondToShopperChoice(guest, { orderId: bad, expectedVersion: version, choice: "DELIVER_REMAINING" }, key(), null), "NOT_FOUND");
      await expectDomainError(respondToShopperChoice(ops, { orderId: bad, expectedVersion: version, choice: "CANCEL_REST", reason: "The customer answered" }, key(), null), "NOT_FOUND");
      await expectDomainError(cancelSuspendedSliceAndDispatch(ops, { orderId: bad, vendorOrderId: a!, expectedVersion: version, reason: "Shop suspended" }, key(), null), "NOT_FOUND");
      await expectDomainError(cancelSuspendedSliceAndDispatch(ops, { orderId, vendorOrderId: bad, expectedVersion: version, reason: "Shop suspended" }, key(), null), "NOT_FOUND");
    }
    expect(await db().idempotencyRecord.count()).toBe(recordsBefore);
    expect(await orderOf(orderId)).toMatchObject({ version, state: "PAID" });
    expect((await sliceOf(a!)).state).toBe("PAID_PENDING_ACCEPT");
    // A real id still works.
    expect(await cancelSuspendedSliceAndDispatch(ops, { orderId, vendorOrderId: a!, expectedVersion: version, reason: "Shop suspended" }, key(), null)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
  });
});

// ---- final fix wave: who may cancel and who may answer -------------------------------------------

describe("a shop cancelling its own slice must be in good standing (cancelVendorOrder)", () => {
  const ACCESS_PAUSED = "Your access to this shop is paused.";

  async function shopBOrder() {
    setNow(kigali("tue", "10:00"));
    const seeded = await twoShops({ allocations: "COMMITTED" });
    await planStops(seeded.orderId);
    const [, sliceB] = seeded.vendorOrderIds as [string, string];
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    return { ...seeded, sliceB, sellerA, sellerB, vendor: await vendorOf(sellerB) };
  }
  const cancelAs = async (who: Parameters<typeof cancelVendorOrder>[0], orderId: string, vendorOrderId: string, idempotencyKey = key()) =>
    cancelVendorOrder(who, { orderId, vendorOrderId, expectedVersion: (await orderOf(orderId)).version, reason: "Out of stock" }, idempotencyKey, null);

  it("refuses a suspended, paused or switched-off shop and a member who was deactivated, is in a two-step reset or signed in on old credentials", async () => {
    const { orderId, sliceB, sellerA, sellerB, vendor } = await shopBOrder();
    const before = await everythingOf(orderId);
    const seller = (data: Record<string, unknown>) => db().seller.update({ where: { id: sellerB }, data });
    const member = (data: Record<string, unknown>) => db().sellerMembership.update({ where: { id: vendor.membershipId }, data });
    const cases: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["suspended shop", () => seller({ status: "SUSPENDED" }), () => seller({ status: "APPROVED" })],
      ["paused shop", () => seller({ isPaused: true }), () => seller({ isPaused: false })],
      ["switched-off shop", () => seller({ isActive: false }), () => seller({ isActive: true })],
      ["two-step reset", () => member({ mfaState: "RECOVERY_PENDING" }), () => member({ mfaState: vendor.mfaState })],
      ["deactivated member", () => member({ isActive: false }), () => member({ isActive: true })],
      ["credentials replaced", () => member({ credentialEpoch: vendor.credentialEpoch + 1 }), () => member({ credentialEpoch: vendor.credentialEpoch })],
    ];
    for (const [name, apply, undo] of cases) {
      await apply();
      const error = await expectDomainError(cancelAs(vendor, orderId, sliceB), "FORBIDDEN");
      expect((error as Error).message, name).toBe(ACCESS_PAUSED);
      // The legacy audit actor of the same member is held to the same standing (all but the credential check).
      if (name !== "credentials replaced") await expectDomainError(cancelAs({ type: "VENDOR", id: vendor.membershipId }, orderId, sliceB), "FORBIDDEN");
      await undo();
      expect(await everythingOf(orderId), name).toEqual(before);
    }
    // A session of another account is not this member.
    await expectDomainError(cancelAs({ ...vendor, authUserId: randomUUID() }, orderId, sliceB), "FORBIDDEN");
    // Another shop's member may not cancel this shop's slice.
    await expectDomainError(cancelAs(await vendorOf(sellerA), orderId, sliceB), "FORBIDDEN");
    expect(await everythingOf(orderId)).toEqual(before);

    // In good standing again, the same member cancels.
    expect(await cancelAs(vendor, orderId, sliceB)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", obligationRwf: 7_500 });
    expect(await audits(sliceB, "VENDOR_ORDER_CANCELLED")).toMatchObject([{ actorType: "VENDOR", actorId: vendor.membershipId }]);
  });

  it("locks the shop's seller row last, after stock, the receipt and the refund case (DR-011)", async () => {
    const { orderId, sliceB, vendor } = await shopBOrder();
    const queries = await sqlOf(() => cancelAs(vendor, orderId, sliceB));
    const order = firstIndex(queries, /FROM commerce\.orders WHERE[\s\S]*FOR UPDATE/);
    const lots = firstIndex(queries, /FROM commerce\.inventory_lots WHERE[\s\S]*FOR UPDATE/);
    const receipt = firstIndex(queries, /FROM commerce\.payment_receipts WHERE[\s\S]*FOR UPDATE/);
    const refundCase = firstIndex(queries, /FROM commerce\.refund_cases WHERE[\s\S]*FOR UPDATE/);
    const sellers = firstIndex(queries, /FROM commerce\.sellers WHERE[\s\S]*FOR UPDATE/);
    for (const index of [order, lots, receipt, refundCase, sellers]) expect(index).toBeGreaterThanOrEqual(0);
    expect(order).toBeLessThan(lots);
    expect(lots).toBeLessThan(receipt);
    expect(receipt).toBeLessThan(refundCase);
    expect(refundCase).toBeLessThan(sellers);
    // No lock is taken after the seller's.
    expect(queries.slice(sellers + 1).filter((q) => /FOR (NO KEY )?UPDATE/.test(q))).toEqual([]);
  });

  it("a suspension that commits while the cancel waits for the seller lock refuses it, and the whole cancel is rolled back", async () => {
    const { orderId, sliceB, sellerB, vendor } = await shopBOrder();
    const before = await everythingOf(orderId);
    // The blocker holds only the seller: the cancel passes its first checks, moves the stock and
    // records the refund, then queues at the seller lock.
    const error = await raceBehind(
      (tx) => lockSellers(tx, [sellerB]),
      (tx) => tx.seller.update({ where: { id: sellerB }, data: { status: "SUSPENDED", isPaused: true } }),
      () => cancelAs(vendor, orderId, sliceB),
    );
    expect(error).toMatchObject({ code: "FORBIDDEN", message: ACCESS_PAUSED });
    expect((await sliceOf(sliceB)).state).toBe("PAID_PENDING_ACCEPT");
    expect(await everythingOf(orderId)).toEqual(before);
    // Staff can still cancel the suspended shop's slice.
    expect(await cancelSlice(orderId, sliceB)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
  });

  it("a member's access revoked while the cancel waits refuses it too: a two-step reset, a deactivation", async () => {
    for (const revoke of [
      { mfaState: "RECOVERY_PENDING" as const, credentialEpoch: { increment: 1 } },
      { isActive: false },
    ]) {
      const { orderId, sliceB, sellerB, vendor } = await shopBOrder();
      const before = await everythingOf(orderId);
      const error = await raceBehind(
        (tx) => lockSellers(tx, [sellerB]),
        (tx) => tx.sellerMembership.update({ where: { id: vendor.membershipId }, data: revoke }),
        () => cancelAs(vendor, orderId, sliceB),
      );
      expect(error).toMatchObject({ code: "FORBIDDEN", message: ACCESS_PAUSED });
      expect(await everythingOf(orderId)).toEqual(before);
    }
  });

  it("a suspension that commits while the cancel waits for the order is refused before anything is changed", async () => {
    const { orderId, sliceB, sellerB, vendor } = await shopBOrder();
    const before = await everythingOf(orderId);
    const error = await raceBehind(
      async (tx) => {
        await lockOrderAggregate(tx, orderId);
        await lockSellers(tx, [sellerB]);
      },
      (tx) => tx.seller.update({ where: { id: sellerB }, data: { status: "SUSPENDED" } }),
      () => cancelAs(vendor, orderId, sliceB),
    );
    expect(error).toMatchObject({ code: "FORBIDDEN" });
    expect(await everythingOf(orderId)).toEqual(before);
  });
});

describe("who may answer the shopper's choice (RF-22)", () => {
  async function openChoice() {
    setNow(kigali("tue", "10:00"));
    const seeded = await twoShops({ allocations: "COMMITTED" });
    await planStops(seeded.orderId);
    await cancelSlice(seeded.orderId, seeded.vendorOrderIds[1]!);
    expect((await orderOf(seeded.orderId)).shopperChoiceState).toBe("PENDING");
    return seeded;
  }
  /** A private tracking link exchanged in a browser that has no guest session: an order session only. */
  async function linkViewer(orderId: string): Promise<OrderViewer> {
    const { token } = await transaction((tx) => issuePrivateLink(tx, orderId, { reason: "Support reissue" }));
    const exchanged = await exchangePrivateLink(token, { guestSession: null, orderSessionTokens: [], customer: null });
    if (exchanged.kind !== "OK" || !exchanged.session) throw new Error("the link was not exchanged");
    return { guestSession: null, orderSessionTokens: [exchanged.session.token], customer: null };
  }

  it("a guest session cut off by a support reissue cannot answer; the new private-link session can", async () => {
    const { orderId } = await openChoice();
    const guest = await guestOf(orderId);
    const oldLink = await linkViewer(orderId);
    // Support reissues the link: the browser that placed the order and every earlier link session lose access.
    await transaction((tx) => revokeOrderAccess(tx, orderId));
    const before = await everythingOf(orderId);
    await expectDomainError(respond(guest, orderId, "CANCEL_REST"), "NOT_FOUND");
    await expectDomainError(respond(oldLink, orderId, "CANCEL_REST"), "NOT_FOUND");
    await expectDomainError(respond({ guestSession: null, orderSessionTokens: ["guessed-token-value-guessed-token-value-guessed"], customer: null }, orderId, "CANCEL_REST"), "NOT_FOUND");
    await expectDomainError(respond({ guestSession: null, orderSessionTokens: [], customer: null }, orderId, "CANCEL_REST"), "NOT_FOUND");
    expect(await everythingOf(orderId)).toEqual(before);

    // The session from the reissued link answers, with no guest session at all.
    const viewer = await linkViewer(orderId);
    const idempotencyKey = key();
    const input = { orderId, expectedVersion: (await orderOf(orderId)).version, choice: "DELIVER_REMAINING" as const };
    const answered = await respondToShopperChoice(viewer, input, idempotencyKey, null);
    expect(answered).toMatchObject({ shopperChoiceState: "DELIVER_REMAINING", orderCancelled: false, cancelled: [] });
    expect(await orderOf(orderId)).toMatchObject({ shopperChoiceState: "DELIVER_REMAINING" });
    // The audit names a customer and no session: a link session's token is never written down.
    expect(await audits(orderId, "ORDER_SHOPPER_CHOICE_RESPONDED")).toMatchObject([{ actorType: "CUSTOMER", actorId: null }]);
    expect(await respondToShopperChoice(viewer, input, idempotencyKey, null)).toEqual(answered);
    // The original guest is still cut off, also from replaying nothing of its own.
    await expectDomainError(respond(guest, orderId, "DELIVER_REMAINING"), "NOT_FOUND");
    // A second reissue cuts this session off too: even its own replay is refused.
    await transaction((tx) => revokeOrderAccess(tx, orderId));
    await expectDomainError(respondToShopperChoice(viewer, input, idempotencyKey, null), "NOT_FOUND");
  });

  it("a link session of one order cannot answer for another order", async () => {
    const mine = await openChoice();
    const other = await openChoice();
    const viewer = await linkViewer(mine.orderId);
    await expectDomainError(respond(viewer, other.orderId, "CANCEL_REST"), "NOT_FOUND");
    expect((await orderOf(other.orderId)).shopperChoiceState).toBe("PENDING");
    expect(await respond(viewer, mine.orderId, "CANCEL_REST")).toMatchObject({ orderCancelled: true });
  });

  it("a reissue that commits while the answer waits for the order refuses the answer", async () => {
    const { orderId } = await openChoice();
    const guest = await guestOf(orderId);
    const idempotencyRecords = await db().idempotencyRecord.count();
    const error = await raceBehind(
      (tx) => lockOrderAggregate(tx, orderId),
      (tx) => revokeOrderAccess(tx, orderId),
      () => respond(guest, orderId, "CANCEL_REST"),
    );
    expect(error).toMatchObject({ code: "NOT_FOUND" });
    expect(await orderOf(orderId)).toMatchObject({ state: "PAID", shopperChoiceState: "PENDING" });
    expect((await orderOf(orderId)).guestAccessRevokedAt).not.toBeNull();
    expect(await db().idempotencyRecord.count()).toBe(idempotencyRecords);
    expect(await audits(orderId, "ORDER_SHOPPER_CHOICE_RESPONDED")).toHaveLength(0);
  });
});

describe("final fix wave: smaller rules", () => {
  it("cancelSuspendedSliceAndDispatch refuses a reason that carries a phone or account number: the shop can read it", async () => {
    const { orderId, vendorOrderIds: [a], sellerIds: [sellerA] } = await twoShops({ allocations: "COMMITTED" });
    await planStops(orderId);
    await db().seller.update({ where: { id: sellerA! }, data: { status: "SUSPENDED" } });
    await db().vendorOrder.update({ where: { id: a! }, data: { state: "ON_HOLD" } });
    const before = await everythingOf(orderId);
    const run = async (reason: string) =>
      cancelSuspendedSliceAndDispatch(ops, { orderId, vendorOrderId: a!, expectedVersion: (await orderOf(orderId)).version, reason }, key(), null);
    for (const reason of ["Owner unreachable on 0788 123 457", "Refund to account 4002 1178 9901 instead", "Customer +250788555111 asked"]) {
      await expectDomainError(run(reason), "VALIDATION_ERROR");
    }
    expect(await everythingOf(orderId)).toEqual(before);
    expect(await run("Shop suspended on 22 December")).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
    expect((await sliceOf(a!)).cancellationReason).toBe("Shop suspended on 22 December");
  });

  it("EDIT_RECIPIENT cannot clear the e-mail address while a marketplace shop's slice is live (DR-175)", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await twoShops({ allocations: "COMMITTED" });
    const recipient = { name: "Synthetic Recipient", phone: "+250788555111", landmark: "Blue gate", instructions: "" };
    const edit = (email: string) => command(orderId, { action: "EDIT_RECIPIENT", reason: "Recipient asked", ...recipient, email });
    const error = await expectDomainError(edit(""), "VALIDATION_ERROR");
    expect(error).toMatchObject({ fieldErrors: [{ field: "recipient.email" }] });
    expect((await orderOf(orderId)).recipientEmail).toBe("buyer@example.com");
    // Another address is fine.
    await edit("other@example.com");
    expect((await orderOf(orderId)).recipientEmail).toBe("other@example.com");
    // One shop's slice cancelled: the other still needs the address.
    await cancelSlice(orderId, a!);
    await expectDomainError(edit(""), "VALIDATION_ERROR");
    expect((await sliceOf(b!)).state).toBe("PAID_PENDING_ACCEPT");
  });

  it("OVERRIDE_DELIVERY_FEE keeps the multi-origin fee parts in step when the checkout has no current quote", async () => {
    const { orderId } = await twoShops({ state: "AWAITING_PAYMENT" });
    const seeded = await orderOf(orderId);
    await db().order.update({ where: { id: orderId }, data: { primaryDeliveryRwf: 2_000n, extraStopDeliveryRwf: 1_000n, extraStopRateRwfSnapshot: 1_000n } });
    await db().checkout.update({ where: { id: seeded.checkoutId }, data: { currentQuoteId: null } });
    await applyOrderCommand(
      await staffIdentity("ADMIN"),
      orderId,
      { action: "OVERRIDE_DELIVERY_FEE", expectedVersion: (await orderOf(orderId)).version, reason: "Agreed by phone", deliveryRwf: 3_500 },
      key(),
      null,
    );
    expect(await orderOf(orderId)).toMatchObject({
      deliveryRwf: 3_500n, effectiveDeliveryRwf: 3_500n, primaryDeliveryRwf: 3_500n, extraStopDeliveryRwf: 0n, extraStopRateRwfSnapshot: 0n,
      isDeliveryOverridden: true, totalRwf: seeded.productsRwf + 3_500n,
    });
  });
});

// ---- earnings and returns ----------------------------------------------------------------------

describe("cancelling a split order (DR-185)", () => {
  const NO_RIDER = { state: "UNASSIGNED", riderReference: null };
  const NO_CODE = { state: "CANCELLED", pickupCodeHash: null, pickupCodeEncrypted: null };

  it("the last shop's cancel takes the rider off the second trip too, and no pickup code is left", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await splitOrder();
    expect((await stopOf(b!)).pickupCodeHash).not.toBeNull();

    // Shop A (4,000 of 10,000) is a small cancel: no choice opens and shop B's trip keeps its rider.
    expect(await cancelSlice(orderId, a!)).toMatchObject({ orderCancelled: false, needsShopperChoice: false });
    expect(await tripOf(orderId, 2)).toMatchObject({ state: "ASSIGNED", riderReference: "RIDER-2" });

    // Shop B is the last one: its stop is closed before the order is cancelled, and the trip it rode still loses its rider.
    expect(await cancelSlice(orderId, b!)).toMatchObject({ orderCancelled: true });
    expect((await orderOf(orderId)).state).toBe("CANCELLED");
    expect(await tripOf(orderId, 1)).toMatchObject(NO_RIDER);
    expect(await tripOf(orderId, 2)).toMatchObject(NO_RIDER);
    expect(await db().fulfillmentStop.findMany({ where: { orderId } })).toMatchObject([NO_CODE, NO_CODE]);
  });

  it("staff cancel the order while the choice is open: both trips lose their riders, the codes go and the choice is closed", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await splitOrder();
    // Shop B (6,000 of 10,000) opens the choice; its stop on the second trip is closed with it.
    expect(await cancelSlice(orderId, b!)).toMatchObject({ orderCancelled: false, needsShopperChoice: true });
    expect(await orderOf(orderId)).toMatchObject({ shopperChoiceState: "PENDING", shopperChoiceDeadlineAt: kigali("tue", "16:30") });
    expect(await tripOf(orderId, 2)).toMatchObject({ state: "ASSIGNED", riderReference: "RIDER-2" });
    expect((await stopOf(a!)).pickupCodeHash).not.toBeNull();

    await command(orderId, { action: "CANCEL", reason: "The customer called" });
    expect(await orderOf(orderId)).toMatchObject({ state: "CANCELLED", shopperChoiceState: null, shopperChoiceDeadlineAt: null });
    expect(await tripOf(orderId, 1)).toMatchObject(NO_RIDER);
    expect(await tripOf(orderId, 2)).toMatchObject(NO_RIDER);
    expect(await stopOf(a!)).toMatchObject(NO_CODE);
    expect(await db().fulfillmentStop.count({ where: { orderId, OR: [{ state: { not: "CANCELLED" } }, { pickupCodeHash: { not: null } }, { pickupCodeEncrypted: { not: null } }] } })).toBe(0);
  });

  it("a trip that never had a pickup stop is left as it is", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await twoShops({ allocations: "COMMITTED" });
    await planStops(orderId);
    const spare = await db().fulfillment.create({ data: { orderId, sequence: 2, state: "ASSIGNED", riderReference: "RIDER-9" } });
    await cancelSlice(orderId, a!);
    await cancelSlice(orderId, b!);
    expect((await orderOf(orderId)).state).toBe("CANCELLED");
    expect(await tripOf(orderId, 1)).toMatchObject(NO_RIDER);
    expect(await db().fulfillment.findUniqueOrThrow({ where: { id: spare.id } })).toMatchObject({ state: "ASSIGNED", riderReference: "RIDER-9" });
  });
});

describe("earnings skipped at delivery", () => {
  it("marks the slice and raises the Ops alert, once", async () => {
    const seeded = await twoShops({ state: "DISPATCHED" });
    const [skipped, earned] = seeded.vendorOrderIds as [string, string];
    await db().vendorOrder.update({ where: { id: skipped }, data: { state: "ACCEPTED" } });
    expect((await opsSummary()).alerts).not.toContain("VENDOR_EARNINGS_SKIPPED");

    await command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: now().toISOString(), confirmationReference: "Signed" });
    const marked = (await sliceOf(skipped)).earningsSkippedAt;
    expect(marked).not.toBeNull();
    expect((await sliceOf(earned)).earningsSkippedAt).toBeNull();
    expect(await audits(skipped, "VENDOR_ORDER_EARNING_SKIPPED")).toHaveLength(1);
    const summary = await opsSummary();
    expect(summary.vendorEarningsSkipped).toBe(1);
    expect(summary.alerts).toContain("VENDOR_EARNINGS_SKIPPED");
  });
});

describe("return delivery refund across shops (DR-185)", () => {
  const faulty = (orderId: string, lines: { orderLineId: string; quantity: number }[]): AcceptReturnInput =>
    ({ orderId, lines, reason: "FAULTY", sealed: false, disposition: "RETURN_TO_SELLER", collectionFeeRwf: 0, note: "Pump broken on arrival" });
  const deliveryCharges = () => db().vendorLedgerEntry.findMany({ where: { type: "RETURN_DELIVERY_REFUND" }, orderBy: { createdAt: "asc" } });

  async function delivered(sellers: Parameters<typeof seedThirdPartyOrder>[0]["sellers"]) {
    const seeded = await seedThirdPartyOrder({ sellers, state: "DELIVERED", paid: true });
    const lines = await db().orderLine.findMany({ where: { orderId: seeded.orderId }, include: { variant: { include: { product: true } } } });
    return { ...seeded, lineOf: (index: number) => lines.find((l) => l.variant.product.sellerId === seeded.sellerIds[index])!.id };
  }

  it("a faulty item from one shop charges the delivery refund to that shop only, and only once per order", async () => {
    const { orderId, vendorOrderIds: [a, b], sellerIds: [sellerA, sellerB], lineOf } = await delivered([
      { subtotalRwf: 12_000n, lines: [{ quantity: 2, unitPriceRwf: 6_000n }] },
      { subtotalRwf: 2_000n, lines: [{ quantity: 1, unitPriceRwf: 2_000n }] },
    ]);
    const first = await acceptReturn(ops, faulty(orderId, [{ orderLineId: lineOf(0), quantity: 1 }]), key(), null);
    expect(first).toMatchObject({ deliveryRefundRwf: 2_000, refundRwf: 8_000 });
    expect(await deliveryCharges()).toMatchObject([{ sellerId: sellerA, vendorOrderId: a, amountRwf: -2_000n }]);
    expect(await db().vendorLedgerEntry.count({ where: { sellerId: sellerB!, type: { not: "EARNING" } } })).toBe(0);

    // Shop B's own faulty item later: the delivery fee was already refunded, so B pays none of it.
    const second = await acceptReturn(ops, faulty(orderId, [{ orderLineId: lineOf(1), quantity: 1 }]), key(), null);
    expect(second).toMatchObject({ deliveryRefundRwf: 0, refundRwf: 2_000 });
    expect(await deliveryCharges()).toHaveLength(1);
    expect(await db().vendorLedgerEntry.findMany({ where: { vendorOrderId: b!, type: { not: "EARNING" } } })).toMatchObject([{ type: "RETURN_CLAWBACK" }]);
  });

  it("a split order whose first trip ended up empty can still have a return: the window starts when the later trip was delivered", async () => {
    const { orderId, vendorOrderIds: [a, b], sellerIds: [, sellerB], secondTripId } = await splitOrder();
    // Shop A, the only shop on the first trip, is cancelled: that trip now carries nothing and never leaves.
    await cancelSlice(orderId, a!);
    await pickupOverride(orderId, b!);
    await command(orderId, { action: "HAND_OVER", reason: "Collected", riderReference: "RIDER-2", occurredAt: now().toISOString(), fulfillmentId: secondTripId });
    await command(orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: now().toISOString(), confirmationReference: "Signed", fulfillmentId: secondTripId });
    expect((await orderOf(orderId)).state).toBe("DELIVERED");
    expect(await tripOf(orderId, 1)).toMatchObject({ deliveredAt: null, deliveredConfirmedAt: null });
    const confirmedAt = (await tripOf(orderId, 2)).deliveredConfirmedAt!;

    // The staff dialog and the command agree on the window.
    expect(await getOrderReturns(ops, orderId)).toMatchObject({ deliveredConfirmedAt: confirmedAt.toISOString(), withinWindow: true, canRecord: true });
    const line = await db().orderLine.findFirstOrThrow({ where: { orderId, variant: { product: { sellerId: sellerB! } } } });
    const view = await acceptReturn(ops, faulty(orderId, [{ orderLineId: line.id, quantity: 1 }]), key(), null);
    expect(view.id).not.toBeNull();
    expect(view).toMatchObject({ netRwf: 6_000, outsideWindowReason: null });
    expect(await db().returnRecord.count({ where: { orderId } })).toBe(1);

    // The window is counted from that delivery: just past 7 days it is closed for Operations.
    setNow(new Date(confirmedAt.getTime() + 168 * 3_600_000 + MINUTE));
    expect(await getOrderReturns(ops, orderId)).toMatchObject({ withinWindow: false, canRecord: false });
  });

  it("a split order with one trip still out has no return window yet", async () => {
    const { orderId, vendorOrderIds: [a, b], secondTripId } = await splitOrder();
    await pickupOverride(orderId, a!);
    await pickupOverride(orderId, b!);
    await command(orderId, { action: "HAND_OVER", reason: "Collected", riderReference: "RIDER-2", occurredAt: now().toISOString(), fulfillmentId: secondTripId });
    await command(orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: now().toISOString(), confirmationReference: "Signed", fulfillmentId: secondTripId });
    // The second trip is delivered, the first has not left: the order is not delivered, so nothing can be returned.
    expect((await orderOf(orderId)).state).toBe("DISPATCHED");
    expect(await getOrderReturns(ops, orderId)).toMatchObject({ deliveredConfirmedAt: null, canRecord: false });
  });

  it("splits by largest remainder across the shops in the return, never touching a shop outside it", async () => {
    const one = { subtotalRwf: 1_000n, lines: [{ quantity: 1, unitPriceRwf: 1_000n }] };
    const { orderId, vendorOrderIds, lineOf } = await delivered([one, one, one, one]);
    const inReturn = [0, 1, 2].map((index) => ({ orderLineId: lineOf(index), quantity: 1 }));
    const view = await acceptReturn(ops, faulty(orderId, inReturn), key(), null);
    expect(view).toMatchObject({ deliveryRefundRwf: 2_000, refundRwf: 5_000 });
    const charges = await deliveryCharges();
    // Compared as numbers: the default sort would order the amounts as text.
    expect(charges.map((c) => Number(c.amountRwf)).sort((a, b) => a - b)).toEqual([-667, -667, -666]);
    expect(charges.reduce((sum, c) => sum + c.amountRwf, 0n)).toBe(-2_000n);
    expect(new Set(charges.map((c) => c.vendorOrderId))).toEqual(new Set(vendorOrderIds.slice(0, 3)));
    expect(await db().vendorLedgerEntry.count({ where: { vendorOrderId: vendorOrderIds[3]!, type: { not: "EARNING" } } })).toBe(0);
  });
});
