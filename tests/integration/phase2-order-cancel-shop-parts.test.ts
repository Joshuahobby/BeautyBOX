import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { acceptVendorOrder, ensureStopsForOrder, markVendorOrderReady } from "@/modules/fulfillment/stops";
import { cancelVendorOrder } from "@/modules/orders/slice-commands";
import { ORDER_CANCELLED_REASON, VENDOR_ORDER_ENDED_WITH_ORDER } from "@/modules/orders/vendor-orders";
import { getVendorOrder, listVendorOrders } from "@/modules/orders/vendor-views";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import type { StaffIdentity } from "@/modules/staff/identity";
import { readCloseFacts } from "@/modules/vendors/close-shop";
import type { VendorContext } from "@/modules/vendors/identity";
import { countWaitingVendorOrders } from "@/modules/vendors/orders";
import { now } from "@/modules/shared/clock";
import { db, transaction } from "@/server/db";
import { expectDomainError, key, resetDatabase, seedShop } from "./harness";
import { seedThirdPartyOrder, staffIdentity, type ThirdPartySellerSeed } from "./vendor-helpers";

// DR-221: when staff cancel a whole order, each marketplace shop's open part of it ends with the order
// (endShopSlicesWithOrder), so the shop stops seeing it as waiting or open. Real PostgreSQL and domain
// code; the orders are synthetic fixtures (the marketplace stays off).

let ops: StaffIdentity;

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  ops = await staffIdentity("OPERATIONS");
});

const SHOP_A: ThirdPartySellerSeed = { subtotalRwf: 4_000n, lines: [{ quantity: 2, unitPriceRwf: 2_000n }], legDeliveryRwf: 1_500n };
const SHOP_B: ThirdPartySellerSeed = { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n };
const SHOP_C: ThirdPartySellerSeed = { subtotalRwf: 3_000n, lines: [{ quantity: 3, unitPriceRwf: 1_000n }], legDeliveryRwf: 1_800n };
const OWN: ThirdPartySellerSeed = { subtotalRwf: 5_000n, lines: [{ quantity: 1, unitPriceRwf: 5_000n }], legDeliveryRwf: 1_500n, firstParty: true };

// The reason staff type can name the shopper. The shop must never read it.
const STAFF_REASON = "Aline Uwase phoned 0788 000 111 and asked to cancel";

const orderOf = (orderId: string) => db().order.findUniqueOrThrow({ where: { id: orderId } });
const sliceOf = (id: string) => db().vendorOrder.findUniqueOrThrow({ where: { id } });
const endedEvents = () => db().auditEvent.findMany({ where: { action: VENDOR_ORDER_ENDED_WITH_ORDER }, orderBy: { entityId: "asc" } });
const obligationsOf = (orderId: string) => db().refundObligation.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
const lotsOfShop = async (sellerId: string) =>
  (await db().inventoryLot.findMany({ where: { variant: { product: { sellerId } } }, orderBy: { id: "asc" } })).map((l) => [l.quantityOnHand, l.reservedQty, l.committedQty]);
const blocking = async (sellerId: string) => (await readCloseFacts(db(), await db().seller.findUniqueOrThrow({ where: { id: sellerId } }), now())).activeOrders;

/** The signed-in owner of a shop, as the vendor routes resolve it. */
async function vendorOf(sellerId: string): Promise<VendorContext> {
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId }, include: { seller: true } });
  return {
    authUserId: member.authUserId, email: member.email, membershipId: member.id, sellerId: member.sellerId, role: member.role,
    mfaState: member.mfaState, sellerStatus: member.seller.status, sellerSlug: member.seller.slug, sessionId: randomUUID(),
    credentialEpoch: member.credentialEpoch, aal: "aal2", amrMethods: ["password", "totp"], passwordVerifiedAt: null, totpVerifiedAt: null,
    firstFactor: "password", oauthVerifiedAt: null, providers: ["email"], ipHash: "test", userAgentHash: "test",
  };
}

/** The first rider trip and one stop per live slice, as payment success plans them. */
async function planStops(orderId: string) {
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await lockOrderAggregate(tx, orderId);
    const fulfillment = await ensurePrimaryFulfillment(tx, orderId);
    await ensureStopsForOrder(tx, orderId, fulfillment.id);
  });
}

async function accept(orderId: string, vendorOrderId: string, sellerId: string) {
  return acceptVendorOrder(await vendorOf(sellerId), { orderId, vendorOrderId, expectedOrderVersion: (await orderOf(orderId)).version }, key(), null);
}

async function ready(orderId: string, vendorOrderId: string, sellerId: string) {
  return markVendorOrderReady(await vendorOf(sellerId), { orderId, vendorOrderId, expectedOrderVersion: (await orderOf(orderId)).version }, key(), null);
}

