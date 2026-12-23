import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { setAdaptersForTests } from "@/adapters/registry";
import { FakePaymentAdapter } from "@/adapters/payments/fake";
import type { InitiationResult, RefundRequest, RefundStatus } from "@/adapters/payments/types";
import type { Actor } from "@/modules/audit/audit";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { acceptVendorOrder, ensureStopsForOrder, opsPickupOverride } from "@/modules/fulfillment/stops";
import { cancelVendorOrder, resolveStockHold } from "@/modules/orders/slice-commands";
import { openRefundCase } from "@/modules/refunds/cases";
import { decideRefund, requestRefund } from "@/modules/refunds/refunds";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import type { StaffIdentity } from "@/modules/staff/identity";
import { captureSql, seedThirdPartyOrder, setMarketplaceForTests, staffIdentity } from "./vendor-helpers";
import { advanceSeconds, drainJobs, expectDomainError, key, resetDatabase, seedShop } from "./harness";

// Phase 2 M3a Task 7: cancelling one shop's slice of an order before pickup (exact stock moves,
// the delivery fee drop, a PARTIAL_CANCEL refund obligation), the full-cancel residual when the
// last slice goes, and resolving a stock hold by cancelling the slices that cannot be supplied.
// Real PostgreSQL and domain code; third-party orders are synthetic fixtures (marketplace off).

let ops: StaffIdentity;
let actor: Actor;

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  ops = await staffIdentity("OPERATIONS");
  actor = { type: "STAFF", id: ops.staffId };
});

/**
 * Two shops. Shop A: 2 x 2,000 = 4,000 with a 1,500 delivery leg. Shop B: 1 x 6,000 with a 2,000
 * leg. At the 1,000 extra-stop rate the delivery is 2,000 + 1,000 = 3,000; the total is 13,000.
 */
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

async function cancelSlice(orderId: string, vendorOrderId: string, idempotencyKey = key()) {
  const order = await orderOf(orderId);
  return cancelVendorOrder(actor, { orderId, vendorOrderId, expectedVersion: order.version, reason: "The shop ran out" }, idempotencyKey, null);
}

async function command(orderId: string, cmd: Omit<OrderCommand, "expectedVersion"> & Record<string, unknown>) {
  const order = await orderOf(orderId);
  await applyOrderCommand(ops, orderId, { ...cmd, expectedVersion: order.version } as OrderCommand, key(), null);
}

/** Plans the first rider trip and one pickup stop per live slice (M3b-1). */
async function planStops(orderId: string) {
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await lockOrderAggregate(tx, orderId);
    const fulfillment = await ensurePrimaryFulfillment(tx, orderId);
    await ensureStopsForOrder(tx, orderId, fulfillment.id);
  });
}

/** Operations accepts a shop's slice for it where it has not, then records that the rider collected the items. */
async function collectFromShop(orderId: string, vendorOrderId: string) {
  if ((await sliceOf(vendorOrderId)).state === "PAID_PENDING_ACCEPT") {
    await acceptVendorOrder(ops, { orderId, vendorOrderId, expectedOrderVersion: (await orderOf(orderId)).version }, key(), null);
  }
  await opsPickupOverride(ops, { orderId, vendorOrderId, expectedOrderVersion: (await orderOf(orderId)).version, reason: "Rider confirmed by phone" }, key(), null);
}

/** The lot holding a slice's (single) line. */
async function lotOfSlice(vendorOrderId: string) {
  const slice = await sliceOf(vendorOrderId);
  const line = await db().orderLine.findFirstOrThrow({ where: { orderId: slice.orderId, variant: { product: { sellerId: slice.sellerId } } } });
  return db().inventoryLot.findFirstOrThrow({ where: { variantId: line.variantId } });
}

/** Everything a refused cancel must leave untouched. */
async function orderSnapshot(orderId: string) {
  const variantIds = (await db().orderLine.findMany({ where: { orderId }, select: { variantId: true } })).map((l) => l.variantId);
  return {
    order: await orderOf(orderId),
    slices: await db().vendorOrder.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    reservations: await db().reservation.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    lots: await db().inventoryLot.findMany({ where: { variantId: { in: variantIds } }, orderBy: { id: "asc" } }),
    allocations: await db().allocation.findMany({ where: { orderLine: { orderId } }, orderBy: { id: "asc" } }),
    movements: await db().inventoryMovement.count({ where: { orderId } }),
    obligations: await db().refundObligation.count({ where: { orderId } }),
    audits: await db().auditEvent.count(),
  };
}

const membershipOf = async (vendorOrderId: string) =>
  db().sellerMembership.findFirstOrThrow({ where: { sellerId: (await sliceOf(vendorOrderId)).sellerId } });

const movements = (lotId: string, type: "UNCOMMIT" | "RELEASE") => db().inventoryMovement.count({ where: { lotId, type } });
const obligationsOf = (orderId: string) => db().refundObligation.findMany({ where: { orderId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });

/**
 * The provider settles every refund at once. Synthetic receipts have no simulated deposit, so the
 * devsim refund table (which references deposits) cannot hold their refunds.
 */
class SettlesRefunds extends FakePaymentAdapter {
  private readonly amounts = new Map<string, number>();
  override async initiateRefund(request: RefundRequest): Promise<InitiationResult> {
    this.amounts.set(request.refundId, request.amountRwf);
    return { kind: "ACCEPTED", providerStatus: "ACCEPTED" };
  }
  override async getRefund(refundId: string): Promise<RefundStatus> {
    const amountRwf = this.amounts.get(refundId);
    if (amountRwf === undefined) return { kind: "NOT_FOUND" };
    return { kind: "SUCCEEDED", providerStatus: "COMPLETED", amountRwf, currency: "RWF", evidence: { ref: `test:refund:${refundId}`, observedAt: new Date().toISOString() } };
  }
}

/** A staff refund of the order's receipt, requested and approved; not yet submitted to the provider. */
async function approvedRefund(orderId: string, receiptId: string, amountRwf: number, reason = "Goodwill") {
  const finance = await staffIdentity("FINANCE");
  const requested = await requestRefund(finance, { orderId, receiptId, amountRwf, reason }, key(), null);
  await decideRefund(finance, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason: "ok" }, key(), null);
  return requested.id;
}

