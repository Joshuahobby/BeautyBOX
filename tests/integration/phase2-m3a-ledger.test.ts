import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { postDeliveryEarnings } from "@/modules/ledger/earnings";
import { postLedgerEntry, sellerBalances } from "@/modules/ledger/ledger";
import { commissionFor } from "@/modules/shared/money-split";
import type { StaffIdentity } from "@/modules/staff/identity";
import { seedThirdPartyOrder, staffIdentity } from "./vendor-helpers";
import { addToCart, drainJobs, key, newCustomer, ownerQuery, pay, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";

// Phase 2 M3a Task 5: every slice carries an explicit commission snapshot, and a third-party
// slice earns its seller net on the append-only ledger when delivery is confirmed. The payout
// hold runs from the server clock at confirmation, never from the staff-entered occurredAt.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let shop: Shop;
let ops: StaffIdentity;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  ops = await staffIdentity("OPERATIONS");
});

async function command(orderId: string, cmd: Omit<OrderCommand, "expectedVersion"> & Record<string, unknown>) {
  const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  await applyOrderCommand(ops, orderId, { ...cmd, expectedVersion: order.version } as OrderCommand, key(), null);
}

const confirmDelivery = (orderId: string, occurredAt = new Date()) =>
  command(orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: occurredAt.toISOString(), confirmationReference: "Signed" });

const balances = (sellerId: string, at: Date) => transaction((tx) => sellerBalances(tx, sellerId, at));

const earnings = (sellerId: string) => db().vendorLedgerEntry.findMany({ where: { sellerId, type: "EARNING" } });

/** The default third-party shop: one line of 2 x 10,000 at the default 10% commission (net 18,000). */
const oneSeller = (extra: { fastPayoutEnabled?: boolean } = {}) => ({
  subtotalRwf: 20_000n, lines: [{ quantity: 2, unitPriceRwf: 10_000n }], ...extra,
});

describe("commission snapshot", () => {
  it("checkout writes commission explicitly", async () => {
    // With the fill trigger off, only the application can have written the four columns.
    await ownerQuery(`ALTER TABLE commerce.vendor_orders DISABLE TRIGGER vendor_orders_fill_commission`);
    try {
      const customer = await newCustomer();
      await addToCart(customer, shop.cleanser.id, 2);
      const { attemptId } = await pay(customer, await readyCheckout(customer));
      const { orderId } = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
      const slice = await db().vendorOrder.findFirstOrThrow({ where: { orderId } });
      expect(slice).toMatchObject({ sellerType: "FIRST_PARTY", commissionBps: 0, commissionRwf: 0n, vendorNetRwf: slice.subtotalRwf, commissionRule: "LR1" });
      // The same value the trigger formula gives.
      const { rows } = await ownerQuery(
        `SELECT commission_rwf = (subtotal_rwf * commission_bps + 5000) / 10000 AS matches FROM commerce.vendor_orders WHERE id = $1`,
        [slice.id],
      );
      expect(rows).toEqual([{ matches: true }]);
    } finally {
      await ownerQuery(`ALTER TABLE commerce.vendor_orders ENABLE TRIGGER vendor_orders_fill_commission`);
    }
  });

  it("the synthetic third-party seeder writes slices Tasks 7 to 11 can use", async () => {
    const seeded = await seedThirdPartyOrder({
      sellers: [
        { subtotalRwf: 25_000n, lines: [{ quantity: 1, unitPriceRwf: 10_000n }, { quantity: 3, unitPriceRwf: 5_000n }], legDeliveryRwf: 1_500n },
        { subtotalRwf: 9_999n, lines: [{ quantity: 1, unitPriceRwf: 9_999n }], commissionBpsOverride: 1_250, legDeliveryRwf: 2_000n },
      ],
      paid: true,
    });
    expect(seeded.receiptId).not.toBeNull();
    const slices = await Promise.all(seeded.vendorOrderIds.map((id) => db().vendorOrder.findUniqueOrThrow({ where: { id } })));
    expect(slices.map((s) => s.sellerId)).toEqual(seeded.sellerIds);
    expect(slices[0]).toMatchObject({ sellerType: "THIRD_PARTY", subtotalRwf: 25_000n, lineCount: 2, commissionBps: 1_000, commissionRwf: 2_500n, vendorNetRwf: 22_500n, legDeliveryRwf: 1_500n });
    expect(slices[1]).toMatchObject({ sellerType: "THIRD_PARTY", subtotalRwf: 9_999n, lineCount: 1, commissionBps: 1_250, commissionRwf: commissionFor(9_999n, 1_250), legDeliveryRwf: 2_000n });
    const order = await db().order.findUniqueOrThrow({ where: { id: seeded.orderId }, include: { lines: true, receipts: true } });
    expect(order).toMatchObject({ state: "PAID", paymentState: "PAID", productsRwf: 34_999n });
    expect(order.lines).toHaveLength(3);
    expect(order.receipts).toMatchObject([{ id: seeded.receiptId, disposition: "APPLIED", verifiedAmountRwf: order.totalRwf }]);
  });
});

