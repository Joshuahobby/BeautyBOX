import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { HOURS_PRESETS } from "@/lib/weekly-hours";
import { getCartView } from "@/modules/cart/cart";
import { applyOrderCommand } from "@/modules/fulfillment/commands";
import { createOrReuseCheckout, updateCheckout } from "@/modules/checkout/checkout";
import { requestQuote } from "@/modules/delivery/quote";
import type { ClaimedJob } from "@/modules/jobs/outbox";
import { vendorOrderSlaKey } from "@/modules/orders/sla";
import { cancelSuspendedSliceAndDispatch, resolveStockHold } from "@/modules/orders/slice-commands";
import { ORDER_CANCELLED_REASON, VENDOR_ORDER_ENDED_WITH_ORDER } from "@/modules/orders/vendor-orders";
import {
  SHOP_STOPPED_REASON, VENDOR_ORDER_HELD_ENDED_WITH_ORDER, VENDOR_ORDER_HELD_SHOP_STOPPED, handleShopStoppedCancel, shopStoppedCancelKey,
} from "@/modules/orders/stopped-shops";
import { applyVerifiedFailure, applyVerifiedSuccess, releaseReservationStillUnresolved } from "@/modules/payments/outcomes";
import type { GuestSession } from "@/modules/session/guest-session";
import { now } from "@/modules/shared/clock";
import { lockSellers, lockSellersShared } from "@/modules/shared/locks";
import { closeShopByStaff } from "@/modules/staff/close-shop";
import { readCloseFacts } from "@/modules/vendors/close-shop";
import { applyVendorDecision } from "@/modules/staff/vendors";
import { requireEligibleVendorContext, type VendorContext } from "@/modules/vendors/identity";
import { setVendorShopState } from "@/modules/vendors/shop-status";
import { db, transaction, type Tx } from "@/server/db";
import {
  DEST_5KM, PHONES, addToCart, advanceSeconds, drainJobs, expectDomainError, key, newCustomer, ownerQuery, pay, resetDatabase,
  seedShop, settleAndDrain, type Shop,
} from "./harness";
import { approvedVendor, staffIdentity, vendorStockProduct } from "./vendor-helpers";

// DR-219: a payment and a shop that stops taking orders (closed, suspended, paused, switched off).
// - When the payment starts, each shop of the bag is held as it is and read again under a shared seller
//   lock: a shop that stopped a moment ago refuses the payment before any money is asked for.
// - When the payment is confirmed, a shop that stopped in between does not get its slice: it is put on
//   hold and cancelled at once by a job, so its stock goes back and its refund is owed.
// Synthetic data only, the fake routing and payment providers, and the real PostgreSQL test database.

let shop: Shop;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
});

type Point = { lat: number; lng: number };
const NEAR_BEAUTYBOX: Point = { lat: -1.945, lng: 30.065 };

async function openMarketplace() {
  await ownerQuery(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'Test settings', 'marketplace_enabled', true))).*
       FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
  );
}

/** A pilot shop shoppers can see, open every day 08:00 to 20:00, with one product (RWF 1,000) in stock. */
async function pilotShop() {
  const vendor = await approvedVendor();
  await db().seller.update({ where: { id: vendor.sellerId }, data: { visibleToShoppers: true } });
  await db().dispatchLocation.update({ where: { id: vendor.locationId }, data: { ...NEAR_BEAUTYBOX, hours: HOURS_PRESETS.EVERY_DAY.hours as object } });
  const product = await vendorStockProduct(vendor, 5);
  return { ...vendor, ...product };
}

/** Moves the test clock forward to the next time it is 10:00 in Kigali, when every test shop is open. */
function midMorning() {
  const current = now();
  const target = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate(), 8, 0, 0, 0));
  if (target <= current) target.setUTCDate(target.getUTCDate() + 1);
  advanceSeconds(Math.ceil((target.getTime() - current.getTime()) / 1000));
}

async function bag(items: { variantId: string; quantity?: number }[]) {
  const session = await newCustomer();
  for (const item of items) await addToCart(session, item.variantId, item.quantity ?? 1);
  return session;
}

/** The checkout up to a delivery quote. */
async function ready(session: GuestSession) {
  const cart = await getCartView(session);
  let checkout = await createOrReuseCheckout(session, { cartId: cart.id, expectedCartVersion: cart.version }, key());
  checkout = await updateCheckout(
    session,
    checkout.id,
    {
      expectedRevision: checkout.revision,
      recipient: { name: "Test Recipient", phone: "+250788555111", email: "buyer@example.com", landmark: "Blue gate" },
      destination: DEST_5KM,
      destinationConfirmed: "CUSTOMER_CONFIRMED",
    },
    key(),
  );
  const quote = await requestQuote(session, checkout.id, { expectedRevision: checkout.revision }, key());
  return { checkout, quote, total: cart.subtotalRwf + quote.amountRwf };
}

const verified = (amountRwf: number) => ({
  amountRwf, currency: "RWF", providerTransactionId: `synthetic-${randomUUID()}`, providerStatus: "COMPLETED", evidenceRef: "synthetic",
});