/** Runs the refund jobs until the refund succeeds (the provider settles at once). */
async function settle(refundId: string) {
  for (let i = 0; i < 8 && (await db().refund.findUniqueOrThrow({ where: { id: refundId } })).state !== "SUCCEEDED"; i++) {
    await drainJobs();
    advanceSeconds(10);
  }
  expect(await db().refund.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ state: "SUCCEEDED" });
}

const caseOf = (caseId: string) => db().refundCase.findUniqueOrThrow({ where: { id: caseId } });

/** A paid order on hold because stock could not be allocated, with the refund case the payment path opens. */
async function stockHeldOrder() {
  const seeded = await twoShops({ state: "ON_HOLD" });
  await db().order.update({ where: { id: seeded.orderId }, data: { holdReason: "STOCK_UNAVAILABLE" } });
  const caseId = await transaction((tx) =>
    openRefundCase(tx, { orderId: seeded.orderId, receiptId: seeded.receiptId, source: "STOCK_HOLD", reason: "Paid order could not be fully allocated; resolve stock or refund" }),
  );
  return { ...seeded, caseId: caseId! };
}

async function resolveHold(orderId: string, cancelVendorOrderIds: string[], idempotencyKey = key()) {
  const order = await orderOf(orderId);
  return resolveStockHold(ops, { orderId, expectedVersion: order.version, cancelVendorOrderIds, reason: "Shop A has no stock" }, idempotencyKey, null);
}