describe("earnings at delivery", () => {
  it("earning matures from server confirmation, not occurredAt", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [oneSeller()], state: "DISPATCHED", paid: true });
    const before = Date.now();
    await confirmDelivery(seeded.orderId, new Date(Date.now() - 10 * DAY));

    const slice = await db().vendorOrder.findUniqueOrThrow({ where: { id: seeded.vendorOrderIds[0]! } });
    const confirmedAt = slice.deliveredConfirmedAt!;
    expect(confirmedAt.getTime()).toBeGreaterThanOrEqual(before - 1_000);
    expect(slice).toMatchObject({ state: "DELIVERED", payoutHoldHoursSnapshot: 168 });
    // The same server time the order's fulfillment records.
    const fulfillment = await db().fulfillment.findFirstOrThrow({ where: { orderId: seeded.orderId } });
    expect(fulfillment.deliveredConfirmedAt).toEqual(confirmedAt);

    const [earning] = await earnings(seeded.sellerIds[0]!);
    expect(earning).toMatchObject({ amountRwf: 18_000n, vendorOrderId: slice.id, dedupeKey: `earning:${slice.id}` });
    expect(earning!.availableAt.getTime()).toBe(confirmedAt.getTime() + 168 * HOUR);

    expect(await balances(seeded.sellerIds[0]!, new Date(confirmedAt.getTime() + 167 * HOUR))).toEqual({ maturedRwf: 0n, pendingRwf: 18_000n, totalRwf: 18_000n });
    expect(await balances(seeded.sellerIds[0]!, new Date(confirmedAt.getTime() + 168 * HOUR))).toEqual({ maturedRwf: 18_000n, pendingRwf: 0n, totalRwf: 18_000n });
  });

  it("trusted fast payout matures in 48h", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [oneSeller({ fastPayoutEnabled: true })], state: "DISPATCHED", paid: true });
    await confirmDelivery(seeded.orderId);
    const slice = await db().vendorOrder.findUniqueOrThrow({ where: { id: seeded.vendorOrderIds[0]! } });
    expect(slice.payoutHoldHoursSnapshot).toBe(48);
    const [earning] = await earnings(seeded.sellerIds[0]!);
    expect(earning!.availableAt.getTime()).toBe(slice.deliveredConfirmedAt!.getTime() + 48 * HOUR);
    expect((await db().seller.findUniqueOrThrow({ where: { id: seeded.sellerIds[0]! } })).fastPayoutEnabled).toBe(true);
  });

  it("fast payout removed after 14 days owed", async () => {
    const seeded = await seedThirdPartyOrder({
      sellers: [oneSeller({ fastPayoutEnabled: true }), oneSeller({ fastPayoutEnabled: true })],
      state: "DISPATCHED",
      paid: true,
    });
    const [owedLong, owedShort] = seeded.sellerIds as [string, string];
    await db().seller.update({ where: { id: owedLong }, data: { negativeBalanceSince: new Date(Date.now() - 15 * DAY) } });
    await db().seller.update({ where: { id: owedShort }, data: { negativeBalanceSince: new Date(Date.now() - 13 * DAY) } });
    await confirmDelivery(seeded.orderId);

    const [longSlice, shortSlice] = await Promise.all(seeded.vendorOrderIds.map((id) => db().vendorOrder.findUniqueOrThrow({ where: { id } })));
    expect(longSlice!.payoutHoldHoursSnapshot).toBe(168);
    expect(shortSlice!.payoutHoldHoursSnapshot).toBe(48);
    expect((await db().seller.findUniqueOrThrow({ where: { id: owedLong } })).fastPayoutEnabled).toBe(false);
    expect((await db().seller.findUniqueOrThrow({ where: { id: owedShort } })).fastPayoutEnabled).toBe(true);
    const removed = await db().auditEvent.findMany({ where: { action: "SELLER_FAST_PAYOUT_REMOVED" } });
    expect(removed).toMatchObject([{ entityType: "seller", entityId: owedLong, actorType: "SYSTEM", reason: "Owed BeautyBOX money for more than 14 days" }]);
  });

  it("first-party delivery posts nothing", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const { attemptId } = await pay(customer, await readyCheckout(customer));
    await drainJobs();
    await settleAndDrain();
    const { orderId } = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    await command(orderId, { action: "START_PREPARATION", reason: "Packed" });
    await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-1" });
    await command(orderId, { action: "HAND_OVER", reason: "Collected", riderReference: "RIDER-1", occurredAt: new Date().toISOString() });
    await confirmDelivery(orderId);

    expect(await db().vendorLedgerEntry.count()).toBe(0);
    expect(await db().vendorOrder.findFirstOrThrow({ where: { orderId } })).toMatchObject({ state: "DELIVERED", payoutHoldHoursSnapshot: null, deliveredConfirmedAt: null });
    expect(await transaction((tx) => postDeliveryEarnings(tx, orderId, new Date()))).toBe(0);
    // The service refuses a first-party seller before the database trigger has to.
    await expect(transaction((tx) => postLedgerEntry(tx, {
      sellerId: shop.seller.id, type: "MANUAL_ADJUSTMENT", amountRwf: 100n, availableAt: new Date(), dedupeKey: `adjustment:${randomUUID()}`,
    }))).rejects.toThrow("third-party");
  });

  it("only a slice with the rider earns; ON_HOLD and ACCEPTED slices are skipped and audited", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [oneSeller(), oneSeller(), oneSeller()], state: "DISPATCHED", paid: true });
    const [onHoldId, acceptedId, inTransitId] = seeded.vendorOrderIds as [string, string, string];
    await db().vendorOrder.update({ where: { id: onHoldId }, data: { state: "ON_HOLD" } });
    await db().vendorOrder.update({ where: { id: acceptedId }, data: { state: "ACCEPTED" } });
    const untouched = await db().vendorOrder.findMany({ where: { id: { in: [onHoldId, acceptedId] } }, orderBy: { id: "asc" } });
    await confirmDelivery(seeded.orderId);

    // The delivery itself goes through; the slices not with the rider are left as they were, apart
    // from the mark that Operations counts (M3b-1: earningsSkippedAt).
    expect((await db().order.findUniqueOrThrow({ where: { id: seeded.orderId } })).state).toBe("DELIVERED");
    const after = await db().vendorOrder.findMany({ where: { id: { in: [onHoldId, acceptedId] } }, orderBy: { id: "asc" } });
    expect(after.every((slice) => slice.earningsSkippedAt !== null)).toBe(true);
    expect(after.map((slice) => ({ ...slice, earningsSkippedAt: null, updatedAt: null })))
      .toEqual(untouched.map((slice) => ({ ...slice, updatedAt: null })));
    const posted = await db().vendorLedgerEntry.findMany({ where: { type: "EARNING" } });
    expect(posted).toMatchObject([{ vendorOrderId: inTransitId, amountRwf: 18_000n }]);
    expect(await db().vendorOrder.findUniqueOrThrow({ where: { id: inTransitId } })).toMatchObject({ state: "DELIVERED", payoutHoldHoursSnapshot: 168 });

    const skipped = await db().auditEvent.findMany({ where: { action: "VENDOR_ORDER_EARNING_SKIPPED" }, orderBy: { entityId: "asc" } });
    expect(skipped.map((e) => [e.entityId, (e.beforeSummary as { state: string }).state]).sort()).toEqual(
      [[onHoldId, "ON_HOLD"], [acceptedId, "ACCEPTED"]].sort(),
    );
    expect(skipped.every((e) => e.entityType === "vendor_order" && e.actorType === "SYSTEM")).toBe(true);
  });

  it("M5.4: a replay does not audit a skipped slice twice", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [oneSeller(), oneSeller()], state: "DISPATCHED", paid: true });
    await db().vendorOrder.update({ where: { id: seeded.vendorOrderIds[0]! }, data: { state: "ON_HOLD" } });
    await confirmDelivery(seeded.orderId);
    const skippedCount = () => db().auditEvent.count({ where: { action: "VENDOR_ORDER_EARNING_SKIPPED", entityId: seeded.vendorOrderIds[0]! } });
    expect(await skippedCount()).toBe(1);
    expect(await transaction((tx) => postDeliveryEarnings(tx, seeded.orderId, new Date()))).toBe(0);
    expect(await skippedCount()).toBe(1);
  });

  it("earning posted once", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [oneSeller(), oneSeller()], state: "DISPATCHED", paid: true });
    await confirmDelivery(seeded.orderId);
    const first = await db().vendorOrder.findMany({ where: { orderId: seeded.orderId }, orderBy: { id: "asc" } });

    expect(await transaction((tx) => postDeliveryEarnings(tx, seeded.orderId, new Date(Date.now() + DAY)))).toBe(0);
    expect(await db().vendorLedgerEntry.count({ where: { type: "EARNING" } })).toBe(2);
    // The replay rewrites nothing: the confirmation time and hold stay the first ones.
    expect(await db().vendorOrder.findMany({ where: { orderId: seeded.orderId }, orderBy: { id: "asc" } })).toEqual(first);

    const slice = first[0]!;
    const replay = { sellerId: slice.sellerId, type: "EARNING" as const, amountRwf: 18_000n, availableAt: new Date(), dedupeKey: `earning:${slice.id}`, vendorOrderId: slice.id };
    expect(await transaction((tx) => postLedgerEntry(tx, replay))).toEqual({ created: false });
    // The same key with a different amount is a bug, not a replay.
    await expect(transaction((tx) => postLedgerEntry(tx, { ...replay, amountRwf: 1n }))).rejects.toThrow("dedupe key");
    // So is the same key with different links.
    await expect(transaction((tx) => postLedgerEntry(tx, { ...replay, vendorOrderId: first[1]!.id }))).rejects.toThrow("dedupe key");
    await expect(transaction((tx) => postLedgerEntry(tx, { ...replay, vendorPayoutId: randomUUID() }))).rejects.toThrow("dedupe key");
    await expect(transaction((tx) => postLedgerEntry(tx, { ...replay, returnRecordId: randomUUID() }))).rejects.toThrow("dedupe key");
  });
});

