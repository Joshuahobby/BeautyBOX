import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { setAdaptersForTests } from "@/adapters/registry";
import { FakePaymentAdapter } from "@/adapters/payments/fake";
import type { InitiationResult, RefundRequest, RefundStatus } from "@/adapters/payments/types";
import type { Actor } from "@/modules/audit/audit";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { cancelVendorOrder, resolveStockHold } from "@/modules/orders/slice-commands";
import { openRefundCase } from "@/modules/refunds/cases";
import { decideRefund, requestRefund } from "@/modules/refunds/refunds";
import type { StaffIdentity } from "@/modules/staff/identity";
import { seedThirdPartyOrder, setMarketplaceForTests, staffIdentity } from "./vendor-helpers";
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

/** The lot holding a slice's (single) line. */
async function lotOfSlice(vendorOrderId: string) {
  const slice = await sliceOf(vendorOrderId);
  const line = await db().orderLine.findFirstOrThrow({ where: { orderId: slice.orderId, variant: { product: { sellerId: slice.sellerId } } } });
  return db().inventoryLot.findFirstOrThrow({ where: { variantId: line.variantId } });
}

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

  it("RELEASE only for active reservation", async () => {
    const { orderId, receiptId, vendorOrderIds: [a, b] } = await twoShops({ state: "AWAITING_PAYMENT", paid: false, allocations: "RESERVED" });
    expect(receiptId).toBeNull();
    const lotA = await lotOfSlice(a!);
    const lotB = await lotOfSlice(b!);
    expect(lotA.reservedQty).toBe(2);

    const result = await cancelSlice(orderId, a!);

    expect(result).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", deliveryDropRwf: 1_000, obligationRwf: 0, orderCancelled: false });
    expect(await movements(lotA.id, "RELEASE")).toBe(1);
    expect(await db().inventoryMovement.count({ where: { orderId, type: "UNCOMMIT" } })).toBe(0);
    expect(await db().inventoryLot.findUniqueOrThrow({ where: { id: lotA.id } })).toMatchObject({ reservedQty: 0, committedQty: 0 });
    // A reservation is released whole (its lines can be neither removed nor committed in part):
    // every reserved unit moves exactly once, and the payment keeps reconciling.
    expect(await db().reservation.findFirstOrThrow({ where: { orderId } })).toMatchObject({ state: "RELEASED" });
    expect(await movements(lotB.id, "RELEASE")).toBe(1);
    expect(await db().inventoryLot.findUniqueOrThrow({ where: { id: lotB.id } })).toMatchObject({ reservedQty: 0 });
    expect(await db().paymentAttempt.findFirstOrThrow({ where: { orderId } })).toMatchObject({ state: "PENDING" });
    // Nothing collected yet, so nothing is owed.
    expect(await obligationsOf(orderId)).toHaveLength(0);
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
    expect(choice.afterSummary).toMatchObject({ vendorOrderId: b, cancelledRwf: 6_000, originalProductsRwf: 10_000, remainingSubtotalRwf: 4_000, effectiveDeliveryRwf: 1_500 });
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
    const finance = await staffIdentity("FINANCE");
    const requested = await requestRefund(finance, { orderId, receiptId: receiptId!, amountRwf: 13_000, reason: "Goodwill" }, key(), null);
    await decideRefund(finance, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason: "ok" }, key(), null);
    for (let i = 0; i < 8 && (await db().refund.findUniqueOrThrow({ where: { id: requested.id } })).state !== "SUCCEEDED"; i++) {
      await drainJobs();
      advanceSeconds(10);
    }
    expect(await db().refund.findUniqueOrThrow({ where: { id: requested.id } })).toMatchObject({ state: "SUCCEEDED" });
    expect(await db().refundCase.count({ where: { orderId, state: "OPEN" } })).toBe(0);

    const result = await cancelSlice(orderId, a!);

    // The shopper is still owed 5,000; BeautyBOX funds it outside pawaPay.
    expect(result).toMatchObject({ obligationRwf: 5_000, orderCancelled: false });
    const owed = (await obligationsOf(orderId)).filter((o) => o.source !== "GOODWILL");
    expect(owed.map((o) => [o.source, o.amountRwf, o.dedupeKey])).toEqual([
      ["PARTIAL_CANCEL", 5_000n, `partial-cancel:${a}:1`],
      ["SHORTFALL_PLATFORM", 5_000n, `partial-cancel:${a}:1:shortfall`],
    ]);
    const shortfallCase = await db().refundCase.findUniqueOrThrow({ where: { id: owed[0]!.caseId } });
    expect(shortfallCase).toMatchObject({ source: "PARTIAL_CANCEL", receiptId, state: "CLOSED" });
    expect(owed[1]!.caseId).toBe(shortfallCase.id);
    expect(await db().auditEvent.count({ where: { entityType: "refund_obligation", entityId: owed[1]!.id, action: "REFUND_SHORTFALL_RECORDED" } })).toBe(1);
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
    const { orderId, vendorOrderIds: [a] } = await twoShops({ state: "PREPARING", allocations: "COMMITTED" });
    await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider", riderReference: "RIDER-7" });
    const order = await orderOf(orderId);

    const results = await Promise.allSettled([
      applyOrderCommand(ops, orderId, { action: "HAND_OVER", expectedVersion: order.version, reason: "Collected", riderReference: "RIDER-7", occurredAt: new Date().toISOString() }, key(), null),
      cancelVendorOrder(actor, { orderId, vendorOrderId: a!, expectedVersion: order.version, reason: "The shop ran out" }, key(), null),
    ]);

    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ code: "VERSION_CONFLICT" });
    const after = await orderOf(orderId);
    if (results[0]!.status === "fulfilled") {
      expect(after.state).toBe("DISPATCHED");
      expect(await sliceOf(a!)).toMatchObject({ state: "ACCEPTED" });
      expect(await obligationsOf(orderId)).toHaveLength(0);
    } else {
      expect(after.state).toBe("PREPARING");
      expect(await sliceOf(a!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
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

  it("stays on hold when they do not", async () => {
    const { orderId, vendorOrderIds: [a] } = await stockHeldOrder();
    const before = await orderOf(orderId);

    // The active location holds none of shop B's stock.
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