describe("cancelVendorOrder", () => {
  it("cancel one of two slices", async () => {
    const { orderId, receiptId, vendorOrderIds: [a, b] } = await twoShops();
    const otherBefore = await sliceOf(b!);
    const before = await orderOf(orderId);
    expect(before.effectiveDeliveryRwf).toBe(3_000n);

    const result = await cancelSlice(orderId, a!);

    // Legs 1,500 and 2,000 at 1,000 per extra stop: 3,000 -> 2,000, a drop of 1,000.
    expect(result).toEqual({ state: "CANCELLED_BEFORE_PICKUP", deliveryDropRwf: 1_000, obligationRwf: 5_000, orderCancelled: false, needsShopperChoice: false });
    const order = await orderOf(orderId);
    expect(order).toMatchObject({ state: "PAID", effectiveDeliveryRwf: 2_000n, deliveryRwf: 3_000n, productsRwf: 10_000n, totalRwf: 13_000n, version: before.version + 1 });
    expect(await sliceOf(a!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: "The shop ran out" });
    expect((await sliceOf(a!)).cancelledAt).not.toBeNull();
    expect(await sliceOf(b!)).toEqual(otherBefore);

    const obligations = await obligationsOf(orderId);
    expect(obligations).toHaveLength(1);
    expect(obligations[0]).toMatchObject({
      source: "PARTIAL_CANCEL", amountRwf: 5_000n, vendorOrderId: a, receiptId, vendorClawbackRwf: 0n, platformFundedRwf: 0n,
      dedupeKey: `partial-cancel:${a}:1`,
    });
    expect(await db().refundCase.findUniqueOrThrow({ where: { id: obligations[0]!.caseId } })).toMatchObject({ source: "PARTIAL_CANCEL", state: "OPEN", receiptId });
    expect(await db().auditEvent.count({ where: { entityType: "vendor_order", entityId: a, action: "VENDOR_ORDER_CANCELLED" } })).toBe(1);
  });

  it("UNCOMMIT only for committed stock", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await twoShops({ allocations: "COMMITTED" });
    const lotA = await lotOfSlice(a!);
    const lotB = await lotOfSlice(b!);
    expect(lotA.committedQty).toBe(2);

    await cancelSlice(orderId, a!);

    expect(await movements(lotA.id, "UNCOMMIT")).toBe(1);
    expect(await movements(lotA.id, "RELEASE")).toBe(0);
    expect(await db().inventoryLot.findUniqueOrThrow({ where: { id: lotA.id } })).toMatchObject({ committedQty: 0, quantityOnHand: lotA.quantityOnHand, reservedQty: 0 });
    expect(await db().allocation.findFirstOrThrow({ where: { lotId: lotA.id } })).toMatchObject({ state: "RELEASED" });
    // The other shop's stock is untouched.
    expect(await movements(lotB.id, "UNCOMMIT")).toBe(0);
    expect(await db().inventoryLot.findUniqueOrThrow({ where: { id: lotB.id } })).toMatchObject({ committedQty: 1 });
    expect(await db().allocation.findFirstOrThrow({ where: { lotId: lotB.id } })).toMatchObject({ state: "COMMITTED" });
  });

  it("refuses while the payment is unfinished and changes nothing (R10)", async () => {
    // An active reservation for a pending payment: a slice of it cannot be cancelled on its own.
    const reserved = await twoShops({ state: "AWAITING_PAYMENT", paid: false, allocations: "RESERVED" });
    expect((await lotOfSlice(reserved.vendorOrderIds[0]!)).reservedQty).toBe(2);
    const before = await orderSnapshot(reserved.orderId);
    const refusal = await cancelSlice(reserved.orderId, reserved.vendorOrderIds[0]!).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ code: "ACTION_NOT_ALLOWED", message: "This order's payment is not finished yet. Cancel the whole order, or try again once the payment is confirmed." });
    expect(await orderSnapshot(reserved.orderId)).toEqual(before);
    expect(before.reservations).toMatchObject([{ state: "ACTIVE" }]);

    // Unpaid with no attempt at all.
    const unpaid = await twoShops({ state: "AWAITING_PAYMENT", paid: false });
    const unpaidBefore = await orderSnapshot(unpaid.orderId);
    await expectDomainError(cancelSlice(unpaid.orderId, unpaid.vendorOrderIds[0]!), "ACTION_NOT_ALLOWED");
    expect(await orderSnapshot(unpaid.orderId)).toEqual(unpaidBefore);

    // Paid, but a second attempt is still pending.
    const paid = await twoShops();
    const attempt = await db().paymentAttempt.findFirstOrThrow({ where: { orderId: paid.orderId } });
    const { id: _id, providerDepositId: _deposit, createdAt: _created, updatedAt: _updated, ...copy } = attempt;
    await db().paymentAttempt.create({ data: { ...copy, providerDepositId: randomUUID(), state: "PENDING", resolvedAt: null, verificationFlag: null } });
    const paidBefore = await orderSnapshot(paid.orderId);
    await expectDomainError(cancelSlice(paid.orderId, paid.vendorOrderIds[0]!), "ACTION_NOT_ALLOWED");
    expect(await orderSnapshot(paid.orderId)).toEqual(paidBefore);
  });

  it("a vendor cancels only its own shop's slice; staff need orders.cancel", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await twoShops();
    const memberA = await membershipOf(a!);
    const memberB = await membershipOf(b!);
    const cancelAs = async (who: Actor, vendorOrderId: string) => {
      const order = await orderOf(orderId);
      return cancelVendorOrder(who, { orderId, vendorOrderId, expectedVersion: order.version, reason: "The shop ran out" }, key(), null);
    };
    const before = await orderSnapshot(orderId);

    // Shop B's member cannot cancel shop A's slice.
    await expectDomainError(cancelAs({ type: "VENDOR", id: memberB.id }, a!), "FORBIDDEN");
    // An inactive member of shop A cannot either.
    await db().sellerMembership.update({ where: { id: memberA.id }, data: { isActive: false } });
    await expectDomainError(cancelAs({ type: "VENDOR", id: memberA.id }, a!), "FORBIDDEN");
    // Staff without orders.cancel.
    for (const role of ["FINANCE", "SUPPORT"] as const) {
      const staff = await staffIdentity(role);
      await expectDomainError(cancelAs({ type: "STAFF", id: staff.staffId }, a!), "FORBIDDEN");
    }
    expect(await orderSnapshot(orderId)).toEqual(before);

    // An active member of the slice's own shop may.
    await db().sellerMembership.update({ where: { id: memberA.id }, data: { isActive: true } });
    expect(await cancelAs({ type: "VENDOR", id: memberA.id }, a!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", obligationRwf: 5_000 });
    const event = await db().auditEvent.findFirstOrThrow({ where: { entityId: a, action: "VENDOR_ORDER_CANCELLED" } });
    expect(event).toMatchObject({ actorType: "VENDOR", actorId: memberA.id });
  });

  it("cancel after pickup refused", async () => {
    const dispatched = await twoShops({ state: "DISPATCHED" });
    await expectDomainError(cancelSlice(dispatched.orderId, dispatched.vendorOrderIds[0]!), "ACTION_NOT_ALLOWED");

    const preparing = await twoShops({ state: "PREPARING" });
    await db().vendorOrder.update({ where: { id: preparing.vendorOrderIds[0]! }, data: { state: "PICKED_UP" } });
    await expectDomainError(cancelSlice(preparing.orderId, preparing.vendorOrderIds[0]!), "ACTION_NOT_ALLOWED");

    // Already cancelled: a second cancel (with a new key) is refused.
    await cancelSlice(preparing.orderId, preparing.vendorOrderIds[1]!);
    await expectDomainError(cancelSlice(preparing.orderId, preparing.vendorOrderIds[1]!), "ACTION_NOT_ALLOWED");

    expect(await obligationsOf(dispatched.orderId)).toHaveLength(0);
    expect(await db().inventoryMovement.count({ where: { orderId: dispatched.orderId, type: { in: ["UNCOMMIT", "RELEASE"] } } })).toBe(0);
  });

  it("refuses a slice of another order and a stale version", async () => {
    const one = await twoShops();
    const two = await twoShops();
    const order = await orderOf(one.orderId);
    await expectDomainError(
      cancelVendorOrder(actor, { orderId: one.orderId, vendorOrderId: two.vendorOrderIds[0]!, expectedVersion: order.version, reason: "Wrong order" }, key(), null),
      "NOT_FOUND",
    );
    await expectDomainError(
      cancelVendorOrder(actor, { orderId: one.orderId, vendorOrderId: one.vendorOrderIds[0]!, expectedVersion: order.version - 1, reason: "Stale" }, key(), null),
      "VERSION_CONFLICT",
    );
    expect(await sliceOf(one.vendorOrderIds[0]!)).toMatchObject({ state: "PAID_PENDING_ACCEPT" });
  });

  it("last slice cancels the order with residual only", async () => {
    const { orderId, receiptId, vendorOrderIds: [a, b] } = await twoShops();
    await cancelSlice(orderId, a!);
    const [first] = await obligationsOf(orderId);

    const last = await cancelSlice(orderId, b!);

    // No leg is left: the remaining 2,000 of delivery drops with the last slice.
    expect(last).toEqual({ state: "CANCELLED_BEFORE_PICKUP", deliveryDropRwf: 2_000, obligationRwf: 8_000, orderCancelled: true, needsShopperChoice: false });
    expect(await orderOf(orderId)).toMatchObject({ state: "CANCELLED", effectiveDeliveryRwf: 0n, deliveryRwf: 3_000n, totalRwf: 13_000n });
    const obligations = await obligationsOf(orderId);
    // The earlier obligation is unchanged; the slices already owe the whole receipt, so the
    // full-cancel residual is 0 and no FULL_CANCEL row is written.
    expect(obligations[0]).toEqual(first);
    expect(obligations.map((o) => [o.source, o.amountRwf])).toEqual([["PARTIAL_CANCEL", 5_000n], ["PARTIAL_CANCEL", 8_000n]]);
    expect(obligations.reduce((n, o) => n + o.amountRwf, 0n)).toBe((await db().paymentReceipt.findUniqueOrThrow({ where: { id: receiptId! } })).verifiedAmountRwf);
    expect(new Set(obligations.map((o) => o.caseId)).size).toBe(1);
    expect(await db().refundCase.count({ where: { orderId, state: "OPEN" } })).toBe(1);
  });

  it("a later full cancel adds only the incremental residual", async () => {
    const { orderId, vendorOrderIds: [a] } = await twoShops();
    await cancelSlice(orderId, a!);
    const [first] = await obligationsOf(orderId);

    await command(orderId, { action: "CANCEL", reason: "Shopper cancelled the rest" });

    const obligations = await obligationsOf(orderId);
    expect(obligations[0]).toEqual(first);
    // 13,000 paid - 5,000 already owed = 8,000 (shop B's 6,000 and the remaining 2,000 delivery).
    expect(obligations.map((o) => [o.source, o.amountRwf, o.dedupeKey])).toEqual([
      ["PARTIAL_CANCEL", 5_000n, `partial-cancel:${a}:1`],
      ["FULL_CANCEL", 8_000n, `full-cancel:${orderId}`],
    ]);
    expect(new Set(obligations.map((o) => o.caseId)).size).toBe(1);
  });

  it("over half cancelled flags shopper choice", async () => {
    const { orderId, vendorOrderIds: [, b] } = await twoShops();
    // Shop B is 6,000 of 10,000: more than half of the products.
    const result = await cancelSlice(orderId, b!);
    expect(result).toMatchObject({ needsShopperChoice: true, orderCancelled: false, deliveryDropRwf: 1_500, obligationRwf: 7_500 });
    const choice = await db().auditEvent.findFirstOrThrow({ where: { entityType: "order", entityId: orderId, action: "PARTIAL_CANCEL_NEEDS_CHOICE" } });
    expect(choice.afterSummary).toMatchObject({ vendorOrderIds: [b], cancelledRwf: 6_000, originalProductsRwf: 10_000, remainingSubtotalRwf: 4_000, effectiveDeliveryRwf: 1_500 });
  });

  it("flags shopper choice when what remains costs less than its delivery", async () => {
    // Exactly half cancelled, but the 1,000 left is below the 2,000 delivery it still needs.
    const { orderId, vendorOrderIds: [, b] } = await seedThirdPartyOrder({
      sellers: [
        { subtotalRwf: 1_000n, lines: [{ quantity: 1, unitPriceRwf: 1_000n }], legDeliveryRwf: 2_000n },
        { subtotalRwf: 1_000n, lines: [{ quantity: 1, unitPriceRwf: 1_000n }], legDeliveryRwf: 1_500n },
      ],
    });
    expect(await cancelSlice(orderId, b!)).toMatchObject({ needsShopperChoice: true, deliveryDropRwf: 1_000 });

    const calm = await twoShops();
    expect(await cancelSlice(calm.orderId, calm.vendorOrderIds[0]!)).toMatchObject({ needsShopperChoice: false });
    expect(await db().auditEvent.count({ where: { entityId: calm.orderId, action: "PARTIAL_CANCEL_NEEDS_CHOICE" } })).toBe(0);
  });

  it("records a platform shortfall when goodwill already used the receipt", async () => {
    const { orderId, receiptId, vendorOrderIds: [a] } = await twoShops();
    // A staff goodwill refund of the whole 13,000 succeeds first: nothing is left to refund.
    setAdaptersForTests({ payments: new SettlesRefunds() });
    await settle(await approvedRefund(orderId, receiptId!, 13_000));
    expect(await db().refundCase.count({ where: { orderId, state: "OPEN" } })).toBe(0);

    const result = await cancelSlice(orderId, a!);

    // The shopper is still owed 5,000; BeautyBOX funds all of it outside pawaPay.
    expect(result).toMatchObject({ obligationRwf: 5_000, orderCancelled: false });
    const owed = (await obligationsOf(orderId)).filter((o) => o.source !== "GOODWILL");
    expect(owed.map((o) => [o.source, o.amountRwf, o.platformFundedRwf, o.dedupeKey])).toEqual([
      ["PARTIAL_CANCEL", 5_000n, 0n, `partial-cancel:${a}:1`],
      ["SHORTFALL_PLATFORM", 5_000n, 5_000n, `partial-cancel:${a}:1:shortfall`],
    ]);
    // Only the shortfall is left, so the case closes at once and no pawaPay refund exists for it.
    const shortfallCase = await caseOf(owed[0]!.caseId);
    expect(shortfallCase).toMatchObject({ source: "PARTIAL_CANCEL", receiptId, state: "CLOSED" });
    expect(owed[1]!.caseId).toBe(shortfallCase.id);
    expect(await db().refund.count({ where: { caseId: shortfallCase.id } })).toBe(0);
    expect(await db().auditEvent.count({ where: { entityType: "refund_obligation", entityId: owed[1]!.id, action: "REFUND_SHORTFALL_RECORDED" } })).toBe(1);

    // A later full cancel (R8, unchanged): the residual counts the succeeded goodwill as paying the
    // order, so nothing more is owed and no case is left open.
    await command(orderId, { action: "CANCEL", reason: "Shopper cancelled the rest" });
    expect((await obligationsOf(orderId)).filter((o) => o.source !== "GOODWILL")).toHaveLength(2);
    expect(await db().refundCase.count({ where: { orderId, state: "OPEN" } })).toBe(0);
  });

  it("records only the slice's own shortfall when goodwill used part of the headroom", async () => {
    const { orderId, receiptId, vendorOrderIds: [a] } = await twoShops();
    // Goodwill 10,000 of 13,000 succeeded: 3,000 is still refundable through pawaPay.
    setAdaptersForTests({ payments: new SettlesRefunds() });
    await settle(await approvedRefund(orderId, receiptId!, 10_000));

    await cancelSlice(orderId, a!);

    // Slice A owes 5,000: 3,000 through pawaPay, 2,000 funded by BeautyBOX.
    const owed = (await obligationsOf(orderId)).filter((o) => o.source !== "GOODWILL");
    expect(owed.map((o) => [o.source, o.amountRwf, o.platformFundedRwf])).toEqual([
      ["PARTIAL_CANCEL", 5_000n, 0n],
      ["SHORTFALL_PLATFORM", 2_000n, 2_000n],
    ]);
    const caseId = owed[0]!.caseId;
    expect(owed[1]!.caseId).toBe(caseId);
    expect(await caseOf(caseId)).toMatchObject({ state: "OPEN" });

    // The 3,000 refund, once verified, covers what the receipt can pay: the case closes.
    const refundId = await approvedRefund(orderId, receiptId!, 3_000, "Shop A cancelled");
    expect(await db().refund.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ caseId });
    await settle(refundId);
    expect(await caseOf(caseId)).toMatchObject({ state: "CLOSED" });
  });

  it("goodwill in flight counts as paid: the shortfall is sized at once and the case closes later", async () => {
    setAdaptersForTests({ payments: new SettlesRefunds() });

    // Goodwill 10,000 approved, not yet paid, on an OPEN staff-request case.
    const part = await twoShops();
    const goodwill = await approvedRefund(part.orderId, part.receiptId!, 10_000);
    const goodwillCase = (await db().refund.findUniqueOrThrow({ where: { id: goodwill } })).caseId;
    await cancelSlice(part.orderId, part.vendorOrderIds[0]!);
    const owed = (await obligationsOf(part.orderId)).filter((o) => o.source !== "GOODWILL");
    // No deferral: the obligation lands on that case with its 2,000 shortfall at once.
    expect(owed.map((o) => [o.caseId, o.source, o.amountRwf, o.platformFundedRwf])).toEqual([
      [goodwillCase, "PARTIAL_CANCEL", 5_000n, 0n],
      [goodwillCase, "SHORTFALL_PLATFORM", 2_000n, 2_000n],
    ]);
    await settle(goodwill);
    // The goodwill paid nothing of the slice: 3,000 is still owed through pawaPay.
    expect(await caseOf(goodwillCase)).toMatchObject({ state: "OPEN" });
    const sliceRefund = await approvedRefund(part.orderId, part.receiptId!, 3_000, "Shop A cancelled");
    await settle(sliceRefund);
    expect(await caseOf(goodwillCase)).toMatchObject({ state: "CLOSED" });

    // Goodwill of the whole 13,000 in flight: the slice is all shortfall, and the case closes
    // as soon as the goodwill succeeds, with no other refund.
    const whole = await twoShops();
    const all = await approvedRefund(whole.orderId, whole.receiptId!, 13_000);
    const allCase = (await db().refund.findUniqueOrThrow({ where: { id: all } })).caseId;
    await cancelSlice(whole.orderId, whole.vendorOrderIds[0]!);
    expect((await obligationsOf(whole.orderId)).filter((o) => o.source === "SHORTFALL_PLATFORM").map((o) => [o.amountRwf, o.platformFundedRwf])).toEqual([[5_000n, 5_000n]]);
    expect(await caseOf(allCase)).toMatchObject({ state: "OPEN" });
    await settle(all);
    expect(await caseOf(allCase)).toMatchObject({ state: "CLOSED" });
    expect(await db().refund.count({ where: { caseId: allCase } })).toBe(1);
  });

  it("replay with the same idempotency key returns the same result", async () => {
    const { orderId, vendorOrderIds: [a] } = await twoShops();
    const order = await orderOf(orderId);
    const input = { orderId, vendorOrderId: a!, expectedVersion: order.version, reason: "The shop ran out" };
    const k = key();
    const first = await cancelVendorOrder(actor, input, k, null);
    const second = await cancelVendorOrder(actor, input, k, null);
    expect(second).toEqual(first);
    expect((await orderOf(orderId)).version).toBe(order.version + 1);
    expect(await obligationsOf(orderId)).toHaveLength(1);
    expect(await db().auditEvent.count({ where: { entityId: a, action: "VENDOR_ORDER_CANCELLED" } })).toBe(1);
    // The same key for a different request is refused.
    await expectDomainError(cancelVendorOrder(actor, { ...input, reason: "Other" }, k, null), "IDEMPOTENCY_CONFLICT");
  });

  it("concurrent cancel and hand-over", async () => {
    // A mixed order: BeautyBOX's own items and one shop's. The rider already collected the shop's
    // items (HAND_OVER needs that, M3b-1), so the slice still open to a cancel is BeautyBOX's own.
    const { orderId } = await seedThirdPartyOrder({
      sellers: [
        { subtotalRwf: 5_000n, lines: [{ quantity: 1, unitPriceRwf: 5_000n }], legDeliveryRwf: 1_500n, firstParty: true },
        { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n },
      ],
      state: "PREPARING",
      allocations: "COMMITTED",
    });
    const slices = await db().vendorOrder.findMany({ where: { orderId } });
    const own = slices.find((s) => s.sellerType === "FIRST_PARTY")!.id;
    const shop = slices.find((s) => s.sellerType === "THIRD_PARTY")!.id;
    await planStops(orderId);
    await collectFromShop(orderId, shop);
    expect(await sliceOf(shop)).toMatchObject({ state: "PICKED_UP" });
    await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider", riderReference: "RIDER-7" });
    const order = await orderOf(orderId);

    const results = await Promise.allSettled([
      applyOrderCommand(ops, orderId, { action: "HAND_OVER", expectedVersion: order.version, reason: "Collected", riderReference: "RIDER-7", occurredAt: new Date().toISOString() }, key(), null),
      cancelVendorOrder(actor, { orderId, vendorOrderId: own, expectedVersion: order.version, reason: "The item was damaged on the shelf" }, key(), null),
    ]);

    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ code: "VERSION_CONFLICT" });
    const after = await orderOf(orderId);
    if (results[0]!.status === "fulfilled") {
      expect(after.state).toBe("DISPATCHED");
      expect(await sliceOf(own)).toMatchObject({ state: "IN_TRANSIT" });
      expect(await sliceOf(shop)).toMatchObject({ state: "IN_TRANSIT" });
      expect(await obligationsOf(orderId)).toHaveLength(0);
      expect(await db().inventoryMovement.count({ where: { orderId, type: "SHIP" } })).toBe(2);
    } else {
      expect(after.state).toBe("PREPARING");
      expect(await sliceOf(own)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
      expect(await sliceOf(shop)).toMatchObject({ state: "PICKED_UP" });
      expect(await db().inventoryMovement.count({ where: { orderId, type: "SHIP" } })).toBe(0);
    }
  });
});