describe("balances", () => {
  it("negative balance tracking", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [oneSeller()], state: "DELIVERED", paid: true });
    const sellerId = seeded.sellerIds[0]!;
    const seller = () => db().seller.findUniqueOrThrow({ where: { id: sellerId } });
    const adjust = (amountRwf: bigint) =>
      transaction((tx) => postLedgerEntry(tx, { sellerId, type: "MANUAL_ADJUSTMENT", amountRwf, availableAt: new Date(), dedupeKey: `adjustment:${randomUUID()}`, createdByStaffId: ops.staffId }));
    expect((await seller()).negativeBalanceSince).toBeNull();

    const before = Date.now();
    expect(await adjust(-20_000n)).toEqual({ created: true });
    const since = (await seller()).negativeBalanceSince;
    expect(since!.getTime()).toBeGreaterThanOrEqual(before - 1_000);
    expect((await balances(sellerId, new Date())).totalRwf).toBe(-2_000n);
    // A debit counts at once, while the held earning is not matured yet.
    expect((await balances(sellerId, new Date())).maturedRwf).toBe(-20_000n);

    // Still below 0: the date the seller started owing stays.
    await adjust(1_000n);
    expect((await seller()).negativeBalanceSince).toEqual(since);
    await adjust(1_000n);
    expect((await balances(sellerId, new Date())).totalRwf).toBe(0n);
    expect((await seller()).negativeBalanceSince).toBeNull();

    // A zero amount is never written.
    expect(await adjust(0n)).toEqual({ created: false });
    expect(await db().vendorLedgerEntry.count({ where: { sellerId } })).toBe(4);
  });
});