const orderOf = (attemptId: string) =>
  db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId }, include: { order: true } }).then((attempt) => attempt.order);
const slicesOf = (orderId: string) => db().vendorOrder.findMany({ where: { orderId }, orderBy: { sliceIndex: "asc" } });
const sliceOf = async (orderId: string, sellerId: string) => (await slicesOf(orderId)).find((slice) => slice.sellerId === sellerId)!;
const sellerOf = (sellerId: string) => db().seller.findUniqueOrThrow({ where: { id: sellerId } });
const jobOf = (uniqueIntentKey: string) => db().outboxJob.findUnique({ where: { uniqueIntentKey } });
const lotsOf = async (variantId: string) =>
  (await db().inventoryLot.findMany({ where: { variantId } })).map((lot) => [lot.reservedQty, lot.committedQty]);
const shopperMessages = async (orderId: string) => (await db().notification.findMany({ where: { orderId } })).map((n) => n.event).sort();

const contextOf = async (sellerId: string): Promise<VendorContext> => {
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
  return requireEligibleVendorContext({ cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": `${member.authUserId}:aal2` }) });
};

// ---- how a shop stops, with the real commands ------------------------------------------------------

const suspend = async (sellerId: string) =>
  applyVendorDecision(await staffIdentity("ADMIN"), sellerId, { expectedVersion: (await sellerOf(sellerId)).version, decision: "SUSPEND", reason: "Counterfeit complaint." }, key(), null);
const pauseByOwner = async (sellerId: string) =>
  setVendorShopState(await contextOf(sellerId), { state: "PAUSED", expectedVersion: (await sellerOf(sellerId)).version }, key(), null);
const closeByStaff = async (sellerId: string) =>
  closeShopByStaff(
    await staffIdentity("ADMIN"), sellerId,
    { expectedVersion: (await sellerOf(sellerId)).version, basis: "PRODUCT_NOT_ALLOWED", reason: "The shop sold a product the agreement does not allow.", confirm: "CLOSE" },
    key(), null,
  );

/** What each way of stopping writes to the seller row, for the tests that write it under a lock they hold. */
const STOPPED = {
  closed: { status: "CLOSED" },
  suspended: { status: "SUSPENDED", isPaused: true, ownerPausedAt: null },
  "paused by its owner": { isPaused: true, ownerPausedAt: new Date("2026-12-30T08:00:00Z") },
  "paused by BeautyBOX": { isPaused: true, ownerPausedAt: null },
  "switched off": { isActive: false },
} as const;
type Stop = keyof typeof STOPPED;
const STOPS = Object.keys(STOPPED) as Stop[];

// ---- races ------------------------------------------------------------------------------------------

/** Resolves once some session is waiting for a row lock: the command under test, queued behind a blocker. */
async function someoneWaitsForALock() {
  for (let i = 0; i < 160; i++) {
    const [row] = await db().$queryRaw<{ waiting: bigint }[]>`
      SELECT count(*) AS waiting FROM pg_stat_activity
       WHERE wait_event_type = 'Lock' AND datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()`;
    if (row && row.waiting > 0n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("no session started waiting for a lock");
}

/**
 * Runs `attempt` while another transaction holds the rows `lock` takes, lets that transaction make
 * `change` and commit only once the attempt is queued behind it, and returns what the attempt ended
 * with: its result, or the error it threw.
 */
async function raceBehind<T>(lock: (tx: Tx) => Promise<unknown>, change: (tx: Tx) => Promise<unknown>, attempt: () => Promise<T>) {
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
  const outcome = attempt().then((value) => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
  try {
    await someoneWaitsForALock();
  } finally {
    release();
    await blocker;
  }
  return outcome;
}

/** BeautyBOX's goods, two of shop A's product and one of shop B's, quoted and ready to pay. */
async function mixedBag() {
  await openMarketplace();
  const a = await pilotShop();
  const b = await pilotShop();
  midMorning();
  const session = await bag([{ variantId: shop.cleanser.id }, { variantId: a.variantId, quantity: 2 }, { variantId: b.variantId }]);
  const quoted = await ready(session);
  return { a, b, session, quoted };
}

/** The mixed bag with its payment started and still with the provider. */
async function paymentInFlight() {
  const made = await mixedBag();
  const { attemptId } = await pay(made.session, made.quoted, { phone: PHONES.neverSettles });
  return { ...made, attemptId, order: await orderOf(attemptId) };
}

/** A bag with one shop's goods only, its payment started and still with the provider. */
async function oneShopInFlight() {
  await openMarketplace();
  const a = await pilotShop();
  midMorning();
  const session = await bag([{ variantId: a.variantId, quantity: 2 }]);
  const quoted = await ready(session);
  const { attemptId } = await pay(session, quoted, { phone: PHONES.neverSettles });
  return { a, session, quoted, attemptId, order: await orderOf(attemptId) };
}

const claimed = (sliceId: string): ClaimedJob => ({
  id: randomUUID(), type: "VENDOR_ORDER_SLA_CHECK", entityId: sliceId, payload: {}, attempts: 1, uniqueIntentKey: shopStoppedCancelKey(sliceId), leaseOwner: "test",
});

/** Everything a held slice must not have: an acceptance clock, an SLA check, a "new paid order" notice or a rider stop. */
async function expectNeverOpened(slice: { id: string; sellerId: string }) {
  expect(await db().vendorOrder.findUniqueOrThrow({ where: { id: slice.id } })).toMatchObject({ slaDeadlineAt: null, acceptedAt: null });
  expect(await jobOf(vendorOrderSlaKey(slice.id))).toBeNull();
  expect(await db().vendorNotification.count({ where: { sellerId: slice.sellerId, eventType: "VENDOR_ORDER_PAID" } })).toBe(0);
  expect(await db().fulfillmentStop.count({ where: { vendorOrderId: slice.id } })).toBe(0);
}

describe("when the payment starts", () => {
  it.each(STOPS)("refuses the payment when a shop of the bag is %s in the moment between the basket check and the payment", async (stop) => {
    const { a, session, quoted } = await mixedBag();
    // The shop's row is held as the command that stops the shop holds it. The payment has read the shop as open
    // and now waits; the change commits; the payment reads the shop again and is refused.
    const outcome = await raceBehind(
      (tx) => lockSellers(tx, [a.sellerId]),
      (tx) => tx.seller.update({ where: { id: a.sellerId }, data: STOPPED[stop] }),
      () => pay(session, quoted),
    );
    expect(outcome.error).toMatchObject({ code: "STOCK_CHANGED" });
    // No money is asked for and nothing is kept: no order, attempt, reservation or job.
    expect(await db().order.count()).toBe(0);
    expect(await db().paymentAttempt.count()).toBe(0);
    expect(await db().vendorOrder.count()).toBe(0);
    expect(await db().outboxJob.count({ where: { type: { in: ["PAYMENT_INITIATE", "PAYMENT_CHECK", "RESERVATION_EXPIRY"] } } })).toBe(0);
    expect(await lotsOf(a.variantId)).toEqual([[0, 0]]);
  });

  it("takes the payment when the command that held the shop changes nothing that stops it", async () => {
    const { a, session, quoted } = await mixedBag();
    const outcome = await raceBehind(
      (tx) => lockSellers(tx, [a.sellerId]),
      (tx) => tx.seller.update({ where: { id: a.sellerId }, data: { reviewNote: "Checked again", version: { increment: 1 } } }),
      () => pay(session, quoted),
    );
    expect(outcome.error).toBeNull();
    expect(outcome.value).toMatchObject({ replayed: false });
    expect(await db().paymentAttempt.count({ where: { state: "CREATED" } })).toBe(1);
  });

  it("does not look at a shop that is not in the bag, or at any shop for a bag of BeautyBOX's own goods", async () => {
    await openMarketplace();
    const other = await pilotShop();
    midMorning();
    const session = await bag([{ variantId: shop.cleanser.id }]);
    const quoted = await ready(session);
    await db().seller.update({ where: { id: other.sellerId }, data: STOPPED.closed });
    // Held for update by somebody else the whole time: the payment never waits for it.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    const blocker = transaction(async (tx) => {
      await lockSellers(tx, [other.sellerId]);
      locked();
      await held;
    });
    await hasLock;
    try {
      expect((await pay(session, quoted)).replayed).toBe(false);
    } finally {
      release();
      await blocker;
    }
  });

  it("holds the shop itself, not only through the order's parts: a change written without locking the whole row first is waited for too", async () => {
    // Writing the order's parts already makes a payment wait for a command that locks the shop's whole row,
    // as closing, suspending and pausing do. A plain update of the shop takes a weaker row lock, which that
    // write does not wait for: only the payment's own hold on the shop does.
    const { a, session, quoted } = await mixedBag();
    const outcome = await raceBehind(
      (tx) => tx.seller.update({ where: { id: a.sellerId }, data: { reviewNote: "Looking at this shop" } }),
      (tx) => tx.seller.update({ where: { id: a.sellerId }, data: STOPPED["paused by BeautyBOX"] }),
      () => pay(session, quoted),
    );
    expect(outcome.error).toMatchObject({ code: "STOCK_CHANGED" });
    expect(await db().order.count()).toBe(0);
    expect(await db().paymentAttempt.count()).toBe(0);
    expect(await lotsOf(a.variantId)).toEqual([[0, 0]]);
  });

  it("makes a closing, a suspension and a pause wait for a payment that holds the shop, and each then sees the payment", async () => {
    // The payment's own lock, held by hand: the three commands queue behind it.
    const commands: ((sellerId: string) => Promise<unknown>)[] = [closeByStaff, suspend, pauseByOwner];
    for (const stopShop of commands) {
      const vendor = await approvedVendor();
      const outcome = await raceBehind((tx) => lockSellersShared(tx, [vendor.sellerId]), async () => undefined, () => stopShop(vendor.sellerId));
      expect(outcome.error).toBeNull();
    }
    // And two payments for the same shop do not wait for each other: the lock is shared.
    const vendor = await approvedVendor();
    await transaction(async (first) => {
      await lockSellersShared(first, [vendor.sellerId]);
      await transaction((second) => lockSellersShared(second, [vendor.sellerId]));
    });
  });

  it("refuses to close a shop whose payment has started, and the payment is then confirmed as usual", async () => {
    const { a, attemptId, quoted, order } = await paymentInFlight();
    await expect(closeByStaff(a.sellerId)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect((await sellerOf(a.sellerId)).status).toBe("APPROVED");
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    expect(await sliceOf(order.id, a.sellerId)).toMatchObject({ state: "PAID_PENDING_ACCEPT" });
    expect(await db().auditEvent.count({ where: { action: VENDOR_ORDER_HELD_SHOP_STOPPED } })).toBe(0);
  });
});

describe("when the payment is confirmed", () => {
  it.each(STOPS)("does not pass the order to a shop that was %s while the payment was with the provider: its items are held, then cancelled and owed back", async (stop) => {
    const { a, b, attemptId, quoted, order } = await paymentInFlight();
    await db().seller.update({ where: { id: a.sellerId }, data: STOPPED[stop] });

    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    // The money is in, so the order is paid. Shop A's slice is on hold and was never opened.
    expect(await orderOf(attemptId)).toMatchObject({ state: "PAID", paymentState: "PAID" });
    const sliceA = await sliceOf(order.id, a.sellerId);
    const sliceB = await sliceOf(order.id, b.sellerId);
    expect(sliceA).toMatchObject({ state: "ON_HOLD", cancelledAt: null });
    await expectNeverOpened(sliceA);
    expect(await jobOf(shopStoppedCancelKey(sliceA.id))).toMatchObject({ type: "VENDOR_ORDER_SLA_CHECK", entityId: sliceA.id, state: "READY" });
    const [heldEvent] = await db().auditEvent.findMany({ where: { action: VENDOR_ORDER_HELD_SHOP_STOPPED } });
    expect(heldEvent).toMatchObject({ entityType: "vendor_order", entityId: sliceA.id, actorType: "SYSTEM", reason: SHOP_STOPPED_REASON });
    expect(heldEvent!.afterSummary).toMatchObject({ state: "ON_HOLD", orderId: order.id });
    expect(await db().auditEvent.count({ where: { action: VENDOR_ORDER_HELD_SHOP_STOPPED } })).toBe(1);
    // Shop B takes orders: its slice opens as usual, with its clock, its check, its notice and its pickup.
    expect(sliceB).toMatchObject({ state: "PAID_PENDING_ACCEPT" });
    expect(sliceB.slaDeadlineAt).not.toBeNull();
    expect(await jobOf(vendorOrderSlaKey(sliceB.id))).not.toBeNull();
    expect(await db().vendorNotification.count({ where: { sellerId: b.sellerId, eventType: "VENDOR_ORDER_PAID" } })).toBe(1);
    // Two stops: BeautyBOX's own and shop B's. None at shop A.
    expect(await db().fulfillmentStop.count({ where: { orderId: order.id } })).toBe(2);
    expect(await db().fulfillmentStop.count({ where: { vendorOrderId: sliceB.id, state: "PENDING_PACK" } })).toBe(1);
    // Shop A's two units are committed with the rest until the cancellation frees them.
    expect(await lotsOf(a.variantId)).toEqual([[0, 2]]);
    // The rest of the order is confirmed to the shopper.
    expect(await shopperMessages(order.id)).toEqual(["ORDER_CONFIRMED"]);

    await drainJobs();
    // The job cancelled shop A's items as the system: the stock is back and RWF 2,000 is owed to the shopper.
    expect(await sliceOf(order.id, a.sellerId)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: SHOP_STOPPED_REASON });
    expect(await lotsOf(a.variantId)).toEqual([[0, 0]]);
    expect(await db().refundObligation.findMany({ where: { orderId: order.id } })).toMatchObject([{ source: "PARTIAL_CANCEL", vendorOrderId: sliceA.id, amountRwf: 2_000n }]);
    expect(await db().auditEvent.findMany({ where: { action: "VENDOR_ORDER_CANCELLED", entityId: sliceA.id } })).toMatchObject([{ actorType: "SYSTEM", reason: SHOP_STOPPED_REASON }]);
    expect(await jobOf(shopStoppedCancelKey(sliceA.id))).toMatchObject({ state: "SUCCEEDED" });
    await expectNeverOpened(sliceA);
    // The rest goes on untouched.
    expect(await orderOf(attemptId)).toMatchObject({ state: "PAID", paymentState: "PAID" });
    expect(await sliceOf(order.id, b.sellerId)).toMatchObject({ state: "PAID_PENDING_ACCEPT" });
    expect(await lotsOf(b.variantId)).toEqual([[0, 1]]);
    expect(await db().fulfillmentStop.count({ where: { vendorOrderId: sliceB.id, state: "PENDING_PACK" } })).toBe(1);

    // The job again, and the payment's confirmation again: nothing more happens.
    expect(await handleShopStoppedCancel(claimed(sliceA.id))).toEqual({ kind: "DONE" });
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("DUPLICATE");
    expect(await db().refundObligation.count({ where: { orderId: order.id } })).toBe(1);
    expect(await db().auditEvent.count({ where: { action: VENDOR_ORDER_HELD_SHOP_STOPPED } })).toBe(1);
  });

  it("with the real commands and the provider's own answer: a shop suspended and a shop paused by its owner in flight", async () => {
    const { a, b, session, quoted } = await mixedBag();
    const { attemptId } = await pay(session, quoted, { phone: PHONES.success });
    const order = await orderOf(attemptId);
    await suspend(a.sellerId);
    await pauseByOwner(b.sellerId);
    await drainJobs();
    await settleAndDrain();
    await drainJobs();

    // Both shops stopped before the payment was confirmed: both sets of items are cancelled and owed back,
    // and BeautyBOX's own goods go on.
    const slices = await slicesOf(order.id);
    expect(slices.filter((s) => s.sellerType === "THIRD_PARTY").map((s) => [s.state, s.cancellationReason])).toEqual([
      ["CANCELLED_BEFORE_PICKUP", SHOP_STOPPED_REASON], ["CANCELLED_BEFORE_PICKUP", SHOP_STOPPED_REASON],
    ]);
    expect(slices.find((s) => s.sellerType === "FIRST_PARTY")!.state).toBe("ACCEPTED");
    expect((await orderOf(attemptId)).paymentState).toBe("PAID");
    expect((await db().refundObligation.findMany({ where: { orderId: order.id }, orderBy: { amountRwf: "asc" } })).map((o) => [o.source, o.amountRwf])).toEqual([
      ["PARTIAL_CANCEL", 1_000n], ["PARTIAL_CANCEL", 2_000n],
    ]);
    expect(await lotsOf(a.variantId)).toEqual([[0, 0]]);
    expect(await lotsOf(b.variantId)).toEqual([[0, 0]]);
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_ORDER_PAID" } })).toBe(0);
    expect(await db().fulfillmentStop.count({ where: { orderId: order.id, vendorOrder: { sellerType: "THIRD_PARTY" } } })).toBe(0);
  });

  it("cancels the whole order when its only shop stopped, owes the whole payment back and does not tell the shopper it is confirmed", async () => {
    const { a, attemptId, quoted, order } = await oneShopInFlight();
    await pauseByOwner(a.sellerId);

    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    const slice = await sliceOf(order.id, a.sellerId);
    expect(slice.state).toBe("ON_HOLD");
    await expectNeverOpened(slice);
    expect(await db().fulfillment.count({ where: { orderId: order.id } })).toBe(0);
    expect(await orderOf(attemptId)).toMatchObject({ state: "PAID", paymentState: "PAID" });
    expect(await shopperMessages(order.id)).toEqual(["ORDER_ON_HOLD"]);

    await drainJobs();
    expect(await orderOf(attemptId)).toMatchObject({ state: "CANCELLED", paymentState: "PAID" });
    expect(await sliceOf(order.id, a.sellerId)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: SHOP_STOPPED_REASON });
    expect(await lotsOf(a.variantId)).toEqual([[0, 0]]);
    // The items and the delivery: everything the shopper paid.
    const owed = await db().refundObligation.findMany({ where: { orderId: order.id } });
    expect(owed.reduce((sum, o) => sum + o.amountRwf, 0n)).toBe(BigInt(quoted.total));
    expect(await shopperMessages(order.id)).not.toContain("ORDER_CONFIRMED");
  });

  it("holds the slice of a shop closed after a failed payment when that payment turns out to have succeeded", async () => {
    const { a, attemptId, quoted, order } = await oneShopInFlight();
    expect(await applyVerifiedFailure(attemptId, { failureCode: "PAYER_DECLINED", providerStatus: "FAILED" })).toBe("FAILED");
    // Nothing is left to finish, so the closing goes through.
    await closeByStaff(a.sellerId);
    expect((await sellerOf(a.sellerId)).status).toBe("CLOSED");

    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    expect((await sliceOf(order.id, a.sellerId)).state).toBe("ON_HOLD");
    await drainJobs();
    expect(await orderOf(attemptId)).toMatchObject({ state: "CANCELLED", paymentState: "PAID" });
    expect(await sliceOf(order.id, a.sellerId)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: SHOP_STOPPED_REASON });
    expect((await db().refundObligation.findMany({ where: { orderId: order.id } })).reduce((sum, o) => sum + o.amountRwf, 0n)).toBe(BigInt(quoted.total));
  });

  it("does the same when the paid order cannot be given its stock: the stopped shop's items are held and cancelled, and resolving the hold never opens them", async () => {
    const { a, b, attemptId, quoted, order } = await paymentInFlight();
    expect(await releaseReservationStillUnresolved(attemptId)).toBe("RELEASED");
    // BeautyBOX's own stock is gone by the time the payment is confirmed, and shop A was paused by its owner meanwhile.
    await db().inventoryLot.updateMany({ where: { variantId: shop.cleanser.id }, data: { isActive: false } });
    await pauseByOwner(a.sellerId);

    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("ON_HOLD");
    expect(await orderOf(attemptId)).toMatchObject({ state: "ON_HOLD", holdReason: "STOCK_UNAVAILABLE", paymentState: "PAID" });
    const held = await sliceOf(order.id, a.sellerId);
    expect(held.state).toBe("ON_HOLD");
    await expectNeverOpened(held);
    expect((await sliceOf(order.id, b.sellerId)).state).toBe("AWAITING_PAYMENT");
    expect(await jobOf(shopStoppedCancelKey(held.id))).toMatchObject({ state: "READY" });
    expect(await shopperMessages(order.id)).toEqual(["ORDER_ON_HOLD"]);

    // The stock is found. Staff cannot resolve the hold around the held items: they would have to name them.
    await db().inventoryLot.updateMany({ where: { variantId: shop.cleanser.id }, data: { isActive: true } });
    const ops = await staffIdentity("OPERATIONS");
    const resolve = async () =>
      resolveStockHold(ops, { orderId: order.id, expectedVersion: (await orderOf(attemptId)).version, cancelVendorOrderIds: [], reason: "Stock found" }, key(), null);
    await expectDomainError(resolve(), "ACTION_NOT_ALLOWED");
    expect((await sliceOf(order.id, a.sellerId)).state).toBe("ON_HOLD");
    expect(await orderOf(attemptId)).toMatchObject({ state: "ON_HOLD", holdReason: "STOCK_UNAVAILABLE" });

    // The job cancels them and owes them back. The order still waits for staff.
    await drainJobs();
    expect(await sliceOf(order.id, a.sellerId)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: SHOP_STOPPED_REASON });
    expect(await db().refundObligation.findMany({ where: { orderId: order.id, vendorOrderId: held.id } })).toMatchObject([{ source: "PARTIAL_CANCEL", amountRwf: 2_000n }]);
    expect(await orderOf(attemptId)).toMatchObject({ state: "ON_HOLD", holdReason: "STOCK_UNAVAILABLE" });
    await expectNeverOpened(held);

    // Staff resolve the hold for what is left: shop B's part opens, shop A's stays cancelled.
    expect(await resolve()).toMatchObject({ state: "PAID", allocated: true, orderCancelled: false });
    expect((await sliceOf(order.id, b.sellerId)).state).toBe("PAID_PENDING_ACCEPT");
    expect((await sliceOf(order.id, a.sellerId)).state).toBe("CANCELLED_BEFORE_PICKUP");
    expect(await lotsOf(a.variantId)).toEqual([[0, 0]]);
    expect(await lotsOf(b.variantId)).toEqual([[0, 1]]);
    expect(await db().fulfillmentStop.count({ where: { vendorOrderId: held.id } })).toBe(0);
  });

  it("goes on with BeautyBOX's own goods when every shop of the order had stopped", async () => {
    const { a, b, attemptId, quoted, order } = await paymentInFlight();
    await db().seller.updateMany({ where: { id: { in: [a.sellerId, b.sellerId] } }, data: STOPPED["paused by BeautyBOX"] });

    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    // BeautyBOX's own goods are still coming, so the shopper is told the order is confirmed.
    expect(await shopperMessages(order.id)).toEqual(["ORDER_CONFIRMED"]);
    expect((await slicesOf(order.id)).map((s) => [s.sellerType, s.state])).toEqual([["FIRST_PARTY", "ACCEPTED"], ["THIRD_PARTY", "ON_HOLD"], ["THIRD_PARTY", "ON_HOLD"]]);
    // No shop part was opened, so no rider trip is planned from a shop.
    expect(await db().fulfillmentStop.count({ where: { orderId: order.id, vendorOrder: { sellerType: "THIRD_PARTY" } } })).toBe(0);

    await drainJobs();
    expect((await slicesOf(order.id)).map((s) => [s.sellerType, s.state])).toEqual([
      ["FIRST_PARTY", "ACCEPTED"], ["THIRD_PARTY", "CANCELLED_BEFORE_PICKUP"], ["THIRD_PARTY", "CANCELLED_BEFORE_PICKUP"],
    ]);
    expect(await orderOf(attemptId)).toMatchObject({ state: "PAID", paymentState: "PAID" });
    expect((await db().refundObligation.findMany({ where: { orderId: order.id } })).map((o) => o.source)).toEqual(["PARTIAL_CANCEL", "PARTIAL_CANCEL"]);
    expect(await lotsOf(a.variantId)).toEqual([[0, 0]]);
    expect(await lotsOf(b.variantId)).toEqual([[0, 0]]);
    // BeautyBOX's own unit stays committed to the order.
    expect((await lotsOf(shop.cleanser.id)).reduce((sum, [, committed]) => sum + committed!, 0)).toBe(1);
  });

  it("closes the held items with the order when staff cancel the whole order before the job has run, and nothing of it then stands in the way of closing a shop", async () => {
    const { a, b, attemptId, quoted, order } = await paymentInFlight();
    await pauseByOwner(a.sellerId);
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    const held = await sliceOf(order.id, a.sellerId);
    expect(held.state).toBe("ON_HOLD");
    const blocking = async (sellerId: string) => (await readCloseFacts(db(), await sellerOf(sellerId), now())).activeOrders;
    expect(await blocking(a.sellerId)).toBe(1);
    expect(await blocking(b.sellerId)).toBe(1);

    const staff = await staffIdentity("OPERATIONS");
    await applyOrderCommand(
      staff, order.id,
      { action: "CANCEL", expectedVersion: (await orderOf(attemptId)).version, reason: "The customer asked to cancel" }, key(), null,
    );
    expect(await orderOf(attemptId)).toMatchObject({ state: "CANCELLED", paymentState: "PAID" });
    // The whole-order cancel ends each shop's part with it (DR-221): the held one and the one that waited for its shop.
    expect(await sliceOf(order.id, a.sellerId)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: ORDER_CANCELLED_REASON });
    expect(await sliceOf(order.id, b.sellerId)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: ORDER_CANCELLED_REASON });
    const ended = await db().auditEvent.findMany({ where: { action: VENDOR_ORDER_ENDED_WITH_ORDER } });
    expect(ended.map((e) => e.entityId).sort()).toEqual([held.id, (await sliceOf(order.id, b.sellerId)).id].sort());
    expect(ended.every((e) => e.actorType === "STAFF" && e.actorId === staff.staffId)).toBe(true);
    expect(await blocking(a.sellerId)).toBe(0);
    expect(await blocking(b.sellerId)).toBe(0);
    expect(await lotsOf(a.variantId)).toEqual([[0, 0]]);
    expect(await lotsOf(b.variantId)).toEqual([[0, 0]]);

    // The job finds the held part already ended and has nothing to do. The order's cancellation already owes the whole payment.
    const owed = await db().refundObligation.count({ where: { orderId: order.id } });
    await drainJobs();
    expect(await sliceOf(order.id, a.sellerId)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: ORDER_CANCELLED_REASON });
    expect(await jobOf(shopStoppedCancelKey(held.id))).toMatchObject({ state: "SUCCEEDED" });
    expect(await db().auditEvent.count({ where: { action: VENDOR_ORDER_HELD_ENDED_WITH_ORDER } })).toBe(0);
    expect(await db().auditEvent.count({ where: { action: VENDOR_ORDER_ENDED_WITH_ORDER } })).toBe(2);
    expect(await db().refundObligation.count({ where: { orderId: order.id } })).toBe(owed);
    expect(await db().refundObligation.count({ where: { vendorOrderId: held.id } })).toBe(0);
    expect(await lotsOf(a.variantId)).toEqual([[0, 0]]);
    await expectNeverOpened(held);

    // Again: nothing more.
    expect(await handleShopStoppedCancel(claimed(held.id))).toEqual({ kind: "DONE" });
    expect(await db().auditEvent.count({ where: { action: VENDOR_ORDER_ENDED_WITH_ORDER } })).toBe(2);
  });

  it("still closes a held part that an order cancelled before DR-221 left on hold", async () => {
    const { a, attemptId, quoted, order } = await paymentInFlight();
    await pauseByOwner(a.sellerId);
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    const held = await sliceOf(order.id, a.sellerId);
    await applyOrderCommand(
      await staffIdentity("OPERATIONS"), order.id,
      { action: "CANCEL", expectedVersion: (await orderOf(attemptId)).version, reason: "The customer asked to cancel" }, key(), null,
    );
    // The row as the earlier build left it: the order cancelled, the shop's part still on hold.
    await db().vendorOrder.update({ where: { id: held.id }, data: { state: "ON_HOLD", cancelledAt: null, cancellationReason: null } });
    const owed = await db().refundObligation.count({ where: { orderId: order.id } });

    await drainJobs();

    expect(await sliceOf(order.id, a.sellerId)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: SHOP_STOPPED_REASON });
    expect(await jobOf(shopStoppedCancelKey(held.id))).toMatchObject({ state: "SUCCEEDED" });
    expect(await db().auditEvent.findMany({ where: { action: VENDOR_ORDER_HELD_ENDED_WITH_ORDER } })).toMatchObject([{ entityId: held.id, actorType: "SYSTEM", reason: SHOP_STOPPED_REASON }]);
    expect(await db().refundObligation.count({ where: { orderId: order.id } })).toBe(owed);
    expect(await db().refundObligation.count({ where: { vendorOrderId: held.id } })).toBe(0);
    expect(await lotsOf(a.variantId)).toEqual([[0, 0]]);

    // Again: nothing more.
    expect(await handleShopStoppedCancel(claimed(held.id))).toEqual({ kind: "DONE" });
    expect(await db().auditEvent.count({ where: { action: VENDOR_ORDER_HELD_ENDED_WITH_ORDER } })).toBe(1);
  });

  it("waits for a suspension that holds the shop and then holds the slice", async () => {
    const { a, attemptId, quoted, order } = await paymentInFlight();
    const outcome = await raceBehind(
      (tx) => lockSellers(tx, [a.sellerId]),
      (tx) => tx.seller.update({ where: { id: a.sellerId }, data: STOPPED.suspended }),
      () => applyVerifiedSuccess(attemptId, verified(quoted.total)),
    );
    expect(outcome).toEqual({ value: "APPLIED", error: null });
    const slice = await sliceOf(order.id, a.sellerId);
    expect(slice.state).toBe("ON_HOLD");
    await expectNeverOpened(slice);
  });

  it("leaves a paid order alone when the shop stops after the payment was confirmed", async () => {
    const { a, b, attemptId, quoted, order } = await paymentInFlight();
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    await suspend(a.sellerId);
    await pauseByOwner(b.sellerId);
    await drainJobs();
    // Paid orders in flight: the paused shop finishes its order, and Operations decide about the suspended shop's.
    expect((await slicesOf(order.id)).filter((s) => s.sellerType === "THIRD_PARTY").map((s) => s.state)).toEqual(["PAID_PENDING_ACCEPT", "PAID_PENDING_ACCEPT"]);
    expect(await db().auditEvent.count({ where: { action: VENDOR_ORDER_HELD_SHOP_STOPPED } })).toBe(0);
    expect(await db().outboxJob.count({ where: { uniqueIntentKey: { startsWith: "vendor-order-shop-stopped:" } } })).toBe(0);
    expect(await db().refundObligation.count({ where: { orderId: order.id } })).toBe(0);
  });

  it("opens the slice of a shop that is only hidden from shoppers: that is not the shop stopping", async () => {
    const { a, attemptId, quoted, order } = await paymentInFlight();
    await db().seller.update({ where: { id: a.sellerId }, data: { visibleToShoppers: false } });
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    expect((await sliceOf(order.id, a.sellerId)).state).toBe("PAID_PENDING_ACCEPT");
  });
});