async function cancelWholeOrder(orderId: string, idempotencyKey: string = key()) {
  const { version } = await orderOf(orderId);
  return applyOrderCommand(ops, orderId, { action: "CANCEL", expectedVersion: version, reason: STAFF_REASON } as OrderCommand, idempotencyKey, null);
}

describe("a whole-order cancel and the shops' parts", () => {
  it("ends a part that waits for the shop, one the shop accepted and one that is packed, and each shop sees its part as cancelled", async () => {
    const { orderId, vendorOrderIds: [a, b, c], sellerIds: [shopA, shopB, shopC] } = await seedThirdPartyOrder({
      sellers: [SHOP_A, SHOP_B, SHOP_C], state: "PAID", allocations: "COMMITTED",
    });
    await planStops(orderId);
    await accept(orderId, b!, shopB!);
    await accept(orderId, c!, shopC!);
    await ready(orderId, c!, shopC!);
    const before = await Promise.all([sliceOf(a!), sliceOf(b!), sliceOf(c!)]);
    expect(before.map((s) => s.state)).toEqual(["PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP"]);
    // The shops see their part as waiting or open, and none of them can close while it is.
    expect(await countWaitingVendorOrders({ sellerId: shopA! })).toBe(1);
    expect((await listVendorOrders({ sellerId: shopB! }, { state: "ACCEPTED" })).items).toHaveLength(1);
    expect((await listVendorOrders({ sellerId: shopC! }, { state: "READY_FOR_PICKUP" })).items).toHaveLength(1);
    expect(await Promise.all([blocking(shopA!), blocking(shopB!), blocking(shopC!)])).toEqual([1, 1, 1]);

    await cancelWholeOrder(orderId);

    const order = await orderOf(orderId);
    expect(order).toMatchObject({ state: "CANCELLED", cancellationReason: STAFF_REASON });
    for (const [index, id] of [a!, b!, c!].entries()) {
      const slice = await sliceOf(id);
      expect(slice).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: ORDER_CANCELLED_REASON, version: before[index]!.version + 1 });
      expect(slice.cancelledAt).not.toBeNull();
    }
    // What each shop now reads: nothing waits, nothing is open, the part is in the cancelled list.
    expect(await countWaitingVendorOrders({ sellerId: shopA! })).toBe(0);
    for (const [sellerId, id] of [[shopA!, a!], [shopB!, b!], [shopC!, c!]] as const) {
      const list = await listVendorOrders({ sellerId });
      expect(list.items.map((item) => [item.vendorOrderId, item.state])).toEqual([[id, "CANCELLED_BEFORE_PICKUP"]]);
      expect(list.items[0]!.cancelledAt).not.toBeNull();
      expect((await listVendorOrders({ sellerId }, { state: "CANCELLED_BEFORE_PICKUP" })).items).toHaveLength(1);
      for (const open of ["PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP"] as const) {
        expect((await listVendorOrders({ sellerId }, { state: open })).items).toEqual([]);
      }
      const detail = await getVendorOrder({ sellerId }, id);
      // The fixed sentence, never what staff typed about the shopper.
      expect(detail).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: ORDER_CANCELLED_REASON });
      expect(JSON.stringify(detail)).not.toContain("Aline");
      expect(JSON.stringify(detail)).not.toContain("0788");
    }
    expect(await Promise.all([blocking(shopA!), blocking(shopB!), blocking(shopC!)])).toEqual([0, 0, 0]);

    // One audit event per part, by the member of staff who cancelled, with the state the part had.
    const events = await endedEvents();
    expect(events).toHaveLength(3);
    const stateBefore = new Map(before.map((s) => [s.id, s.state]));
    for (const event of events) {
      expect(event).toMatchObject({ entityType: "vendor_order", actorType: "STAFF", actorId: ops.staffId, reason: ORDER_CANCELLED_REASON });
      expect(event.beforeSummary).toMatchObject({ orderId, state: stateBefore.get(event.entityId) });
      expect(event.afterSummary).toMatchObject({ orderId, state: "CANCELLED_BEFORE_PICKUP", orderState: "CANCELLED" });
    }
    expect(events.map((e) => e.entityId).sort()).toEqual([a!, b!, c!].sort());

    // The order's own cancellation did the stock and the money, once: one refund case for the whole payment, nothing per part.
    expect(await lotsOfShop(shopA!)).toEqual([[2, 0, 0]]);
    expect(await lotsOfShop(shopB!)).toEqual([[1, 0, 0]]);
    expect(await lotsOfShop(shopC!)).toEqual([[3, 0, 0]]);
    expect(await obligationsOf(orderId)).toEqual([]);
    expect((await db().refundCase.findMany({ where: { orderId } })).map((c) => [c.source, c.state])).toEqual([["CANCELLATION", "OPEN"]]);
    expect(await db().fulfillmentStop.count({ where: { orderId, state: { not: "CANCELLED" } } })).toBe(0);

    // The shop's buttons were refused before this change too, and still are.
    await expectDomainError(
      acceptVendorOrder(await vendorOf(shopA!), { orderId, vendorOrderId: a!, expectedOrderVersion: order.version }, key(), null),
      "ACTION_NOT_ALLOWED",
    );
  });

  it("ends a part that was on hold with the order", async () => {
    const { orderId, vendorOrderIds: [a], sellerIds: [shopA] } = await seedThirdPartyOrder({ sellers: [SHOP_A], state: "ON_HOLD", allocations: "COMMITTED" });
    expect((await sliceOf(a!)).state).toBe("ON_HOLD");

    await cancelWholeOrder(orderId);

    expect(await sliceOf(a!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: ORDER_CANCELLED_REASON });
    expect((await endedEvents()).map((e) => [e.entityId, (e.beforeSummary as { state: string }).state])).toEqual([[a!, "ON_HOLD"]]);
    expect((await listVendorOrders({ sellerId: shopA! })).items.map((item) => item.state)).toEqual(["CANCELLED_BEFORE_PICKUP"]);
  });

  it("leaves a part nobody paid for as it is, so the shop still sees nothing of that order", async () => {
    const { orderId, vendorOrderIds: [a], sellerIds: [shopA] } = await seedThirdPartyOrder({ sellers: [SHOP_A], state: "AWAITING_PAYMENT", paid: false });
    const before = await sliceOf(a!);
    expect(before.state).toBe("AWAITING_PAYMENT");

    await cancelWholeOrder(orderId);

    expect((await orderOf(orderId)).state).toBe("CANCELLED");
    expect(await sliceOf(a!)).toMatchObject({ state: "AWAITING_PAYMENT", cancelledAt: null, cancellationReason: null, version: before.version });
    expect(await endedEvents()).toEqual([]);
    expect((await listVendorOrders({ sellerId: shopA! })).items).toEqual([]);
    expect(await countWaitingVendorOrders({ sellerId: shopA! })).toBe(0);
  });

  it("leaves a part that was cancelled earlier with its own reason and its own refund", async () => {
    const { orderId, vendorOrderIds: [a, b] } = await seedThirdPartyOrder({ sellers: [SHOP_A, SHOP_B], state: "PAID", allocations: "COMMITTED" });
    await cancelVendorOrder({ type: "STAFF", id: ops.staffId }, { orderId, vendorOrderId: a!, expectedVersion: (await orderOf(orderId)).version, reason: "The shop ran out" }, key(), null);
    const earlier = await sliceOf(a!);
    expect(earlier).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: "The shop ran out" });
    const [first] = await obligationsOf(orderId);

    await cancelWholeOrder(orderId);

    expect(await sliceOf(a!)).toMatchObject({ cancellationReason: "The shop ran out", version: earlier.version, cancelledAt: earlier.cancelledAt });
    expect(await sliceOf(b!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: ORDER_CANCELLED_REASON });
    expect((await endedEvents()).map((e) => e.entityId)).toEqual([b!]);
    // The earlier refund stands unchanged; the whole-order cancel adds only what was still unowed.
    const obligations = await obligationsOf(orderId);
    expect(obligations[0]).toEqual(first);
    expect(obligations.map((o) => [o.source, o.vendorOrderId])).toEqual([["PARTIAL_CANCEL", a!], ["FULL_CANCEL", null]]);
    expect(obligations.reduce((sum, o) => sum + o.amountRwf, 0n)).toBe((await orderOf(orderId)).totalRwf);
  });

  it("leaves BeautyBOX's own part to follow the order as before", async () => {
    const { orderId, vendorOrderIds: [own, a] } = await seedThirdPartyOrder({ sellers: [OWN, SHOP_A], state: "PAID", allocations: "COMMITTED" });

    await cancelWholeOrder(orderId);

    expect((await sliceOf(own!)).state).toBe("CANCELLED_BEFORE_PICKUP");
    expect(await sliceOf(a!)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: ORDER_CANCELLED_REASON });
    expect((await endedEvents()).map((e) => e.entityId)).toEqual([a!]);
  });

  it("changes nothing more when the same cancel is sent again", async () => {
    const { orderId, vendorOrderIds: [a] } = await seedThirdPartyOrder({ sellers: [SHOP_A], state: "PAID", allocations: "COMMITTED" });
    const idempotencyKey = key();
    const { version } = await orderOf(orderId);
    const send = () => applyOrderCommand(ops, orderId, { action: "CANCEL", expectedVersion: version, reason: STAFF_REASON } as OrderCommand, idempotencyKey, null);

    await send();
    const first = await sliceOf(a!);
    await send();

    expect(await sliceOf(a!)).toEqual(first);
    expect(await endedEvents()).toHaveLength(1);
    expect(await db().refundCase.count({ where: { orderId } })).toBe(1);
  });
});