describe("resolveStockHold", () => {
  it("stock hold resolves when survivors allocate", async () => {
    const { orderId, receiptId, caseId, vendorOrderIds: [a, b] } = await stockHeldOrder();
    // Shop B's stock is the sellable stock (stock is read at the active location only).
    const lotB = await lotOfSlice(b!);
    await setMarketplaceForTests(false, { activeLocationId: lotB.locationId });

    const result = await resolveHold(orderId, [a!]);

    expect(result).toMatchObject({ state: "PAID", allocated: true, orderCancelled: false });
    expect(result.cancelled).toEqual([{ vendorOrderId: a, state: "CANCELLED_BEFORE_PICKUP", deliveryDropRwf: 1_000, obligationRwf: 5_000, orderCancelled: false, needsShopperChoice: false }]);
    expect(await orderOf(orderId)).toMatchObject({ state: "PAID", holdReason: null, effectiveDeliveryRwf: 2_000n });
    // Only the surviving shop's line is allocated, and it is committed in full.
    const allocations = await db().allocation.findMany({ where: { orderLine: { orderId } } });
    expect(allocations).toHaveLength(1);
    expect(allocations[0]).toMatchObject({ lotId: lotB.id, quantity: 1, state: "COMMITTED" });
    // The obligation goes on the case the stock hold opened: one case per receipt.
    const obligations = await obligationsOf(orderId);
    expect(obligations.map((o) => [o.caseId, o.source, o.amountRwf])).toEqual([[caseId, "PARTIAL_CANCEL", 5_000n]]);
    expect(await db().refundCase.count({ where: { receiptId: receiptId! } })).toBe(1);
  });

  it("several slices cancelled while survivors remain", async () => {
    // Shops A 4,000 (leg 1,500), B 6,000 (leg 2,000), C 3,000 (leg 1,000): delivery 2,000 + 2 x 1,000
    // = 4,000, total 17,000. Cancelling A and B leaves C's 1,000 leg.
    const seeded = await seedThirdPartyOrder({
      state: "ON_HOLD",
      sellers: [
        { subtotalRwf: 4_000n, lines: [{ quantity: 2, unitPriceRwf: 2_000n }], legDeliveryRwf: 1_500n },
        { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n },
        { subtotalRwf: 3_000n, lines: [{ quantity: 1, unitPriceRwf: 3_000n }], legDeliveryRwf: 1_000n },
      ],
    });
    const { orderId } = seeded;
    await db().order.update({ where: { id: orderId }, data: { holdReason: "STOCK_UNAVAILABLE" } });
    const slices = await Promise.all(seeded.vendorOrderIds.map(sliceOf));
    const bySubtotal = (rwf: bigint) => slices.find((s) => s.subtotalRwf === rwf)!.id;
    const [a, b, c] = [bySubtotal(4_000n), bySubtotal(6_000n), bySubtotal(3_000n)];
    const before = await orderOf(orderId);
    expect(before).toMatchObject({ effectiveDeliveryRwf: 4_000n, totalRwf: 17_000n });
    await setMarketplaceForTests(false, { activeLocationId: (await lotOfSlice(c)).locationId });

    const result = await resolveHold(orderId, [b, a]);

    expect(result).toMatchObject({ state: "PAID", allocated: true, orderCancelled: false, needsShopperChoice: true });
    expect(result.cancelled.map((r) => r.vendorOrderId)).toEqual([a, b].sort());
    expect(result.cancelled.every((r) => r.needsShopperChoice && !r.orderCancelled)).toBe(true);
    expect(await orderOf(orderId)).toMatchObject({ state: "PAID", effectiveDeliveryRwf: 1_000n, totalRwf: 17_000n });
    // A and B owe their subtotals (10,000) plus the 3,000 delivery drop; C's 4,000 stays paid for.
    const obligations = await obligationsOf(orderId);
    expect(obligations.every((o) => o.source === "PARTIAL_CANCEL")).toBe(true);
    expect(obligations.reduce((n, o) => n + o.amountRwf, 0n)).toBe(13_000n);
    expect(new Set(obligations.map((o) => o.vendorOrderId))).toEqual(new Set([a, b]));
    // One shopper-choice evaluation for the whole command, naming both slices.
    const choices = await db().auditEvent.findMany({ where: { entityId: orderId, action: "PARTIAL_CANCEL_NEEDS_CHOICE" } });
    expect(choices).toHaveLength(1);
    expect(choices[0]!.afterSummary).toMatchObject({ vendorOrderIds: [a, b].sort(), cancelledRwf: 10_000, remainingSubtotalRwf: 3_000, effectiveDeliveryRwf: 1_000 });
    // Only C's line is allocated.
    const allocations = await db().allocation.findMany({ where: { orderLine: { orderId } } });
    expect(allocations).toMatchObject([{ state: "COMMITTED", quantity: 1 }]);
  });

  it("a cancelled first-party slice stays cancelled when the hold resolves", async () => {
    // BeautyBOX's own slice is short; the shop's slice survives and allocates.
    const seeded = await seedThirdPartyOrder({
      state: "ON_HOLD",
      sellers: [
        { firstParty: true, subtotalRwf: 4_000n, lines: [{ quantity: 2, unitPriceRwf: 2_000n }], legDeliveryRwf: 1_500n },
        { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n },
      ],
    });
    const { orderId, vendorOrderIds: [own, shop] } = seeded;
    await db().order.update({ where: { id: orderId }, data: { holdReason: "STOCK_UNAVAILABLE" } });
    expect(await sliceOf(own!)).toMatchObject({ sellerType: "FIRST_PARTY", state: "ON_HOLD" });
    await setMarketplaceForTests(false, { activeLocationId: (await lotOfSlice(shop!)).locationId });

    const result = await resolveHold(orderId, [own!]);

    expect(result).toMatchObject({ state: "PAID", allocated: true, orderCancelled: false });
    expect(await orderOf(orderId)).toMatchObject({ state: "PAID", holdReason: null });
    // The order moved to PAID, which maps a first-party slice to ACCEPTED: the cancelled one stays cancelled.
    expect(await sliceOf(own!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
    expect(await sliceOf(shop!)).toMatchObject({ sellerType: "THIRD_PARTY" });
    expect((await obligationsOf(orderId)).map((o) => [o.vendorOrderId, o.amountRwf])).toEqual([[own, 5_000n]]);
  });

  it("stays on hold when they do not", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await stockHeldOrder();
    // Shop B's dispatch location is closed, so none of its stock is sellable (stock is read at each
    // shop's own active, approved location, DR-183).
    await db().dispatchLocation.update({ where: { id: (await lotOfSlice(b!)).locationId }, data: { isActive: false } });
    const before = await orderOf(orderId);

    const result = await resolveHold(orderId, [a!]);

    expect(result).toMatchObject({ state: "ON_HOLD", allocated: false, orderCancelled: false });
    const after = await orderOf(orderId);
    expect(after).toMatchObject({ state: "ON_HOLD", holdReason: "STOCK_UNAVAILABLE", effectiveDeliveryRwf: 2_000n });
    expect(after.version).toBeGreaterThan(before.version);
    expect(await sliceOf(a!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
    expect(await db().allocation.count({ where: { orderLine: { orderId } } })).toBe(0);
    expect((await obligationsOf(orderId)).map((o) => o.amountRwf)).toEqual([5_000n]);
  });

  it("cancelling every slice cancels the order", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await stockHeldOrder();
    const result = await resolveHold(orderId, [b!, a!]);
    expect(result).toMatchObject({ state: "CANCELLED", allocated: false, orderCancelled: true });
    expect(await orderOf(orderId)).toMatchObject({ state: "CANCELLED", effectiveDeliveryRwf: 0n });
    const obligations = await obligationsOf(orderId);
    expect(obligations.reduce((n, o) => n + o.amountRwf, 0n)).toBe(13_000n);
    expect(obligations.every((o) => o.source === "PARTIAL_CANCEL")).toBe(true);
  });

  it("refuses an order that is not on a stock hold", async () => {
    const { orderId, vendorOrderIds: [a] } = await twoShops();
    await expectDomainError(resolveHold(orderId, [a!]), "ACTION_NOT_ALLOWED");
    const manual = await twoShops({ state: "ON_HOLD" });
    await expectDomainError(resolveHold(manual.orderId, [manual.vendorOrderIds[0]!]), "ACTION_NOT_ALLOWED");
    expect(await sliceOf(a!)).toMatchObject({ state: "PAID_PENDING_ACCEPT" });
  });

  it("needs the cancel capability", async () => {
    const { orderId, vendorOrderIds: [a] } = await stockHeldOrder();
    const support = await staffIdentity("SUPPORT");
    const order = await orderOf(orderId);
    await expectDomainError(
      resolveStockHold(support, { orderId, expectedVersion: order.version, cancelVendorOrderIds: [a!], reason: "No stock" }, key(), null),
      "FORBIDDEN",
    );
  });

  it("replay with the same idempotency key returns the same result", async () => {
    const { orderId, vendorOrderIds: [a] } = await stockHeldOrder();
    const order = await orderOf(orderId);
    const input = { orderId, expectedVersion: order.version, cancelVendorOrderIds: [a!], reason: "Shop A has no stock" };
    const k = `test-${randomUUID()}`;
    const first = await resolveStockHold(ops, input, k, null);
    const second = await resolveStockHold(ops, input, k, null);
    expect(second).toEqual(first);
    expect(await obligationsOf(orderId)).toHaveLength(1);
    expect(await db().auditEvent.count({ where: { entityId: orderId, action: "ORDER_STOCK_HOLD_RESOLVED" } })).toBe(1);
  });
});

describe("final fix wave: order commands around cancelled slices, timeouts and lock order", () => {
  const sqlOf = async (fn: () => Promise<unknown>) => {
    const { queries, error } = await captureSql(fn);
    expect(error).toBeUndefined();
    return queries.map((q) => q.query);
  };
  const firstIndex = (queries: string[], pattern: RegExp) => queries.findIndex((q) => pattern.test(q));

  it("M4: the surviving shop's items can be prepared and handed over after another shop's slice was cancelled", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await twoShops({ state: "PAID", allocations: "COMMITTED" });
    await cancelSlice(orderId, a!);
    // The surviving shop accepts, and the rider collects its items: HAND_OVER needs that (M3b-1).
    await planStops(orderId);
    expect(await db().fulfillmentStop.findMany({ where: { orderId }, select: { vendorOrderId: true, state: true } })).toEqual([{ vendorOrderId: b, state: "PENDING_PACK" }]);
    await command(orderId, { action: "START_PREPARATION", reason: "Packed" });
    await collectFromShop(orderId, b!);
    await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider", riderReference: "RIDER-7" });
    await command(orderId, { action: "HAND_OVER", reason: "Collected", riderReference: "RIDER-7", occurredAt: new Date().toISOString() });
    expect(await orderOf(orderId)).toMatchObject({ state: "DISPATCHED" });
    expect(await sliceOf(b!)).toMatchObject({ state: "IN_TRANSIT" });
    // Only the surviving shop's units left the shelf.
    expect(await db().inventoryMovement.count({ where: { orderId, type: "SHIP" } })).toBe(1);
    expect(await db().inventoryMovement.count({ where: { lotId: (await lotOfSlice(b!)).id, type: "SHIP" } })).toBe(1);
  });

  it("M4: a line still short of stock on a live slice keeps blocking dispatch", async () => {
    const { orderId, vendorOrderIds: [a] } = await twoShops({ state: "PAID" });
    await cancelSlice(orderId, a!).catch(() => undefined);
    await expectDomainError(command(orderId, { action: "START_PREPARATION", reason: "Packed" }), "ACTION_NOT_ALLOWED");
  });

  it("A2: confirming delivery sets the command lock and statement timeouts", async () => {
    const { orderId } = await twoShops({ state: "DISPATCHED" });
    const queries = await sqlOf(() => command(orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: new Date().toISOString(), confirmationReference: "Signed" }));
    const lockTimeout = firstIndex(queries, /SET LOCAL lock_timeout/);
    expect(lockTimeout).toBeGreaterThanOrEqual(0);
    expect(firstIndex(queries, /SET LOCAL statement_timeout/)).toBeGreaterThanOrEqual(0);
    // Set before the sellers are locked for the earnings.
    expect(lockTimeout).toBeLessThan(firstIndex(queries, /FROM commerce\.sellers .*FOR UPDATE/));
  });

  it("C3: a full cancel touches the fulfillment before the payment, and locks the receipt before the refund case", async () => {
    const { orderId, vendorOrderIds: [a] } = await twoShops({ state: "PAID", allocations: "COMMITTED" });
    await cancelSlice(orderId, a!);
    const queries = await sqlOf(() => command(orderId, { action: "CANCEL", reason: "The customer cancelled" }));
    const fulfillment = firstIndex(queries, /UPDATE "?commerce"?\."?fulfillments"?/);
    const attempts = firstIndex(queries, /FROM commerce\.payment_attempts .*FOR UPDATE/);
    const receiptLock = firstIndex(queries, /FROM commerce\.payment_receipts .*FOR UPDATE/);
    const firstCase = firstIndex(queries, /"?commerce"?\."?refund_cases"?/);
    expect(fulfillment).toBeGreaterThanOrEqual(0);
    expect(fulfillment, "fulfillments before payment_attempts").toBeLessThan(attempts);
    expect(receiptLock, "receipt locked before the first refund case read").toBeGreaterThanOrEqual(0);
    expect(receiptLock).toBeLessThan(firstCase);
    expect(fulfillment).toBeLessThan(receiptLock);
    expect(await orderOf(orderId)).toMatchObject({ state: "CANCELLED" });
  });

  it("C3: a refund decision locks the refund case between the receipt and the refund", async () => {
    const { orderId } = await twoShops({ state: "PAID" });
    const receipt = await db().paymentReceipt.findFirstOrThrow({ where: { orderId } });
    const finance = await staffIdentity("FINANCE");
    const requested = await requestRefund(finance, { orderId, receiptId: receipt.id, amountRwf: 1_000, reason: "Goodwill" }, key(), null);
    const queries = await sqlOf(() => decideRefund(finance, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason: "ok" }, key(), null));
    const receiptLock = firstIndex(queries, /FROM commerce\.payment_receipts .*FOR UPDATE/);
    const caseLock = firstIndex(queries, /FROM commerce\.refund_cases .*FOR UPDATE/);
    const refundLock = firstIndex(queries, /FROM commerce\.refunds .*FOR UPDATE/);
    expect(caseLock, queries.filter((q) => /FOR UPDATE/.test(q)).join("\n")).toBeGreaterThan(receiptLock);
    expect(caseLock).toBeLessThan(refundLock);
  });
});