describe("when the job cannot cancel the held items", () => {
  it("lets Operations cancel them from the order, whatever the shop's status, and the job then has nothing to do", async () => {
    const { a, b, attemptId, quoted, order } = await paymentInFlight();
    await pauseByOwner(a.sellerId);
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    const held = await sliceOf(order.id, a.sellerId);
    const open = await sliceOf(order.id, b.sellerId);
    const ops = await staffIdentity("OPERATIONS");
    const version = (await orderOf(attemptId)).version;

    // An open slice of a shop in good standing is still not theirs to cancel this way.
    await expectDomainError(
      cancelSuspendedSliceAndDispatch(ops, { orderId: order.id, vendorOrderId: open.id, expectedVersion: version, reason: "Checked with the shop" }, key(), null),
      "ACTION_NOT_ALLOWED",
    );
    const result = await cancelSuspendedSliceAndDispatch(
      ops, { orderId: order.id, vendorOrderId: held.id, expectedVersion: version, reason: "The shop was paused before the payment arrived" }, key(), null,
    );
    expect(result).toMatchObject({ vendorOrderId: held.id, state: "CANCELLED_BEFORE_PICKUP", obligationRwf: 2_000, orderCancelled: false, orderState: "PAID" });

    await drainJobs();
    expect(await jobOf(shopStoppedCancelKey(held.id))).toMatchObject({ state: "SUCCEEDED" });
    expect(await sliceOf(order.id, a.sellerId)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: "The shop was paused before the payment arrived" });
    expect(await db().refundObligation.count({ where: { orderId: order.id } })).toBe(1);
  });

  it("looks again when the order changed under it, and needs nothing for a slice that is not on hold or does not exist", async () => {
    const { a, b, attemptId, quoted, order } = await paymentInFlight();
    await pauseByOwner(a.sellerId);
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");
    const held = await sliceOf(order.id, a.sellerId);
    const open = await sliceOf(order.id, b.sellerId);

    // Somebody holds the order and changes it while the job is on its way: the job's cancel is turned away and it retries.
    const outcome = await raceBehind(
      (tx) => tx.$queryRaw`SELECT id FROM commerce.checkouts WHERE id = ${order.checkoutId}::uuid FOR UPDATE`,
      (tx) => tx.order.update({ where: { id: order.id }, data: { version: { increment: 1 } } }),
      () => handleShopStoppedCancel(claimed(held.id)),
    );
    expect(outcome).toEqual({ value: { kind: "RETRY", afterSeconds: 5, errorCode: "VERSION_CONFLICT" }, error: null });
    expect((await sliceOf(order.id, a.sellerId)).state).toBe("ON_HOLD");

    // A job under this key for an open slice (there is none in practice) leaves it alone.
    expect(await handleShopStoppedCancel(claimed(open.id))).toEqual({ kind: "DONE" });
    expect((await sliceOf(order.id, b.sellerId)).state).toBe("PAID_PENDING_ACCEPT");
    expect(await handleShopStoppedCancel(claimed(randomUUID()))).toEqual({ kind: "DONE" });

    // The retry goes through.
    expect(await handleShopStoppedCancel(claimed(held.id))).toEqual({ kind: "DONE" });
    expect((await sliceOf(order.id, a.sellerId)).state).toBe("CANCELLED_BEFORE_PICKUP");
  });
});