describe("final fix wave: a slice cancel authorizes the actor first (C1)", () => {
  it("an actor who may not cancel is refused before the version is checked or the order is locked", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await twoShops();
    const memberB = await membershipOf(b!);
    const order = await orderOf(orderId);
    const stale = { orderId, vendorOrderId: a!, expectedVersion: order.version - 1, reason: "The shop ran out" };
    // A stale version from someone with no right to cancel is still a refusal of the person, not a conflict.
    await expectDomainError(cancelVendorOrder({ type: "VENDOR", id: memberB.id }, stale, key(), null), "FORBIDDEN");
    const finance = await staffIdentity("FINANCE");
    await expectDomainError(cancelVendorOrder({ type: "STAFF", id: finance.staffId }, stale, key(), null), "FORBIDDEN");
    // The refusal claims no idempotency key and takes no order lock.
    const { queries } = await captureSql(() => cancelVendorOrder({ type: "VENDOR", id: memberB.id }, stale, key(), null));
    expect(queries.filter((q) => /idempotency_records|FROM commerce\.orders .*FOR UPDATE/.test(q.query))).toEqual([]);
  });

  it("a replay by an actor who is no longer allowed is refused", async () => {
    const { orderId, vendorOrderIds: [a] } = await twoShops();
    const memberA = await membershipOf(a!);
    const vendor: Actor = { type: "VENDOR", id: memberA.id };
    const order = await orderOf(orderId);
    const value = { orderId, vendorOrderId: a!, expectedVersion: order.version, reason: "The shop ran out" };
    const k = key();
    expect(await cancelVendorOrder(vendor, value, k, null)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
    await db().sellerMembership.update({ where: { id: memberA.id }, data: { isActive: false } });
    await expectDomainError(cancelVendorOrder(vendor, value, k, null), "FORBIDDEN");

    // The same for staff who lost orders.cancel.
    const two = await twoShops();
    const staff = await staffIdentity("OPERATIONS");
    const staffActor: Actor = { type: "STAFF", id: staff.staffId };
    const twoOrder = await orderOf(two.orderId);
    const staffValue = { orderId: two.orderId, vendorOrderId: two.vendorOrderIds[0]!, expectedVersion: twoOrder.version, reason: "The shop ran out" };
    const sk = key();
    await cancelVendorOrder(staffActor, staffValue, sk, null);
    await db().staffMember.update({ where: { id: staff.staffId }, data: { isActive: false } });
    await expectDomainError(cancelVendorOrder(staffActor, staffValue, sk, null), "FORBIDDEN");
  });
});
