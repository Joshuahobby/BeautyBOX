import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import * as registry from "@/adapters/registry";
import { encryptField } from "@/server/crypto";
import { db, transaction, type Tx } from "@/server/db";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import {
  MAX_PICKUP_CODE_ATTEMPTS,
  decryptPickupCode,
  formatSpacedPickupCode,
  pickupCodeAriaLabel,
  verifyPickupCodeHash,
} from "@/modules/fulfillment/pickup-code";
import {
  acceptVendorOrder,
  confirmStopPickupByCode,
  ensureStopsForOrder,
  getDispatchBrief,
  markVendorOrderReady,
  opsPickupOverride,
  setFulfillmentHeldAtHub,
  setOrderComplaintPayoutPause,
  splitOverrideFulfillment,
} from "@/modules/fulfillment/stops";
import { postDeliveryEarnings } from "@/modules/ledger/earnings";
import { respondToShopperChoice } from "@/modules/orders/choice";
import { cancelVendorOrder } from "@/modules/orders/slice-commands";
import { vendorOrderReference } from "@/modules/orders/vendor-orders";
import { PAYOUT_HOLD_EVALUATED_ACTION } from "@/modules/payouts/hold";
import { PayoutRefusal, reservePayout } from "@/modules/payouts/payouts";
import { now } from "@/modules/shared/clock";
import { lockOrderAggregate, lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import type { StaffIdentity } from "@/modules/staff/identity";
import type { VendorContext } from "@/modules/vendors/identity";
import { markVendorMfaVerified, resetVendorMfaByAdmin } from "@/modules/vendors/mfa";
import { captureSql, seedThirdPartyOrder, staffIdentity, type ThirdPartySellerSeed } from "./vendor-helpers";
import { advanceSeconds, expectDomainError, key, resetDatabase, seedShop } from "./harness";

// Phase 2 M3b-1 Task 5 (DR-185): pickup stops, the rider pickup code the shop types, the Operations
// override, split trips, the hub hold, the complaint payout pause and the dispatch brief. Real
// PostgreSQL and domain code; the orders are synthetic fixtures (the marketplace stays off).

let ops: StaffIdentity;
let finance: StaffIdentity;
let support: StaffIdentity;

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  ops = await staffIdentity("OPERATIONS");
  finance = await staffIdentity("FINANCE");
  support = await staffIdentity("SUPPORT");
});

afterEach(() => {
  vi.restoreAllMocks();
  registry.setAdaptersForTests({});
});

const SHOP_A: ThirdPartySellerSeed = { subtotalRwf: 4_000n, lines: [{ quantity: 2, unitPriceRwf: 2_000n }], legDeliveryRwf: 1_500n };
const SHOP_B: ThirdPartySellerSeed = { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n };
const SHOP_C: ThirdPartySellerSeed = { subtotalRwf: 3_000n, lines: [{ quantity: 3, unitPriceRwf: 1_000n }], legDeliveryRwf: 1_800n };
const OWN: ThirdPartySellerSeed = { subtotalRwf: 5_000n, lines: [{ quantity: 1, unitPriceRwf: 5_000n }], legDeliveryRwf: 1_500n, firstParty: true };

/** A paid order with committed stock: every third-party slice waits for its shop (PAID_PENDING_ACCEPT). */
const bag = (sellers: ThirdPartySellerSeed[] = [SHOP_A, SHOP_B]) => seedThirdPartyOrder({ sellers, state: "PAID", allocations: "COMMITTED" });

const orderOf = (orderId: string) => db().order.findUniqueOrThrow({ where: { id: orderId } });
const sliceOf = (id: string) => db().vendorOrder.findUniqueOrThrow({ where: { id } });
const stopOf = (vendorOrderId: string) => db().fulfillmentStop.findFirstOrThrow({ where: { vendorOrderId, state: { not: "CANCELLED" } } });
const sellerOf = (id: string) => db().seller.findUniqueOrThrow({ where: { id } });
const auditCount = (action: string, entityId?: string) => db().auditEvent.count({ where: { action, ...(entityId ? { entityId } : {}) } });
const allocationStates = async (orderId: string, sellerId: string) =>
  (await db().allocation.findMany({ where: { orderLine: { orderId, variant: { product: { sellerId } } } } })).map((a) => a.state);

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

/** The first rider trip and one stop per live slice, as payment success plans them (Task 6). */
async function planStops(orderId: string) {
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await lockOrderAggregate(tx, orderId);
    const fulfillment = await ensurePrimaryFulfillment(tx, orderId);
    await ensureStopsForOrder(tx, orderId, fulfillment.id);
    return fulfillment;
  });
}

async function command(orderId: string, cmd: Record<string, unknown>) {
  const { version } = await orderOf(orderId);
  await applyOrderCommand(ops, orderId, { ...cmd, expectedVersion: version } as OrderCommand, key(), null);
}

/** Operations answers an open shopper choice (F1) for the shopper: deliver what is left. */
async function deliverRemaining(orderId: string) {
  const { version } = await orderOf(orderId);
  await respondToShopperChoice(ops, { orderId, expectedVersion: version, choice: "DELIVER_REMAINING" }, key(), null);
}

async function accept(orderId: string, vendorOrderId: string, actor: VendorContext | StaffIdentity) {
  const { version } = await orderOf(orderId);
  return acceptVendorOrder(actor, { orderId, vendorOrderId, expectedOrderVersion: version }, key(), null);
}

async function ready(orderId: string, vendorOrderId: string, actor: VendorContext | StaffIdentity) {
  const { version } = await orderOf(orderId);
  return markVendorOrderReady(actor, { orderId, vendorOrderId, expectedOrderVersion: version }, key(), null);
}

const codeOf = async (vendorOrderId: string) => decryptPickupCode((await stopOf(vendorOrderId)).pickupCodeEncrypted!);
const wrongCodeFor = (code: string) => (code === "0000" ? "0001" : "0000");

async function collect(orderId: string, vendorOrderId: string, sellerId: string) {
  return confirmStopPickupByCode(await vendorOf(sellerId), { orderId, vendorOrderId, code: await codeOf(vendorOrderId) }, key(), null);
}

/** Accepts and packs a slice as its own shop, leaving its stop READY_FOR_PICKUP. */
async function acceptAndPack(orderId: string, vendorOrderId: string, sellerId: string) {
  const vendor = await vendorOf(sellerId);
  await accept(orderId, vendorOrderId, vendor);
  await ready(orderId, vendorOrderId, vendor);
}

describe("ensureStopsForOrder", () => {
  it("plans one numbered stop per live slice, with a pickup code only for third-party shops, and is idempotent", async () => {
    const seeded = await bag([OWN, SHOP_A, SHOP_B]);
    const [ownSlice, sliceA, sliceB] = seeded.vendorOrderIds as [string, string, string];
    const fulfillment = await planStops(seeded.orderId);

    const stops = await db().fulfillmentStop.findMany({ where: { orderId: seeded.orderId }, orderBy: { sequence: "asc" } });
    expect(stops.map((s) => s.sequence)).toEqual([1, 2, 3]);
    expect(stops.every((s) => s.fulfillmentId === fulfillment.id && s.state === "PENDING_PACK" && s.pickupCodeAttempts === 0)).toBe(true);
    expect(new Set(stops.map((s) => s.vendorOrderId))).toEqual(new Set([ownSlice, sliceA, sliceB]));

    // BeautyBOX's own goods need no code ceremony (spec §11.2).
    const own = stops.find((s) => s.vendorOrderId === ownSlice)!;
    expect(own.pickupCodeHash).toBeNull();
    expect(own.pickupCodeEncrypted).toBeNull();

    for (const stop of stops.filter((s) => s.vendorOrderId !== ownSlice)) {
      const code = decryptPickupCode(stop.pickupCodeEncrypted!);
      expect(code).toMatch(/^\d{4}$/);
      expect(verifyPickupCodeHash(stop.id, code, stop.pickupCodeHash!)).toBe(true);
    }

    await planStops(seeded.orderId);
    expect(await db().fulfillmentStop.count({ where: { orderId: seeded.orderId } })).toBe(3);
  });

  it("skips a cancelled slice, replaces a cancelled stop with the next number, and refuses another order's trip", async () => {
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [sliceA, sliceB] = seeded.vendorOrderIds as [string, string];
    await db().vendorOrder.update({ where: { id: sliceB }, data: { state: "CANCELLED_BEFORE_PICKUP", cancelledAt: now() } });
    const fulfillment = await planStops(seeded.orderId);

    const first = await db().fulfillmentStop.findMany({ where: { orderId: seeded.orderId } });
    expect(first.map((s) => s.vendorOrderId)).toEqual([sliceA]);

    await db().fulfillmentStop.update({ where: { id: first[0]!.id }, data: { state: "CANCELLED" } });
    await planStops(seeded.orderId);
    const replacement = await stopOf(sliceA);
    expect(replacement.id).not.toBe(first[0]!.id);
    expect(replacement.sequence).toBe(2);
    expect(replacement.fulfillmentId).toBe(fulfillment.id);
    expect(replacement.pickupCodeHash).not.toBe(first[0]!.pickupCodeHash);

    const other = await bag([SHOP_C]);
    const otherTrip = await planStops(other.orderId);
    await expectDomainError(
      transaction(async (tx) => {
        await setCommandTimeouts(tx);
        await lockOrderAggregate(tx, seeded.orderId);
        await ensureStopsForOrder(tx, seeded.orderId, otherTrip.id);
      }),
      "NOT_FOUND",
    );
  });

  it("refuses to plan stops in a transaction that has not set the command timeouts", async () => {
    const seeded = await bag([SHOP_A]);
    await expect(
      transaction(async (tx) => {
        await lockOrderAggregate(tx, seeded.orderId);
        const fulfillment = await ensurePrimaryFulfillment(tx, seeded.orderId);
        await ensureStopsForOrder(tx, seeded.orderId, fulfillment.id);
      }),
    ).rejects.toThrow(/setCommandTimeouts/);
    // The refused transaction rolled back whole: no stop, and not even the trip, was kept.
    expect(await db().fulfillmentStop.count({ where: { orderId: seeded.orderId } })).toBe(0);
    expect(await db().fulfillment.count({ where: { orderId: seeded.orderId } })).toBe(0);
  });
});

describe("acceptVendorOrder and markVendorOrderReady", () => {
  it("lets the shop accept its paid slice once, clearing the SLA deadline", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    await db().vendorOrder.update({ where: { id: sliceA }, data: { slaDeadlineAt: new Date(now().getTime() + 30 * 60_000) } });
    const vendor = await vendorOf(sellerA);
    const before = { order: await orderOf(seeded.orderId), slice: await sliceOf(sliceA) };

    const idempotencyKey = key();
    const input = { orderId: seeded.orderId, vendorOrderId: sliceA, expectedOrderVersion: before.order.version };
    const result = await acceptVendorOrder(vendor, input, idempotencyKey, "req-accept");
    expect(result).toMatchObject({ vendorOrderId: sliceA, state: "ACCEPTED", orderVersion: before.order.version + 1 });

    const slice = await sliceOf(sliceA);
    expect(slice.state).toBe("ACCEPTED");
    expect(slice.acceptedAt).not.toBeNull();
    expect(slice.slaDeadlineAt).toBeNull();
    expect(slice.version).toBe(before.slice.version + 1);
    expect((await orderOf(seeded.orderId)).version).toBe(before.order.version + 1);
    const event = await db().auditEvent.findFirstOrThrow({ where: { action: "VENDOR_ORDER_ACCEPTED", entityId: sliceA } });
    expect(event).toMatchObject({ actorType: "VENDOR", actorId: vendor.membershipId, entityType: "vendor_order", requestId: "req-accept" });

    // A replay with the same key changes nothing more.
    await acceptVendorOrder(vendor, input, idempotencyKey, "req-accept");
    expect((await orderOf(seeded.orderId)).version).toBe(before.order.version + 1);
    expect(await auditCount("VENDOR_ORDER_ACCEPTED", sliceA)).toBe(1);

    // A second accept, and a stale order version, are refused.
    await expectDomainError(accept(seeded.orderId, sliceA, vendor), "ACTION_NOT_ALLOWED");
    const [, sliceB] = seeded.vendorOrderIds as [string, string];
    await expectDomainError(
      acceptVendorOrder(ops, { orderId: seeded.orderId, vendorOrderId: sliceB, expectedOrderVersion: before.order.version }, key(), null),
      "VERSION_CONFLICT",
    );
  });

  it("lets Operations accept and mark ready for a shop, and refuses a role without fulfillment.write", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    await planStops(seeded.orderId);

    await expectDomainError(accept(seeded.orderId, sliceA, support), "FORBIDDEN");
    await expectDomainError(accept(seeded.orderId, sliceA, finance), "FORBIDDEN");
    await accept(seeded.orderId, sliceA, ops);
    expect((await sliceOf(sliceA)).state).toBe("ACCEPTED");
    expect(await db().auditEvent.findFirstOrThrow({ where: { action: "VENDOR_ORDER_ACCEPTED", entityId: sliceA } })).toMatchObject({ actorType: "STAFF", actorId: ops.staffId });

    await expectDomainError(ready(seeded.orderId, sliceA, support), "FORBIDDEN");
    await ready(seeded.orderId, sliceA, ops);
    expect((await sliceOf(sliceA)).state).toBe("READY_FOR_PICKUP");
  });

  it("moves an accepted slice and its stop to READY_FOR_PICKUP, and only from ACCEPTED", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    const vendor = await vendorOf(sellerA);

    // Not accepted yet.
    await expectDomainError(ready(seeded.orderId, sliceA, vendor), "ACTION_NOT_ALLOWED");
    await accept(seeded.orderId, sliceA, vendor);
    const before = { order: await orderOf(seeded.orderId), slice: await sliceOf(sliceA), stop: await stopOf(sliceA) };

    const result = await ready(seeded.orderId, sliceA, vendor);
    expect(result).toMatchObject({ vendorOrderId: sliceA, state: "READY_FOR_PICKUP", stopState: "READY_FOR_PICKUP" });

    const slice = await sliceOf(sliceA);
    const stop = await stopOf(sliceA);
    expect(slice.state).toBe("READY_FOR_PICKUP");
    expect(slice.readyForPickupAt).not.toBeNull();
    expect(slice.version).toBe(before.slice.version + 1);
    expect(stop.state).toBe("READY_FOR_PICKUP");
    expect(stop.readyAt).not.toBeNull();
    expect(stop.version).toBe(before.stop.version + 1);
    expect((await orderOf(seeded.orderId)).version).toBe(before.order.version + 1);
    expect(await auditCount("VENDOR_ORDER_READY", sliceA)).toBe(1);

    await expectDomainError(ready(seeded.orderId, sliceA, vendor), "ACTION_NOT_ALLOWED");
  });

  it("refuses to mark ready a slice that has no pickup stop", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    await accept(seeded.orderId, sliceA, ops);
    await expectDomainError(ready(seeded.orderId, sliceA, ops), "ACTION_NOT_ALLOWED");
    expect((await sliceOf(sliceA)).state).toBe("ACCEPTED");
  });
});

describe("confirmStopPickupByCode", () => {
  it("collects the stop on the right code, clears the stored code and leaves the stock committed", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    const vendor = await vendorOf(sellerA);
    const code = await codeOf(sliceA);
    const before = { order: await orderOf(seeded.orderId), slice: await sliceOf(sliceA), stop: await stopOf(sliceA) };

    // One wrong guess first: it is counted, and the right code still works.
    await expectDomainError(
      confirmStopPickupByCode(vendor, { orderId: seeded.orderId, vendorOrderId: sliceA, code: wrongCodeFor(code) }, key(), null),
      "VALIDATION_ERROR",
    );
    expect((await stopOf(sliceA)).pickupCodeAttempts).toBe(1);

    const result = await confirmStopPickupByCode(vendor, { orderId: seeded.orderId, vendorOrderId: sliceA, code }, key(), "req-pickup");
    expect(result).toMatchObject({ vendorOrderId: sliceA, state: "PICKED_UP", stopState: "COLLECTED" });

    const stop = await stopOf(sliceA);
    expect(stop).toMatchObject({ state: "COLLECTED", collectedByActorType: "VENDOR", collectedByActorId: vendor.membershipId, pickupCodeEncrypted: null, pickupCodeAttempts: 1, overrideReason: null });
    expect(stop.collectedAt).not.toBeNull();
    const slice = await sliceOf(sliceA);
    expect(slice.state).toBe("PICKED_UP");
    expect(slice.pickedUpAt).not.toBeNull();
    expect(slice.version).toBe(before.slice.version + 1);
    expect((await orderOf(seeded.orderId)).version).toBe(before.order.version + 1);
    expect(await auditCount("STOP_PICKED_UP", stop.id)).toBe(1);

    // Custody rule: stock leaves only when the whole trip is handed over.
    expect(await allocationStates(seeded.orderId, sellerA)).toEqual(["COMMITTED"]);
    // The audit trail never holds the code.
    const events = await db().auditEvent.findMany({ where: { OR: [{ entityId: stop.id }, { entityId: sliceA }] } });
    expect(JSON.stringify(events)).not.toContain(formatSpacedPickupCode(code));
    const summaryKeys = events.flatMap((e) => [...Object.keys(e.beforeSummary ?? {}), ...Object.keys(e.afterSummary ?? {})]);
    expect(summaryKeys.some((name) => /code/i.test(name))).toBe(false);

    // A collected stop cannot be collected again.
    await expectDomainError(confirmStopPickupByCode(vendor, { orderId: seeded.orderId, vendorOrderId: sliceA, code }, key(), null), "ACTION_NOT_ALLOWED");
  });

  it("keeps every wrong guess, locks at five without rolling the count back, and then refuses even the right code", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    const vendor = await vendorOf(sellerA);
    const code = await codeOf(sliceA);
    const wrong = wrongCodeFor(code);
    const guess = (value: string, idempotencyKey = key()) =>
      confirmStopPickupByCode(vendor, { orderId: seeded.orderId, vendorOrderId: sliceA, code: value }, idempotencyKey, null);

    let lastKey = "";
    for (let attempt = 1; attempt < MAX_PICKUP_CODE_ATTEMPTS; attempt++) {
      lastKey = key();
      await expectDomainError(guess(wrong, lastKey), "VALIDATION_ERROR");
      const stop = await stopOf(sliceA);
      expect(stop.pickupCodeAttempts).toBe(attempt);
      expect(stop.pickupCodeLockedAt).toBeNull();
      expect(stop.state).toBe("READY_FOR_PICKUP");
    }

    // The same request sent twice is one guess, and a code that is not four digits is not a guess.
    await expectDomainError(guess(wrong, lastKey), "VALIDATION_ERROR");
    await expectDomainError(guess("12a4"), "VALIDATION_ERROR");
    await expectDomainError(guess("123"), "VALIDATION_ERROR");
    expect((await stopOf(sliceA)).pickupCodeAttempts).toBe(MAX_PICKUP_CODE_ATTEMPTS - 1);
    expect(await auditCount("STOP_PICKUP_CODE_LOCKED")).toBe(0);

    await expectDomainError(guess(wrong), "VALIDATION_ERROR");
    const locked = await stopOf(sliceA);
    expect(locked.pickupCodeAttempts).toBe(MAX_PICKUP_CODE_ATTEMPTS);
    expect(locked.pickupCodeLockedAt).not.toBeNull();
    expect(locked.state).toBe("READY_FOR_PICKUP");
    const event = await db().auditEvent.findFirstOrThrow({ where: { action: "STOP_PICKUP_CODE_LOCKED", entityId: locked.id } });
    expect(event).toMatchObject({ actorType: "VENDOR", actorId: vendor.membershipId, entityType: "fulfillment_stop" });

    // Locked for good: the right code and further guesses are refused and count nothing more.
    await expectDomainError(guess(code), "ACTION_NOT_ALLOWED");
    await expectDomainError(guess(wrong), "ACTION_NOT_ALLOWED");
    const after = await stopOf(sliceA);
    expect(after).toMatchObject({ state: "READY_FOR_PICKUP", pickupCodeAttempts: MAX_PICKUP_CODE_ATTEMPTS });
    expect(after.pickupCodeEncrypted).not.toBeNull();
    expect((await sliceOf(sliceA)).state).toBe("READY_FOR_PICKUP");
    expect(await auditCount("STOP_PICKUP_CODE_LOCKED")).toBe(1);

    // Operations takes over (the escalation path).
    const { version } = await orderOf(seeded.orderId);
    await opsPickupOverride(ops, { orderId: seeded.orderId, vendorOrderId: sliceA, expectedOrderVersion: version, reason: "Rider confirmed by phone" }, key(), null);
    expect((await stopOf(sliceA)).state).toBe("COLLECTED");
  });

  it("refuses a stop that is not ready for pickup without counting a guess", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    const vendor = await vendorOf(sellerA);
    await accept(seeded.orderId, sliceA, vendor);
    const code = await codeOf(sliceA);
    await expectDomainError(confirmStopPickupByCode(vendor, { orderId: seeded.orderId, vendorOrderId: sliceA, code }, key(), null), "ACTION_NOT_ALLOWED");
    expect(await stopOf(sliceA)).toMatchObject({ state: "PENDING_PACK", pickupCodeAttempts: 0 });
  });
});

describe("opsPickupOverride", () => {
  it("collects a stop that is still being packed, marking it ready and collected in one audited step", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    const override = async () =>
      opsPickupOverride(ops, { orderId: seeded.orderId, vendorOrderId: sliceA, expectedOrderVersion: (await orderOf(seeded.orderId)).version, reason: "Shop tablet is broken" }, key(), "req-unpacked");

    // The shop has not accepted the items yet: there is nothing for the rider to take.
    await expectDomainError(override(), "ACTION_NOT_ALLOWED");
    expect(await stopOf(sliceA)).toMatchObject({ state: "PENDING_PACK", readyAt: null, collectedAt: null });
    expect((await sliceOf(sliceA)).state).toBe("PAID_PENDING_ACCEPT");

    await accept(seeded.orderId, sliceA, ops);
    const before = { order: await orderOf(seeded.orderId), slice: await sliceOf(sliceA), stop: await stopOf(sliceA) };
    expect(before.stop.state).toBe("PENDING_PACK");
    expect(before.slice.state).toBe("ACCEPTED");

    const result = await override();
    expect(result).toMatchObject({ vendorOrderId: sliceA, state: "PICKED_UP", stopState: "COLLECTED" });
    const stop = await stopOf(sliceA);
    expect(stop).toMatchObject({ state: "COLLECTED", collectedByActorType: "STAFF", collectedByActorId: ops.staffId, overrideReason: "Shop tablet is broken", pickupCodeEncrypted: null });
    // Ready and collected at the same moment: the history still shows the goods were packed first.
    expect(stop.readyAt).not.toBeNull();
    expect(stop.collectedAt).toEqual(stop.readyAt);
    expect(stop.version).toBe(before.stop.version + 1);
    const slice = await sliceOf(sliceA);
    expect(slice.state).toBe("PICKED_UP");
    expect(slice.readyForPickupAt).not.toBeNull();
    expect(slice.pickedUpAt).toEqual(slice.readyForPickupAt);
    expect(slice.version).toBe(before.slice.version + 1);
    expect((await orderOf(seeded.orderId)).version).toBe(before.order.version + 1);
    // One audit record for the one step, naming where the stop and the slice came from.
    expect(await auditCount("OPS_PICKUP_OVERRIDE", stop.id)).toBe(1);
    expect(await auditCount("VENDOR_ORDER_READY", sliceA)).toBe(0);
    const event = await db().auditEvent.findFirstOrThrow({ where: { action: "OPS_PICKUP_OVERRIDE", entityId: stop.id } });
    expect(event).toMatchObject({
      actorType: "STAFF", actorId: ops.staffId, reason: "Shop tablet is broken", requestId: "req-unpacked",
      beforeSummary: { stopState: "PENDING_PACK", state: "ACCEPTED" },
      afterSummary: { stopState: "COLLECTED", state: "PICKED_UP" },
    });
    expect(await allocationStates(seeded.orderId, sellerA)).toEqual(["COMMITTED"]);
  });

  it("collects a ready stop for Operations with an audited reason", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    const override = async (staff: StaffIdentity, reason: string, expectedOrderVersion?: number) =>
      opsPickupOverride(staff, { orderId: seeded.orderId, vendorOrderId: sliceA, expectedOrderVersion: expectedOrderVersion ?? (await orderOf(seeded.orderId)).version, reason }, key(), "req-override");

    await accept(seeded.orderId, sliceA, ops);
    await ready(seeded.orderId, sliceA, ops);

    await expectDomainError(override(support, "Shop phone is offline"), "FORBIDDEN");
    await expectDomainError(override(finance, "Shop phone is offline"), "FORBIDDEN");
    await expectDomainError(override(ops, "   "), "VALIDATION_ERROR");
    await expectDomainError(override(ops, "Shop phone is offline", (await orderOf(seeded.orderId)).version - 1), "VERSION_CONFLICT");
    expect((await stopOf(sliceA)).state).toBe("READY_FOR_PICKUP");

    const result = await override(ops, "Shop phone is offline");
    expect(result).toMatchObject({ vendorOrderId: sliceA, state: "PICKED_UP", stopState: "COLLECTED" });
    const stop = await stopOf(sliceA);
    expect(stop).toMatchObject({ state: "COLLECTED", collectedByActorType: "STAFF", collectedByActorId: ops.staffId, overrideReason: "Shop phone is offline", pickupCodeEncrypted: null });
    expect(stop.collectedAt).not.toBeNull();
    const slice = await sliceOf(sliceA);
    expect(slice.state).toBe("PICKED_UP");
    expect(slice.pickedUpAt).not.toBeNull();
    const event = await db().auditEvent.findFirstOrThrow({ where: { action: "OPS_PICKUP_OVERRIDE", entityId: stop.id } });
    expect(event).toMatchObject({ actorType: "STAFF", actorId: ops.staffId, reason: "Shop phone is offline", requestId: "req-override" });
    expect(await allocationStates(seeded.orderId, sellerA)).toEqual(["COMMITTED"]);
  });
});

describe("cross-shop access", () => {
  it("answers NOT_FOUND to another shop for every vendor command and changes nothing", async () => {
    const seeded = await bag();
    const [sliceA, sliceB] = seeded.vendorOrderIds as [string, string];
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    const intruder = await vendorOf(sellerB);
    const { version } = await orderOf(seeded.orderId);
    const input = { orderId: seeded.orderId, vendorOrderId: sliceA, expectedOrderVersion: version };

    await expectDomainError(acceptVendorOrder(intruder, input, key(), null), "NOT_FOUND");
    expect((await sliceOf(sliceA)).state).toBe("PAID_PENDING_ACCEPT");

    const owner = await vendorOf(sellerA);
    await accept(seeded.orderId, sliceA, owner);
    const fresh = { ...input, expectedOrderVersion: (await orderOf(seeded.orderId)).version };
    await expectDomainError(markVendorOrderReady(intruder, fresh, key(), null), "NOT_FOUND");
    expect((await sliceOf(sliceA)).state).toBe("ACCEPTED");
    expect((await stopOf(sliceA)).state).toBe("PENDING_PACK");
    await ready(seeded.orderId, sliceA, owner);

    // Even the right code and a wrong one: no collection, and no guess counted against shop A.
    const code = await codeOf(sliceA);
    await expectDomainError(confirmStopPickupByCode(intruder, { orderId: seeded.orderId, vendorOrderId: sliceA, code }, key(), null), "NOT_FOUND");
    await expectDomainError(confirmStopPickupByCode(intruder, { orderId: seeded.orderId, vendorOrderId: sliceA, code: wrongCodeFor(code) }, key(), null), "NOT_FOUND");
    expect(await stopOf(sliceA)).toMatchObject({ state: "READY_FOR_PICKUP", pickupCodeAttempts: 0 });

    // The same answer for a slice that does not exist, and for the shop's own slice under another order's id.
    const other = await bag([SHOP_C]);
    await expectDomainError(acceptVendorOrder(intruder, { ...input, vendorOrderId: randomUUID() }, key(), null), "NOT_FOUND");
    await expectDomainError(acceptVendorOrder(intruder, { orderId: other.orderId, vendorOrderId: sliceB, expectedOrderVersion: 1 }, key(), null), "NOT_FOUND");
    await expectDomainError(acceptVendorOrder(intruder, { ...input, vendorOrderId: "not-a-uuid" }, key(), null), "NOT_FOUND");
    expect((await sliceOf(sliceB)).state).toBe("PAID_PENDING_ACCEPT");
  });

  it("refuses a member whose access to the shop was switched off", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    const vendor = await vendorOf(sellerA);
    await db().sellerMembership.update({ where: { id: vendor.membershipId }, data: { isActive: false } });
    await expectDomainError(accept(seeded.orderId, sliceA, vendor), "FORBIDDEN");
    expect((await sliceOf(sliceA)).state).toBe("PAID_PENDING_ACCEPT");
  });
});

describe("HAND_OVER, CONFIRM_DELIVERY and OVERRIDE_DELIVERY_FEE", () => {
  it("refuses the handover until every shop's stop on the trip is collected, then ships and earns exactly once", async () => {
    const seeded = await bag([OWN, SHOP_A, SHOP_B]);
    const [ownSlice, sliceA, sliceB] = seeded.vendorOrderIds as [string, string, string];
    const [ownSeller, sellerA, sellerB] = seeded.sellerIds as [string, string, string];
    const fulfillment = await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    await acceptAndPack(seeded.orderId, sliceB, sellerB);
    await command(seeded.orderId, { action: "START_PREPARATION", reason: "Packing" });
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-7" });
    await collect(seeded.orderId, sliceA, sellerA);
    const handOver = () => command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-7", occurredAt: now().toISOString() });

    // Shop B's items are still at the shop.
    await expectDomainError(handOver(), "ACTION_NOT_ALLOWED");
    expect((await orderOf(seeded.orderId)).state).toBe("PREPARING");
    for (const sellerId of [ownSeller, sellerA, sellerB]) expect(await allocationStates(seeded.orderId, sellerId)).toEqual(["COMMITTED"]);
    expect((await sliceOf(sliceA)).state).toBe("PICKED_UP");

    await collect(seeded.orderId, sliceB, sellerB);
    await setFulfillmentHeldAtHub(ops, { orderId: seeded.orderId, fulfillmentId: fulfillment.id, held: true, reason: "Missed the cutoff" }, key(), null);
    await handOver();

    expect((await orderOf(seeded.orderId)).state).toBe("DISPATCHED");
    for (const sellerId of [ownSeller, sellerA, sellerB]) expect(await allocationStates(seeded.orderId, sellerId)).toEqual(["SHIPPED"]);
    expect((await sliceOf(sliceA)).state).toBe("IN_TRANSIT");
    expect((await sliceOf(sliceB)).state).toBe("IN_TRANSIT");
    expect((await sliceOf(ownSlice)).state).toBe("IN_TRANSIT");
    // BeautyBOX's own goods are collected with the handover itself.
    expect(await stopOf(ownSlice)).toMatchObject({ state: "COLLECTED", collectedByActorType: "STAFF", collectedByActorId: ops.staffId });

    await command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: now().toISOString(), confirmationReference: "POD-1" });
    expect((await orderOf(seeded.orderId)).state).toBe("DELIVERED");
    const trip = await db().fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } });
    expect(trip).toMatchObject({ state: "DELIVERED", heldAtHub: false });
    for (const id of [sliceA, sliceB]) {
      const slice = await sliceOf(id);
      expect(slice.state).toBe("DELIVERED");
      expect(slice.deliveredConfirmedAt).not.toBeNull();
      expect(await db().vendorLedgerEntry.count({ where: { vendorOrderId: id, type: "EARNING" } })).toBe(1);
    }
    expect(await db().vendorLedgerEntry.count({ where: { type: "EARNING" } })).toBe(2);
    expect(await auditCount("VENDOR_ORDER_EARNING_SKIPPED")).toBe(0);

    // A second confirmation is refused and earns nothing more.
    await expectDomainError(
      command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered again", occurredAt: now().toISOString(), confirmationReference: "POD-2" }),
      "ACTION_NOT_ALLOWED",
    );
    expect(await db().vendorLedgerEntry.count({ where: { type: "EARNING" } })).toBe(2);
  });

  it("earns for a slice still PICKED_UP at delivery confirmation as well as one IN_TRANSIT", async () => {
    // Shop A went through the handover (IN_TRANSIT); shop B's slice is left PICKED_UP, as on a trip
    // whose slice state lagged behind. Both were with the rider, so both earn once.
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [sliceA, sliceB] = seeded.vendorOrderIds as [string, string];
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    await acceptAndPack(seeded.orderId, sliceB, sellerB);
    await command(seeded.orderId, { action: "START_PREPARATION", reason: "Packing" });
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-8" });
    await collect(seeded.orderId, sliceA, sellerA);
    await collect(seeded.orderId, sliceB, sellerB);
    await command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-8", occurredAt: now().toISOString() });
    await db().vendorOrder.update({ where: { id: sliceB }, data: { state: "PICKED_UP" } });

    await command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: now().toISOString(), confirmationReference: "POD-3" });
    expect((await sliceOf(sliceA)).state).toBe("DELIVERED");
    expect((await sliceOf(sliceB)).state).toBe("DELIVERED");
    expect(await db().vendorLedgerEntry.count({ where: { vendorOrderId: sliceA, type: "EARNING" } })).toBe(1);
    expect(await db().vendorLedgerEntry.count({ where: { vendorOrderId: sliceB, type: "EARNING" } })).toBe(1);
  });

  it("does not wait for, or brief the rider about, a shop whose items were cancelled before pickup", async () => {
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [sliceA, sliceB] = seeded.vendorOrderIds as [string, string];
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    await cancelVendorOrder(
      { type: "STAFF", id: ops.staffId },
      { orderId: seeded.orderId, vendorOrderId: sliceB, expectedVersion: (await orderOf(seeded.orderId)).version, reason: "The shop ran out" },
      key(),
      null,
    );
    // M3b-1 Task 7: the cancelled shop's pickup stop is cancelled with it, and its code is cleared.
    expect(await db().fulfillmentStop.findMany({ where: { vendorOrderId: sliceB }, select: { state: true, pickupCodeHash: true, pickupCodeEncrypted: true } }))
      .toEqual([{ state: "CANCELLED", pickupCodeHash: null, pickupCodeEncrypted: null }]);
    // Shop B was more than half of the order, so the shopper is asked (F1) and chooses the rest.
    await deliverRemaining(seeded.orderId);

    const brief = await getDispatchBrief(ops, seeded.orderId);
    expect(brief.trips[0]!.stops.map((s) => s.vendorOrderId)).toEqual([sliceA]);
    await expectDomainError(
      splitOverrideFulfillment(ops, { orderId: seeded.orderId, expectedOrderVersion: (await orderOf(seeded.orderId)).version, vendorOrderIds: [sliceB], reason: "Second trip" }, key(), null),
      "ACTION_NOT_ALLOWED",
    );

    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    await command(seeded.orderId, { action: "START_PREPARATION", reason: "Packing" });
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-6" });
    await collect(seeded.orderId, sliceA, sellerA);
    await command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-6", occurredAt: now().toISOString() });
    expect((await orderOf(seeded.orderId)).state).toBe("DISPATCHED");
    expect(await allocationStates(seeded.orderId, sellerA)).toEqual(["SHIPPED"]);
    expect(await allocationStates(seeded.orderId, sellerB)).toEqual(["RELEASED"]);
    expect((await sliceOf(sliceB)).state).toBe("CANCELLED_BEFORE_PICKUP");
  });

  it("marks an overridden delivery fee on the order", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [SHOP_A], state: "AWAITING_PAYMENT" });
    expect((await orderOf(seeded.orderId)).isDeliveryOverridden).toBe(false);
    await command(seeded.orderId, { action: "OVERRIDE_DELIVERY_FEE", reason: "Agreed by phone", deliveryRwf: 3_500 });
    const order = await orderOf(seeded.orderId);
    expect(order.isDeliveryOverridden).toBe(true);
    expect(order.deliveryRwf).toBe(3_500n);
  });
});

describe("splitOverrideFulfillment", () => {
  it("moves uncollected stops to a new trip numbered from 1, and keeps each trip's handover separate", async () => {
    const seeded = await bag([SHOP_A, SHOP_B, SHOP_C]);
    const [sliceA, sliceB, sliceC] = seeded.vendorOrderIds as [string, string, string];
    const [sellerA, sellerB, sellerC] = seeded.sellerIds as [string, string, string];
    const primary = await planStops(seeded.orderId);
    for (const [slice, seller] of [[sliceA, sellerA], [sliceB, sellerB], [sliceC, sellerC]] as const) await acceptAndPack(seeded.orderId, slice, seller);
    await command(seeded.orderId, { action: "START_PREPARATION", reason: "Packing" });
    const split = async (staff: StaffIdentity, vendorOrderIds: string[], reason = "Shop C is far out") =>
      splitOverrideFulfillment(staff, { orderId: seeded.orderId, expectedOrderVersion: (await orderOf(seeded.orderId)).version, vendorOrderIds, reason }, key(), "req-split");
    const primarySequences = async () =>
      (await db().fulfillmentStop.findMany({ where: { fulfillmentId: primary.id }, orderBy: { sequence: "asc" } })).map((s) => s.sequence);
    const before = await primarySequences();
    const sequenceA = (await stopOf(sliceA)).sequence;
    const sequenceC = (await stopOf(sliceC)).sequence;
    expect(before).toEqual([1, 2, 3]);

    // Refused: no role, no reason, no slices, another order's slice, and emptying the original trip.
    const other = await bag([SHOP_C]);
    await expectDomainError(split(support, [sliceC]), "FORBIDDEN");
    await expectDomainError(split(ops, [sliceC], "  "), "VALIDATION_ERROR");
    await expectDomainError(split(ops, []), "VALIDATION_ERROR");
    await expectDomainError(split(ops, [other.vendorOrderIds[0]!]), "NOT_FOUND");
    await expectDomainError(split(ops, [sliceA, sliceB, sliceC]), "ACTION_NOT_ALLOWED");
    expect(await db().fulfillment.count({ where: { orderId: seeded.orderId } })).toBe(1);
    expect(await auditCount("SPLIT_OVERRIDE")).toBe(0);

    const versionBefore = (await orderOf(seeded.orderId)).version;
    const second = await split(ops, [sliceC]);
    expect(second.sequence).toBe(2);
    const secondTrip = await db().fulfillment.findUniqueOrThrow({ where: { id: second.fulfillmentId } });
    expect(secondTrip).toMatchObject({ orderId: seeded.orderId, sequence: 2, splitReason: "Shop C is far out", state: "UNASSIGNED" });
    expect(await stopOf(sliceC)).toMatchObject({ fulfillmentId: second.fulfillmentId, sequence: 1, state: "READY_FOR_PICKUP" });
    expect((await orderOf(seeded.orderId)).version).toBe(versionBefore + 1);
    const event = await db().auditEvent.findFirstOrThrow({ where: { action: "SPLIT_OVERRIDE", entityId: seeded.orderId } });
    expect(event).toMatchObject({ actorType: "STAFF", actorId: ops.staffId, reason: "Shop C is far out", requestId: "req-split" });
    // The stops left on the first trip keep their numbers, and the code still belongs to its stop.
    expect(await primarySequences()).toEqual(before.filter((n) => n !== sequenceC));
    expect(verifyPickupCodeHash((await stopOf(sliceC)).id, await codeOf(sliceC), (await stopOf(sliceC)).pickupCodeHash!)).toBe(true);

    // A collected stop stays where it is; a third trip is numbered 3 and its stop starts at 1 again.
    await collect(seeded.orderId, sliceA, sellerA);
    await expectDomainError(split(ops, [sliceA]), "ACTION_NOT_ALLOWED");
    const third = await split(ops, [sliceB], "Shop B is not ready");
    expect(third.sequence).toBe(3);
    expect(await stopOf(sliceB)).toMatchObject({ fulfillmentId: third.fulfillmentId, sequence: 1 });
    expect(await stopOf(sliceC)).toMatchObject({ fulfillmentId: second.fulfillmentId, sequence: 1 });
    expect(await stopOf(sliceA)).toMatchObject({ fulfillmentId: primary.id, sequence: sequenceA });

    // Planning again adds nothing: every slice still has its one stop.
    await planStops(seeded.orderId);
    expect(await db().fulfillmentStop.count({ where: { orderId: seeded.orderId } })).toBe(3);

    // The first trip leaves with shop A's goods only; the other shops' stock stays committed.
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-9" });
    await command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-9", occurredAt: now().toISOString() });
    expect((await orderOf(seeded.orderId)).state).toBe("DISPATCHED");
    expect(await allocationStates(seeded.orderId, sellerA)).toEqual(["SHIPPED"]);
    expect(await allocationStates(seeded.orderId, sellerB)).toEqual(["COMMITTED"]);
    expect(await allocationStates(seeded.orderId, sellerC)).toEqual(["COMMITTED"]);
    expect((await sliceOf(sliceA)).state).toBe("IN_TRANSIT");
    expect((await sliceOf(sliceB)).state).toBe("READY_FOR_PICKUP");
    expect((await sliceOf(sliceC)).state).toBe("READY_FOR_PICKUP");
  });
});

describe("setFulfillmentHeldAtHub", () => {
  it("flags and clears the hub hold on one trip of the order", async () => {
    const seeded = await bag();
    const other = await bag([SHOP_C]);
    const fulfillment = await planStops(seeded.orderId);
    const otherTrip = await planStops(other.orderId);
    const hold = (staff: StaffIdentity, fulfillmentId: string, held: boolean, reason = "Missed the cutoff") =>
      setFulfillmentHeldAtHub(staff, { orderId: seeded.orderId, fulfillmentId, held, reason }, key(), "req-hold");

    await expectDomainError(hold(finance, fulfillment.id, true), "FORBIDDEN");
    await expectDomainError(hold(ops, fulfillment.id, true, ""), "VALIDATION_ERROR");
    await expectDomainError(hold(ops, otherTrip.id, true), "NOT_FOUND");
    expect((await db().fulfillment.findUniqueOrThrow({ where: { id: otherTrip.id } })).heldAtHub).toBe(false);

    const held = await hold(ops, fulfillment.id, true);
    expect(held).toMatchObject({ fulfillmentId: fulfillment.id, heldAtHub: true });
    expect((await db().fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } })).heldAtHub).toBe(true);
    const event = await db().auditEvent.findFirstOrThrow({ where: { action: "FULFILLMENT_HELD_AT_HUB_CHANGED", entityId: fulfillment.id } });
    expect(event).toMatchObject({ actorType: "STAFF", actorId: ops.staffId, reason: "Missed the cutoff", requestId: "req-hold" });

    await hold(ops, fulfillment.id, false, "Going out now");
    expect((await db().fulfillment.findUniqueOrThrow({ where: { id: fulfillment.id } })).heldAtHub).toBe(false);
    expect(await auditCount("FULFILLMENT_HELD_AT_HUB_CHANGED", fulfillment.id)).toBe(2);
  });
});

describe("setOrderComplaintPayoutPause", () => {
  const pause = (staff: StaffIdentity, orderId: string, paused: boolean, reason = "Shopper reported a damaged item") =>
    setOrderComplaintPayoutPause(staff, { orderId, paused, reason }, key(), "req-complaint");

  it("holds the payouts of the order's shops while paused and releases them after", async () => {
    const seeded = await bag([OWN, SHOP_A, SHOP_B]);
    const [ownSeller, sellerA, sellerB] = seeded.sellerIds as [string, string, string];
    const bystander = await bag([SHOP_C]);

    await expectDomainError(pause(support, seeded.orderId, true), "FORBIDDEN");
    await expectDomainError(pause(ops, seeded.orderId, true, " "), "VALIDATION_ERROR");
    expect((await orderOf(seeded.orderId)).complaintPayoutHoldActive).toBe(false);

    const versionBefore = (await orderOf(seeded.orderId)).version;
    const result = await pause(ops, seeded.orderId, true);
    expect(result.complaintPayoutHoldActive).toBe(true);
    expect((await orderOf(seeded.orderId)).complaintPayoutHoldActive).toBe(true);
    expect((await orderOf(seeded.orderId)).version).toBe(versionBefore + 1);
    expect((await sellerOf(sellerA)).payoutHoldActive).toBe(true);
    expect((await sellerOf(sellerB)).payoutHoldActive).toBe(true);
    // BeautyBOX itself and shops outside the order are untouched.
    expect((await sellerOf(ownSeller)).payoutHoldActive).toBe(false);
    expect((await sellerOf(bystander.sellerIds[0]!)).payoutHoldActive).toBe(false);
    const event = await db().auditEvent.findFirstOrThrow({ where: { action: "ORDER_COMPLAINT_PAYOUT_PAUSE", entityId: seeded.orderId } });
    expect(event).toMatchObject({ actorType: "STAFF", actorId: ops.staffId, reason: "Shopper reported a damaged item", requestId: "req-complaint" });

    // Finance (refunds.approve) may release it.
    await pause(finance, seeded.orderId, false, "Complaint settled");
    expect((await orderOf(seeded.orderId)).complaintPayoutHoldActive).toBe(false);
    expect((await sellerOf(sellerA)).payoutHoldActive).toBe(false);
    expect((await sellerOf(sellerB)).payoutHoldActive).toBe(false);
    expect(await auditCount("ORDER_COMPLAINT_PAYOUT_PAUSE", seeded.orderId)).toBe(2);
  });

  it("keeps a shop on hold while another of its orders is still paused", async () => {
    const first = await bag([SHOP_A, SHOP_B]);
    const [sellerA, sellerB] = first.sellerIds as [string, string];
    const second = await bag([SHOP_C]);
    const sellerC = second.sellerIds[0]!;
    // Shop A also sold on the second order.
    const secondOrder = await orderOf(second.orderId);
    await db().vendorOrder.create({ data: {
      orderId: second.orderId, snapshotRevision: 1, sellerId: sellerA, sellerType: "THIRD_PARTY", sliceIndex: 9,
      reference: vendorOrderReference(secondOrder.reference, 1, 9), state: "PAID_PENDING_ACCEPT", subtotalRwf: 1_000n, lineCount: 1,
    } });

    await pause(ops, first.orderId, true);
    await pause(ops, second.orderId, true);
    for (const id of [sellerA, sellerB, sellerC]) expect((await sellerOf(id)).payoutHoldActive).toBe(true);

    await pause(ops, first.orderId, false, "First complaint settled");
    expect((await sellerOf(sellerB)).payoutHoldActive).toBe(false);
    expect((await sellerOf(sellerA)).payoutHoldActive).toBe(true);
    expect((await sellerOf(sellerC)).payoutHoldActive).toBe(true);

    await pause(ops, second.orderId, false, "Second complaint settled");
    expect((await sellerOf(sellerA)).payoutHoldActive).toBe(false);
    expect((await sellerOf(sellerC)).payoutHoldActive).toBe(false);
  });

  it("never lifts the hold of a shop whose two-step verification is being reset", async () => {
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    // An admin reset put shop A on hold before the complaint.
    await db().sellerMembership.updateMany({ where: { sellerId: sellerA }, data: { mfaState: "RECOVERY_PENDING" } });
    await db().seller.update({ where: { id: sellerA }, data: { payoutHoldActive: true } });

    await pause(ops, seeded.orderId, true);
    await pause(ops, seeded.orderId, false, "Complaint settled");
    expect((await orderOf(seeded.orderId)).complaintPayoutHoldActive).toBe(false);
    expect((await sellerOf(sellerA)).payoutHoldActive).toBe(true);
    expect((await sellerOf(sellerB)).payoutHoldActive).toBe(false);
  });
});

describe("getDispatchBrief", () => {
  it("lists each trip's stops with spaced pickup codes for uncollected shop stops only, and logs no code", async () => {
    const seeded = await bag([OWN, SHOP_A, SHOP_B]);
    const [ownSlice, sliceA, sliceB] = seeded.vendorOrderIds as [string, string, string];
    const [, sellerA] = seeded.sellerIds as [string, string, string];
    const fulfillment = await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    await collect(seeded.orderId, sliceA, sellerA);
    const codeB = await codeOf(sliceB);
    const logged: unknown[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args) => void logged.push(...args));

    await expectDomainError(getDispatchBrief(support, seeded.orderId), "FORBIDDEN");
    await expectDomainError(getDispatchBrief(finance, seeded.orderId), "FORBIDDEN");
    await expectDomainError(getDispatchBrief(ops, randomUUID()), "NOT_FOUND");

    const brief = await getDispatchBrief(ops, seeded.orderId);
    const order = await orderOf(seeded.orderId);
    expect(brief.orderReference).toBe(order.reference);
    expect(brief.trips).toHaveLength(1);
    const trip = brief.trips[0]!;
    expect(trip).toMatchObject({ fulfillmentId: fulfillment.id, sequence: 1, heldAtHub: false });
    expect(trip.stops.map((s) => s.sequence)).toEqual([1, 2, 3]);

    const stopB = trip.stops.find((s) => s.vendorOrderId === sliceB)!;
    expect(stopB.pickupCode).toEqual({ spaced: formatSpacedPickupCode(codeB), ariaLabel: pickupCodeAriaLabel(codeB) });
    expect(stopB.sellerType).toBe("THIRD_PARTY");
    expect(stopB.pickup).toMatchObject({ addressText: "Test shop" });
    // Collected, and BeautyBOX's own: no code.
    expect(trip.stops.find((s) => s.vendorOrderId === sliceA)!).toMatchObject({ state: "COLLECTED", pickupCode: null });
    expect(trip.stops.find((s) => s.vendorOrderId === ownSlice)!).toMatchObject({ sellerType: "FIRST_PARTY", pickupCode: null });

    // Ready to paste into WhatsApp.
    expect(brief.text).toContain(order.reference);
    expect(brief.text).toContain(`Pickup code: ${formatSpacedPickupCode(codeB)}`);
    expect(brief.text.match(/Pickup code:/g)).toHaveLength(1);
    expect(brief.text).toContain("Synthetic Recipient");
    expect(brief.text).toContain("Blue gate");

    expect(JSON.stringify(logged)).not.toContain(formatSpacedPickupCode(codeB));
    expect(JSON.stringify(logged)).not.toContain(pickupCodeAriaLabel(codeB));

    // A locked stop shows no code: Operations confirms that pickup.
    await acceptAndPack(seeded.orderId, sliceB, seeded.sellerIds[2]!);
    await db().fulfillmentStop.update({ where: { id: (await stopOf(sliceB)).id }, data: { pickupCodeAttempts: MAX_PICKUP_CODE_ATTEMPTS, pickupCodeLockedAt: now() } });
    const lockedBrief = await getDispatchBrief(ops, seeded.orderId);
    expect(lockedBrief.trips[0]!.stops.find((s) => s.vendorOrderId === sliceB)!).toMatchObject({ pickupCode: null, pickupCodeLocked: true });
    expect(lockedBrief.text).not.toContain("Pickup code:");
  });
});

// ---- Review fixes (C1, C2, I1 to I4, M1, M2) -----------------------------------------------------

const tripOf = (id: string) => db().fulfillment.findUniqueOrThrow({ where: { id } });
const earnings = (vendorOrderId?: string) => db().vendorLedgerEntry.count({ where: { type: "EARNING", ...(vendorOrderId ? { vendorOrderId } : {}) } });
const shipMovements = (orderId: string) => db().inventoryMovement.count({ where: { orderId, type: "SHIP" } });
const at = () => now().toISOString();

async function splitOff(orderId: string, vendorOrderIds: string[], reason = "Goes with a second rider") {
  return splitOverrideFulfillment(ops, { orderId, expectedOrderVersion: (await orderOf(orderId)).version, vendorOrderIds, reason }, key(), null);
}

/** Every statement a successful command sent, in order. */
async function sqlOf(fn: () => Promise<unknown>) {
  const { queries, error } = await captureSql(fn);
  expect(error).toBeUndefined();
  return queries.map((q) => q.query);
}
const firstIndex = (queries: string[], pattern: RegExp) => queries.findIndex((q) => pattern.test(q));

describe("C1: each rider trip of a split order leaves, is delivered and earns on its own", () => {
  it("delivers trip 1 without delivering, shipping or paying for the shop on trip 2, then delivers trip 2", async () => {
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [sliceA, sliceB] = seeded.vendorOrderIds as [string, string];
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    const first = await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    await acceptAndPack(seeded.orderId, sliceB, sellerB);
    await command(seeded.orderId, { action: "START_PREPARATION", reason: "Packing" });
    const second = await splitOff(seeded.orderId, [sliceB]);
    await collect(seeded.orderId, sliceA, sellerA);
    await collect(seeded.orderId, sliceB, sellerB);

    // Trip 1 (shop A) leaves and is delivered. No fulfillmentId means the first trip.
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-1" });
    await command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-1", occurredAt: at() });
    expect((await orderOf(seeded.orderId)).state).toBe("DISPATCHED");
    expect(await allocationStates(seeded.orderId, sellerA)).toEqual(["SHIPPED"]);
    expect(await allocationStates(seeded.orderId, sellerB)).toEqual(["COMMITTED"]);
    expect((await sliceOf(sliceB)).state).toBe("PICKED_UP");

    // Trip 2 has not left: it cannot be marked delivered or failed.
    await expectDomainError(
      command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD", fulfillmentId: second.fulfillmentId }),
      "ACTION_NOT_ALLOWED",
    );
    await expectDomainError(
      command(seeded.orderId, { action: "RECORD_FAILED_ATTEMPT", reason: "Nobody home", occurredAt: at(), custody: "RIDER", fulfillmentId: second.fulfillmentId }),
      "ACTION_NOT_ALLOWED",
    );

    await command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD-1" });
    expect(await tripOf(first.id)).toMatchObject({ state: "DELIVERED", heldAtHub: false });
    expect((await tripOf(first.id)).deliveredConfirmedAt).not.toBeNull();
    expect(await tripOf(second.fulfillmentId)).toMatchObject({ state: "UNASSIGNED", deliveredAt: null, deliveredConfirmedAt: null });
    // Shop A was delivered and earns. Shop B's goods have not left: no delivery, no money, stock still committed.
    const deliveredA = await sliceOf(sliceA);
    expect(deliveredA.state).toBe("DELIVERED");
    expect(deliveredA.deliveredConfirmedAt).not.toBeNull();
    expect(await earnings(sliceA)).toBe(1);
    expect(await sliceOf(sliceB)).toMatchObject({ state: "PICKED_UP", deliveredConfirmedAt: null, payoutHoldHoursSnapshot: null });
    expect(await earnings(sliceB)).toBe(0);
    expect(await earnings()).toBe(1);
    expect(await allocationStates(seeded.orderId, sellerB)).toEqual(["COMMITTED"]);
    expect(await auditCount("VENDOR_ORDER_EARNING_SKIPPED")).toBe(0);
    expect((await orderOf(seeded.orderId)).state).toBe("DISPATCHED");
    // The rider brief now covers only the trip still to go.
    expect((await getDispatchBrief(ops, seeded.orderId)).trips.map((t) => t.fulfillmentId)).toEqual([second.fulfillmentId]);

    // A delivered trip cannot be delivered again, and a trip of another order is not found.
    await expectDomainError(command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Again", occurredAt: at(), confirmationReference: "POD-1b" }), "ACTION_NOT_ALLOWED");
    const other = await bag([SHOP_C]);
    const otherTrip = await planStops(other.orderId);
    for (const fulfillmentId of [otherTrip.id, randomUUID(), "not-a-uuid"]) {
      await expectDomainError(command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-2", fulfillmentId }), "NOT_FOUND");
      await expectDomainError(command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-2", occurredAt: at(), fulfillmentId }), "NOT_FOUND");
      await expectDomainError(command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD", fulfillmentId }), "NOT_FOUND");
      await expectDomainError(command(seeded.orderId, { action: "RECORD_FAILED_ATTEMPT", reason: "Nobody home", occurredAt: at(), custody: "RIDER", fulfillmentId }), "NOT_FOUND");
    }
    expect(await tripOf(otherTrip.id)).toMatchObject({ state: "UNASSIGNED", riderReference: null });

    // Trip 2 (shop B): a rider is assigned and takes it while the order is already DISPATCHED.
    await expectDomainError(
      command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-2", occurredAt: at(), fulfillmentId: second.fulfillmentId }),
      "ACTION_NOT_ALLOWED",
    );
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Second rider", riderReference: "RIDER-2", fulfillmentId: second.fulfillmentId });
    expect(await tripOf(second.fulfillmentId)).toMatchObject({ state: "ASSIGNED", riderReference: "RIDER-2" });
    expect(await tripOf(first.id)).toMatchObject({ state: "DELIVERED", riderReference: "RIDER-1" });
    await command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-2", occurredAt: at(), fulfillmentId: second.fulfillmentId });
    expect(await tripOf(second.fulfillmentId)).toMatchObject({ state: "COLLECTED" });
    expect(await allocationStates(seeded.orderId, sellerB)).toEqual(["SHIPPED"]);
    expect((await sliceOf(sliceB)).state).toBe("IN_TRANSIT");
    expect((await orderOf(seeded.orderId)).state).toBe("DISPATCHED");
    expect(await earnings()).toBe(1);

    await command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD-2", fulfillmentId: second.fulfillmentId });
    expect(await tripOf(second.fulfillmentId)).toMatchObject({ state: "DELIVERED" });
    const deliveredB = await sliceOf(sliceB);
    expect(deliveredB.state).toBe("DELIVERED");
    expect(deliveredB.deliveredConfirmedAt).not.toBeNull();
    expect(await earnings(sliceB)).toBe(1);
    expect(await earnings()).toBe(2);
    expect((await orderOf(seeded.orderId)).state).toBe("DELIVERED");
    // Shop A's delivery and earning were not touched by the second trip.
    expect((await sliceOf(sliceA)).deliveredConfirmedAt).toEqual(deliveredA.deliveredConfirmedAt);
    expect(await auditCount("VENDOR_ORDER_EARNING_SKIPPED")).toBe(0);
    expect((await getDispatchBrief(ops, seeded.orderId)).trips).toEqual([]);
  });

  it("keeps BeautyBOX's own slice with its own trip: not in transit or delivered before that trip is", async () => {
    // BeautyBOX's goods go out second.
    const late = await bag([OWN, SHOP_A]);
    const [ownSlice, sliceA] = late.vendorOrderIds as [string, string];
    const [ownSeller, sellerA] = late.sellerIds as [string, string];
    await planStops(late.orderId);
    await acceptAndPack(late.orderId, sliceA, sellerA);
    await command(late.orderId, { action: "START_PREPARATION", reason: "Packing" });
    const second = await splitOff(late.orderId, [ownSlice]);
    await collect(late.orderId, sliceA, sellerA);
    await command(late.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-1" });
    await command(late.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-1", occurredAt: at() });
    expect((await orderOf(late.orderId)).state).toBe("DISPATCHED");
    expect((await sliceOf(ownSlice)).state).toBe("ACCEPTED");
    expect((await stopOf(ownSlice)).state).toBe("PENDING_PACK");
    expect(await allocationStates(late.orderId, ownSeller)).toEqual(["COMMITTED"]);

    await command(late.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD-1" });
    expect((await orderOf(late.orderId)).state).toBe("DISPATCHED");
    expect((await sliceOf(sliceA)).state).toBe("DELIVERED");
    expect((await sliceOf(ownSlice)).state).toBe("ACCEPTED");
    expect(await auditCount("VENDOR_ORDER_SLICE_RECONCILED")).toBe(0);

    await command(late.orderId, { action: "ASSIGN_RIDER", reason: "Second rider", riderReference: "RIDER-2", fulfillmentId: second.fulfillmentId });
    expect((await sliceOf(ownSlice)).state).toBe("ACCEPTED");
    await command(late.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-2", occurredAt: at(), fulfillmentId: second.fulfillmentId });
    expect((await sliceOf(ownSlice)).state).toBe("IN_TRANSIT");
    expect(await stopOf(ownSlice)).toMatchObject({ state: "COLLECTED", collectedByActorType: "STAFF" });
    expect(await allocationStates(late.orderId, ownSeller)).toEqual(["SHIPPED"]);
    await command(late.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD-2", fulfillmentId: second.fulfillmentId });
    expect((await sliceOf(ownSlice)).state).toBe("DELIVERED");
    expect((await orderOf(late.orderId)).state).toBe("DELIVERED");

    // BeautyBOX's goods go out first: its slice is delivered while the order is still DISPATCHED,
    // and later commands on the other trip do not pull it back to "in transit".
    const early = await bag([OWN, SHOP_A]);
    const [ownEarly, shopEarly] = early.vendorOrderIds as [string, string];
    const [, shopSeller] = early.sellerIds as [string, string];
    await planStops(early.orderId);
    await acceptAndPack(early.orderId, shopEarly, shopSeller);
    await command(early.orderId, { action: "START_PREPARATION", reason: "Packing" });
    const shopTrip = await splitOff(early.orderId, [shopEarly]);
    await command(early.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-3" });
    await command(early.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-3", occurredAt: at() });
    expect((await sliceOf(ownEarly)).state).toBe("IN_TRANSIT");
    expect((await sliceOf(shopEarly)).state).toBe("READY_FOR_PICKUP");
    await command(early.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD-3" });
    expect((await orderOf(early.orderId)).state).toBe("DISPATCHED");
    expect((await sliceOf(ownEarly)).state).toBe("DELIVERED");
    expect(await earnings(shopEarly)).toBe(0);
    await collect(early.orderId, shopEarly, shopSeller);
    await command(early.orderId, { action: "ASSIGN_RIDER", reason: "Second rider", riderReference: "RIDER-4", fulfillmentId: shopTrip.fulfillmentId });
    expect((await sliceOf(ownEarly)).state).toBe("DELIVERED");
    await command(early.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-4", occurredAt: at(), fulfillmentId: shopTrip.fulfillmentId });
    expect((await sliceOf(ownEarly)).state).toBe("DELIVERED");
    expect(await auditCount("VENDOR_ORDER_SLICE_RECONCILED")).toBe(0);
  });

  it("redelivers one trip after a failed attempt without touching the other trip or moving stock twice", async () => {
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [sliceA, sliceB] = seeded.vendorOrderIds as [string, string];
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    const first = await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    await acceptAndPack(seeded.orderId, sliceB, sellerB);
    await command(seeded.orderId, { action: "START_PREPARATION", reason: "Packing" });
    const second = await splitOff(seeded.orderId, [sliceB]);
    await collect(seeded.orderId, sliceA, sellerA);
    await collect(seeded.orderId, sliceB, sellerB);
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-1" });
    await command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-1", occurredAt: at() });
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Second rider", riderReference: "RIDER-2", fulfillmentId: second.fulfillmentId });
    await command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-2", occurredAt: at(), fulfillmentId: second.fulfillmentId });
    expect(await shipMovements(seeded.orderId)).toBe(2);

    // Trip 2 fails and its bag comes back to BeautyBOX; trip 1 is still out and can be delivered.
    await command(seeded.orderId, { action: "RECORD_FAILED_ATTEMPT", reason: "Nobody home", occurredAt: at(), custody: "BEAUTYBOX", fulfillmentId: second.fulfillmentId });
    expect(await tripOf(second.fulfillmentId)).toMatchObject({ state: "FAILED_ATTEMPT" });
    expect(await tripOf(first.id)).toMatchObject({ state: "COLLECTED" });
    const failed = await db().auditEvent.findFirstOrThrow({ where: { action: "ORDER_RECORD_FAILED_ATTEMPT", entityId: seeded.orderId } });
    expect(failed.afterSummary).toMatchObject({ custody: "BEAUTYBOX", fulfillmentId: second.fulfillmentId });
    await expectDomainError(
      command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD", fulfillmentId: second.fulfillmentId }),
      "ACTION_NOT_ALLOWED",
    );
    await command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD-1" });
    expect((await sliceOf(sliceA)).state).toBe("DELIVERED");
    expect((await sliceOf(sliceB)).state).toBe("IN_TRANSIT");
    expect(await earnings()).toBe(1);
    expect((await orderOf(seeded.orderId)).state).toBe("DISPATCHED");

    // Redelivery: a rider again, a new handover, no second stock movement, then delivered.
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Second attempt", riderReference: "RIDER-3", fulfillmentId: second.fulfillmentId });
    await expectDomainError(
      command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD", fulfillmentId: second.fulfillmentId }),
      "ACTION_NOT_ALLOWED",
    );
    await command(seeded.orderId, { action: "HAND_OVER", reason: "Collected again", riderReference: "RIDER-3", occurredAt: at(), fulfillmentId: second.fulfillmentId });
    expect(await shipMovements(seeded.orderId)).toBe(2);
    await command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD-2", fulfillmentId: second.fulfillmentId });
    expect((await sliceOf(sliceB)).state).toBe("DELIVERED");
    expect(await earnings()).toBe(2);
    expect((await orderOf(seeded.orderId)).state).toBe("DELIVERED");
  });
});

describe("C2: one rule decides the payout hold across two-step resets, complaints and manual holds", () => {
  const HOUR = 3_600;
  let admin: StaffIdentity;

  beforeEach(async () => {
    admin = await staffIdentity("ADMIN");
    registry.setAdaptersForTests({ authAdmin: new FakeAuthAdminAdapter() });
  });

  /** A shop with a matured balance, a verified payout destination, and the order it earned on. */
  async function payableShop() {
    const seeded = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 20_000n, lines: [{ quantity: 1, unitPriceRwf: 20_000n }] }], state: "DISPATCHED", paid: true });
    await transaction(async (tx) => {
      await lockOrderAggregate(tx, seeded.orderId);
      await postDeliveryEarnings(tx, seeded.orderId, now());
    });
    advanceSeconds(169 * HOUR);
    const sellerId = seeded.sellerIds[0]!;
    const moment = now().getTime();
    await db().seller.update({
      where: { id: sellerId },
      data: {
        payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField("0788 123 457"), payoutDestinationMasked: "0788 ••• 457",
        payoutAccountHolderName: "Test Owner", payoutDestinationVersion: 1,
        payoutAccountUpdatedAt: new Date(moment - 72 * HOUR * 1000), payoutDestinationVerifiedAt: new Date(moment - 60 * HOUR * 1000),
      },
    });
    return { sellerId, orderId: seeded.orderId };
  }

  const held = async (sellerId: string) => (await sellerOf(sellerId)).payoutHoldActive;
  const complaint = (orderId: string, paused: boolean) =>
    setOrderComplaintPayoutPause(ops, { orderId, paused, reason: paused ? "Shopper reported a damaged item" : "Complaint settled" }, key(), null);
  const resetMfa = (sellerId: string) => resetVendorMfaByAdmin(admin, sellerId, { reason: "The owner lost their phone", requestId: randomUUID() });
  /** The owner signs in again with a password and a new authenticator code, after the reset. */
  async function recoverMfa(sellerId: string) {
    advanceSeconds(2);
    const moment = now();
    await markVendorMfaVerified({ ...(await vendorOf(sellerId)), passwordVerifiedAt: moment, totpVerifiedAt: moment }, randomUUID());
    expect((await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).mfaState).toBe("VERIFIED_REQUIRED");
  }
  const reserve = (sellerId: string) => reservePayout(finance, { sellerId }, key(), null);
  async function expectOnHold(sellerId: string) {
    expect(await held(sellerId)).toBe(true);
    const refusal = await reserve(sellerId).then(() => null, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(PayoutRefusal);
    expect((refusal as PayoutRefusal).payoutCode).toBe("PAYOUT_ON_HOLD");
  }

  it("(a) reset, complaint, recovery, release: the hold stays until the complaint is settled", async () => {
    const { sellerId, orderId } = await payableShop();
    expect(await held(sellerId)).toBe(false);

    await resetMfa(sellerId);
    await expectOnHold(sellerId);
    await complaint(orderId, true);
    await expectOnHold(sellerId);
    await recoverMfa(sellerId);
    // Two-step verification is back, but the complaint is still open.
    await expectOnHold(sellerId);
    await complaint(orderId, false);
    expect(await held(sellerId)).toBe(false);
    expect(await reserve(sellerId)).toMatchObject({ sellerId, state: "DRAFT", amountRwf: 18_000n });
  });

  it("(b) complaint, reset, release, recovery: the hold stays until two-step verification is back", async () => {
    const { sellerId, orderId } = await payableShop();

    await complaint(orderId, true);
    await expectOnHold(sellerId);
    await resetMfa(sellerId);
    await expectOnHold(sellerId);
    const release = await complaint(orderId, false);
    // The complaint is settled, but the owner has not enrolled again yet.
    expect(release.complaintPayoutHoldActive).toBe(false);
    expect(release.sellers).toEqual([{ sellerId, payoutHoldActive: true }]);
    await expectOnHold(sellerId);
    const event = await db().auditEvent.findFirstOrThrow({ where: { action: "ORDER_COMPLAINT_PAYOUT_PAUSE", entityId: orderId }, orderBy: { occurredAt: "desc" } });
    expect(event.afterSummary).toMatchObject({ complaintPayoutHoldActive: false, sellersReleased: [], sellersKeptOnHold: [sellerId] });
    await recoverMfa(sellerId);
    expect(await held(sellerId)).toBe(false);
    expect(await reserve(sellerId)).toMatchObject({ sellerId, state: "DRAFT", amountRwf: 18_000n });
  });

  it("recognizes a legacy MFA reset hold even when a complaint pause runs before MFA recovery", async () => {
    const { sellerId, orderId } = await payableShop();
    const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
    // Legacy build state: MFA reset set payoutHoldActive=true with holdAddedByMfaReset=true and no hold evaluation record.
    await db().sellerMembership.update({ where: { id: member.id }, data: { mfaState: "RECOVERY_PENDING", credentialEpoch: 2 } });
    await db().seller.update({ where: { id: sellerId }, data: { payoutHoldActive: true } });
    await db().auditEvent.create({
      data: {
        actorType: "STAFF",
        actorId: admin.staffId,
        entityType: "SellerMembership",
        entityId: member.id,
        action: "VENDOR_MFA_RESET",
        reason: "Legacy reset before upgrade",
        afterSummary: { mfaState: "RECOVERY_PENDING", credentialEpoch: 2, payoutHoldActive: true, holdAddedByMfaReset: true },
      },
    });
    await db().auditEvent.create({
      data: {
        actorType: "SYSTEM",
        actorId: null,
        entityType: "SellerMembership",
        entityId: member.id,
        action: "VENDOR_MFA_REVOKED",
        afterSummary: { credentialEpoch: 2, revokedAt: now().toISOString() },
      },
    });
    expect(await db().auditEvent.count({ where: { entityType: "seller", entityId: sellerId, action: "SELLER_PAYOUT_HOLD_EVALUATED" } })).toBe(0);

    await complaint(orderId, true);
    await expectOnHold(sellerId);
    await recoverMfa(sellerId);
    await expectOnHold(sellerId);
    await complaint(orderId, false);
    expect(await held(sellerId)).toBe(false);
    expect(await reserve(sellerId)).toMatchObject({ sellerId, state: "DRAFT", amountRwf: 18_000n });
  });

  it("(c) keeps a hold that was set before either began, through both cycles in either order", async () => {
    const { sellerId, orderId } = await payableShop();
    // Finance put the shop on hold by hand, for a reason of its own.
    await db().seller.update({ where: { id: sellerId }, data: { payoutHoldActive: true } });

    await resetMfa(sellerId);
    await complaint(orderId, true);
    await recoverMfa(sellerId);
    await expectOnHold(sellerId);
    await complaint(orderId, false);
    await expectOnHold(sellerId);

    await complaint(orderId, true);
    await resetMfa(sellerId);
    await complaint(orderId, false);
    await expectOnHold(sellerId);
    await recoverMfa(sellerId);
    await expectOnHold(sellerId);

    // Every evaluation is on record, numbered in order, and each one saw the manual hold.
    const records = (await db().auditEvent.findMany({ where: { entityType: "seller", entityId: sellerId, action: PAYOUT_HOLD_EVALUATED_ACTION } }))
      .map((e) => e.afterSummary as { sequence: number; manual: boolean; payoutHoldActive: boolean })
      .sort((x, y) => x.sequence - y.sequence);
    expect(records.length).toBeGreaterThan(0);
    expect(records.map((r) => r.sequence)).toEqual(records.map((_, i) => i + 1));
    expect(records.every((r) => r.manual && r.payoutHoldActive)).toBe(true);

    // Once the manual hold is lifted by hand, a later complaint cycle ends with the shop free.
    await db().seller.update({ where: { id: sellerId }, data: { payoutHoldActive: false } });
    await complaint(orderId, true);
    await expectOnHold(sellerId);
    await complaint(orderId, false);
    expect(await held(sellerId)).toBe(false);
    expect(await reserve(sellerId)).toMatchObject({ sellerId, state: "DRAFT" });
  });
});

describe("I1: HAND_OVER fails closed without a collected pickup for every shop", () => {
  it("refuses an order sold by shops that has no pickup stops, or lost one, and moves no stock", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [SHOP_A, SHOP_B], state: "PREPARING", allocations: "COMMITTED" });
    const [sliceA, sliceB] = seeded.vendorOrderIds as [string, string];
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-7" });
    const handOver = () => command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-7", occurredAt: at() });

    // No pickup was ever planned: nothing proves the rider holds the shops' goods.
    await expectDomainError(handOver(), "ACTION_NOT_ALLOWED");

    // Both planned and collected, then shop B's stop is cancelled by hand: still refused.
    await planStops(seeded.orderId);
    for (const slice of [sliceA, sliceB]) {
      await opsPickupOverride(ops, { orderId: seeded.orderId, vendorOrderId: slice, expectedOrderVersion: (await orderOf(seeded.orderId)).version, reason: "Rider confirmed by phone" }, key(), null);
    }
    await db().fulfillmentStop.update({ where: { id: (await stopOf(sliceB)).id }, data: { state: "CANCELLED" } });
    await expectDomainError(handOver(), "ACTION_NOT_ALLOWED");
    expect((await orderOf(seeded.orderId)).state).toBe("PREPARING");
    expect(await shipMovements(seeded.orderId)).toBe(0);
    for (const sellerId of [sellerA, sellerB]) expect(await allocationStates(seeded.orderId, sellerId)).toEqual(["COMMITTED"]);
    expect((await sliceOf(sliceA)).state).toBe("PICKED_UP");
  });

  it("still hands over an order of BeautyBOX's own goods that has no pickup stops", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [OWN], state: "PREPARING", allocations: "COMMITTED" });
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-7" });
    await command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-7", occurredAt: at() });
    expect((await orderOf(seeded.orderId)).state).toBe("DISPATCHED");
    expect(await allocationStates(seeded.orderId, seeded.sellerIds[0]!)).toEqual(["SHIPPED"]);
    expect((await sliceOf(seeded.vendorOrderIds[0]!)).state).toBe("IN_TRANSIT");
    await command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: at(), confirmationReference: "POD" });
    expect((await orderOf(seeded.orderId)).state).toBe("DELIVERED");
    expect((await sliceOf(seeded.vendorOrderIds[0]!)).state).toBe("DELIVERED");
  });

  it("refuses empty split trips even while another trip awaits redelivery", async () => {
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [sliceA, sliceB] = seeded.vendorOrderIds as [string, string];
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    const first = await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    await command(seeded.orderId, { action: "START_PREPARATION", reason: "Packing" });
    const empty = await splitOff(seeded.orderId, [sliceB]);
    const vendorB = await vendorOf(sellerB);
    await cancelVendorOrder({ type: "VENDOR", id: vendorB.membershipId }, { orderId: seeded.orderId, vendorOrderId: sliceB, expectedVersion: (await orderOf(seeded.orderId)).version, reason: "Out of stock" }, key(), null);
    // Shop B was more than half of the order, so the shopper is asked (F1) and chooses the rest.
    await deliverRemaining(seeded.orderId);
    await collect(seeded.orderId, sliceA, sellerA);
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-1" });
    await command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-1", occurredAt: at() });
    await command(seeded.orderId, { action: "RECORD_FAILED_ATTEMPT", reason: "Nobody home", occurredAt: at(), custody: "BEAUTYBOX", fulfillmentId: first.id });

    for (const cmd of [
      { action: "ASSIGN_RIDER" as const, reason: "Empty trip", riderReference: "RIDER-2", fulfillmentId: empty.fulfillmentId },
      { action: "HAND_OVER" as const, reason: "Empty trip", riderReference: "RIDER-2", occurredAt: at(), fulfillmentId: empty.fulfillmentId },
      { action: "RECORD_FAILED_ATTEMPT" as const, reason: "Empty trip", occurredAt: at(), custody: "RIDER" as const, fulfillmentId: empty.fulfillmentId },
      { action: "CONFIRM_DELIVERY" as const, reason: "Empty trip", occurredAt: at(), confirmationReference: "POD", fulfillmentId: empty.fulfillmentId },
    ]) {
      await expectDomainError(command(seeded.orderId, cmd), "ACTION_NOT_ALLOWED");
    }
    expect(await tripOf(empty.fulfillmentId)).toMatchObject({ state: "UNASSIGNED", riderReference: null, collectedAt: null });
    expect(await tripOf(first.id)).toMatchObject({ state: "FAILED_ATTEMPT" });
    await expectDomainError(
      command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Too early", occurredAt: at(), confirmationReference: "POD", fulfillmentId: first.id }),
      "ACTION_NOT_ALLOWED",
    );
  });
});

describe("I2: cancelling a whole order with pickup stops", () => {
  it("refuses once a rider has collected a shop's items, and changes nothing", async () => {
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    await collect(seeded.orderId, sliceA, sellerA);
    const stopsOf = () => db().fulfillmentStop.findMany({ where: { orderId: seeded.orderId }, orderBy: { id: "asc" } });
    const before = { order: await orderOf(seeded.orderId), stops: await stopsOf(), audits: await db().auditEvent.count() };

    await expectDomainError(command(seeded.orderId, { action: "CANCEL", reason: "The customer changed their mind" }), "ACTION_NOT_ALLOWED");
    expect(await orderOf(seeded.orderId)).toEqual(before.order);
    expect(await stopsOf()).toEqual(before.stops);
    expect(await db().auditEvent.count()).toBe(before.audits);
    expect(await allocationStates(seeded.orderId, sellerA)).toEqual(["COMMITTED"]);
    expect(await db().refundCase.count({ where: { orderId: seeded.orderId } })).toBe(0);

    // The same rule without stops: a shop slice already picked up or on its way.
    for (const state of ["PICKED_UP", "IN_TRANSIT"] as const) {
      const legacy = await seedThirdPartyOrder({ sellers: [SHOP_A, SHOP_B], state: "PREPARING", allocations: "COMMITTED" });
      await db().vendorOrder.update({ where: { id: legacy.vendorOrderIds[0]! }, data: { state } });
      await expectDomainError(command(legacy.orderId, { action: "CANCEL", reason: "The customer changed their mind" }), "ACTION_NOT_ALLOWED");
      expect((await orderOf(legacy.orderId)).state).toBe("PREPARING");
    }
  });

  it("cancels every pickup stop, clears the stored codes and leaves no rider brief", async () => {
    const seeded = await bag([OWN, SHOP_A, SHOP_B]);
    const [, sliceA, sliceB] = seeded.vendorOrderIds as [string, string, string];
    const [, sellerA] = seeded.sellerIds as [string, string, string];
    await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    const codeA = await codeOf(sliceA);
    expect((await stopOf(sliceB)).pickupCodeEncrypted).not.toBeNull();
    const stopsOf = () => db().fulfillmentStop.findMany({ where: { orderId: seeded.orderId }, orderBy: { id: "asc" } });
    const before = await stopsOf();
    expect(before.map((s) => s.state).sort()).toEqual(["PENDING_PACK", "PENDING_PACK", "READY_FOR_PICKUP"]);
    expect((await getDispatchBrief(ops, seeded.orderId)).text).toContain(formatSpacedPickupCode(codeA));

    await command(seeded.orderId, { action: "CANCEL", reason: "The customer changed their mind" });
    expect((await orderOf(seeded.orderId)).state).toBe("CANCELLED");
    const after = await stopsOf();
    expect(after).toHaveLength(3);
    for (const [index, stop] of after.entries()) {
      expect(stop).toMatchObject({ state: "CANCELLED", pickupCodeEncrypted: null, collectedAt: null });
      expect(stop.version).toBe(before[index]!.version + 1);
    }
    // No stop, address or code is shown for a cancelled order, and no code can collect anything.
    await expectDomainError(getDispatchBrief(ops, seeded.orderId), "ACTION_NOT_ALLOWED");
    await expectDomainError(
      confirmStopPickupByCode(await vendorOf(sellerA), { orderId: seeded.orderId, vendorOrderId: sliceA, code: "0000" }, key(), null),
      "ACTION_NOT_ALLOWED",
    );
    expect(await db().fulfillmentStop.count({ where: { orderId: seeded.orderId, state: { not: "CANCELLED" } } })).toBe(0);
  });

  it("resets rider assignments on both primary and secondary split trips when cancelling", async () => {
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [, sliceB] = seeded.vendorOrderIds as [string, string];
    const first = await planStops(seeded.orderId);
    await command(seeded.orderId, { action: "START_PREPARATION", reason: "Packing" });
    const second = await splitOff(seeded.orderId, [sliceB]);
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "First rider", riderReference: "RIDER-1", fulfillmentId: first.id });
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Second rider", riderReference: "RIDER-2", fulfillmentId: second.fulfillmentId });

    await command(seeded.orderId, { action: "CANCEL", reason: "Customer cancelled before pickup" });
    expect(await tripOf(first.id)).toMatchObject({ state: "UNASSIGNED", riderReference: null });
    expect(await tripOf(second.fulfillmentId)).toMatchObject({ state: "UNASSIGNED", riderReference: null });
  });
});

describe("I3: command timeouts and the stock lock order", () => {
  it("sets the lock and statement timeouts before the first lock of HAND_OVER and of CANCEL", async () => {
    const handed = await seedThirdPartyOrder({ sellers: [OWN], state: "PREPARING", allocations: "COMMITTED" });
    await command(handed.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-7" });
    const cancelled = await bag([SHOP_A]);
    await planStops(cancelled.orderId);
    const runs = [
      await sqlOf(() => command(handed.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-7", occurredAt: at() })),
      await sqlOf(() => command(cancelled.orderId, { action: "CANCEL", reason: "The customer changed their mind" })),
    ];
    for (const queries of runs) {
      const lockTimeout = firstIndex(queries, /SET LOCAL lock_timeout = '5s'/);
      const statementTimeout = firstIndex(queries, /SET LOCAL statement_timeout = '15s'/);
      const firstLock = firstIndex(queries, /FOR UPDATE/);
      expect(lockTimeout).toBeGreaterThanOrEqual(0);
      expect(statementTimeout).toBeGreaterThanOrEqual(0);
      expect(firstLock).toBeGreaterThan(Math.max(lockTimeout, statementTimeout));
    }
    expect((await orderOf(handed.orderId)).state).toBe("DISPATCHED");
    expect((await orderOf(cancelled.orderId)).state).toBe("CANCELLED");
  });

  it("HAND_OVER locks trips and stops, then this trip's committed allocations, then their lots, before stock moves", async () => {
    const seeded = await bag([OWN, SHOP_A]);
    const [, sliceA] = seeded.vendorOrderIds as [string, string];
    const [, sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    await command(seeded.orderId, { action: "START_PREPARATION", reason: "Packing" });
    await collect(seeded.orderId, sliceA, sellerA);
    await command(seeded.orderId, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-7" });

    const queries = await sqlOf(() => command(seeded.orderId, { action: "HAND_OVER", reason: "Handed to rider", riderReference: "RIDER-7", occurredAt: at() }));
    const order = firstIndex(queries, /FROM commerce\.orders WHERE[\s\S]*FOR UPDATE/);
    const trips = firstIndex(queries, /FROM commerce\.fulfillments WHERE[\s\S]*ORDER BY id FOR UPDATE/);
    const stops = firstIndex(queries, /FROM commerce\.fulfillment_stops WHERE[\s\S]*ORDER BY id FOR UPDATE/);
    const allocations = firstIndex(queries, /FROM commerce\.allocations[\s\S]*state = 'COMMITTED'[\s\S]*ORDER BY id FOR UPDATE/);
    const lots = firstIndex(queries, /FROM commerce\.inventory_lots WHERE[\s\S]*ORDER BY id FOR UPDATE/);
    const stockMove = firstIndex(queries, /UPDATE commerce\.inventory_lots/);
    for (const index of [order, trips, stops, allocations, lots, stockMove]) expect(index).toBeGreaterThanOrEqual(0);
    expect(order).toBeLessThan(trips);
    expect(trips).toBeLessThan(stops);
    expect(stops).toBeLessThan(allocations);
    expect(allocations).toBeLessThan(lots);
    expect(lots).toBeLessThan(stockMove);
    expect(await shipMovements(seeded.orderId)).toBe(2);
  });
});

describe("I4: the shop's right to act is checked again under the seller lock", () => {
  /** Resolves once some session is waiting for a row lock: the command under test, queued behind the blocker. */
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
   * Runs `attempt` while another transaction holds the order and the shop (in DR-011 order), lets
   * that transaction make `change` and commit only once the attempt is queued behind it, and
   * returns the error the attempt ended with (null when it succeeded).
   */
  async function raceAgainst(orderId: string, sellerId: string, change: (tx: Tx) => Promise<unknown>, attempt: () => Promise<unknown>) {
    let locked!: () => void;
    let release!: () => void;
    const hasLocks = new Promise<void>((resolve) => (locked = resolve));
    const mayCommit = new Promise<void>((resolve) => (release = resolve));
    const blocker = transaction(async (tx) => {
      await lockOrderAggregate(tx, orderId);
      await lockSellers(tx, [sellerId]);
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

  it("refuses an accept that was waiting while the shop was suspended", async () => {
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    const vendor = await vendorOf(sellerA);
    const { version } = await orderOf(seeded.orderId);
    const audits = await db().auditEvent.count();

    const error = await raceAgainst(
      seeded.orderId,
      sellerA,
      (tx) => tx.seller.update({ where: { id: sellerA }, data: { status: "SUSPENDED", isPaused: true } }),
      () => acceptVendorOrder(vendor, { orderId: seeded.orderId, vendorOrderId: sliceA, expectedOrderVersion: version }, key(), null),
    );
    expect(error).toMatchObject({ code: "FORBIDDEN" });
    expect((await sliceOf(sliceA)).state).toBe("PAID_PENDING_ACCEPT");
    expect((await orderOf(seeded.orderId)).version).toBe(version);
    expect(await db().auditEvent.count()).toBe(audits);
  });

  it("refuses a pickup code or a ready mark that was waiting while the member's access was revoked, and counts no guess", async () => {
    const seeded = await bag([SHOP_A, SHOP_B]);
    const [sliceA, sliceB] = seeded.vendorOrderIds as [string, string];
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    const vendor = await vendorOf(sellerA);
    const code = await codeOf(sliceA);
    const { version } = await orderOf(seeded.orderId);

    // A two-step reset lands first: a new credential epoch, recovery pending.
    const reset = await raceAgainst(
      seeded.orderId,
      sellerA,
      (tx) => tx.sellerMembership.update({ where: { id: vendor.membershipId }, data: { mfaState: "RECOVERY_PENDING", credentialEpoch: { increment: 1 } } }),
      () => confirmStopPickupByCode(vendor, { orderId: seeded.orderId, vendorOrderId: sliceA, code }, key(), null),
    );
    expect(reset).toMatchObject({ code: "FORBIDDEN" });
    expect(await stopOf(sliceA)).toMatchObject({ state: "READY_FOR_PICKUP", pickupCodeAttempts: 0 });
    expect((await stopOf(sliceA)).pickupCodeEncrypted).not.toBeNull();
    expect((await sliceOf(sliceA)).state).toBe("READY_FOR_PICKUP");
    expect((await orderOf(seeded.orderId)).version).toBe(version);

    // The same for a member switched off while "mark ready" waited.
    const other = await vendorOf(sellerB);
    await accept(seeded.orderId, sliceB, other);
    const current = await orderOf(seeded.orderId);
    const off = await raceAgainst(
      seeded.orderId,
      sellerB,
      (tx) => tx.sellerMembership.update({ where: { id: other.membershipId }, data: { isActive: false } }),
      () => markVendorOrderReady(other, { orderId: seeded.orderId, vendorOrderId: sliceB, expectedOrderVersion: current.version }, key(), null),
    );
    expect(off).toMatchObject({ code: "FORBIDDEN" });
    expect((await sliceOf(sliceB)).state).toBe("ACCEPTED");
    expect((await stopOf(sliceB)).state).toBe("PENDING_PACK");
  });
});

describe("M2: a pickup code request is idempotent and never stored", () => {
  /** Every string held anywhere in a value. */
  function strings(value: unknown): string[] {
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value.flatMap(strings);
    if (value && typeof value === "object" && !(value instanceof Date)) return Object.values(value).flatMap(strings);
    return [];
  }

  it("returns the same pickup for the same key, refuses the key for another code, and keeps the code out of every record and log", async () => {
    const seeded = await bag();
    const [sliceA, sliceB] = seeded.vendorOrderIds as [string, string];
    const [sellerA, sellerB] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    await acceptAndPack(seeded.orderId, sliceA, sellerA);
    const vendor = await vendorOf(sellerA);
    const code = await codeOf(sliceA);
    const logged: unknown[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args) => void logged.push(...args));
    const pickupKey = key();
    const guess = (value: string, idempotencyKey: string) =>
      confirmStopPickupByCode(vendor, { orderId: seeded.orderId, vendorOrderId: sliceA, code: value }, idempotencyKey, "req-pickup");

    const first = await guess(code, pickupKey);
    expect(first).toMatchObject({ vendorOrderId: sliceA, state: "PICKED_UP", stopState: "COLLECTED" });
    const settled = {
      order: await orderOf(seeded.orderId), slice: await sliceOf(sliceA), stop: await stopOf(sliceA),
      audits: await db().auditEvent.count(), keys: await db().idempotencyRecord.count(),
    };
    expect(await auditCount("STOP_PICKED_UP")).toBe(1);

    // The same request again (a retry after a lost answer): the same result, and nothing written twice.
    expect(await guess(code, pickupKey)).toEqual(first);
    // The code as the rider's brief spaces it is the same request too.
    expect(await guess(formatSpacedPickupCode(code), pickupKey)).toEqual(first);
    // The same key for a different code is a different request.
    await expectDomainError(guess(wrongCodeFor(code), pickupKey), "IDEMPOTENCY_CONFLICT");

    expect(await orderOf(seeded.orderId)).toEqual(settled.order);
    expect(await sliceOf(sliceA)).toEqual(settled.slice);
    expect(await stopOf(sliceA)).toEqual(settled.stop);
    expect(settled.stop.pickupCodeAttempts).toBe(0);
    expect(await db().auditEvent.count()).toBe(settled.audits);
    expect(await auditCount("STOP_PICKED_UP")).toBe(1);
    expect(await db().idempotencyRecord.count()).toBe(settled.keys);

    // A wrong guess on another stop, sent twice with one key, is one guess and writes no audit record.
    await acceptAndPack(seeded.orderId, sliceB, sellerB);
    const vendorB = await vendorOf(sellerB);
    const codeB = await codeOf(sliceB);
    const wrongKey = key();
    const wrong = () => confirmStopPickupByCode(vendorB, { orderId: seeded.orderId, vendorOrderId: sliceB, code: wrongCodeFor(codeB) }, wrongKey, null);
    const auditsBeforeWrong = await db().auditEvent.count();
    await expectDomainError(wrong(), "VALIDATION_ERROR");
    await expectDomainError(wrong(), "VALIDATION_ERROR");
    expect((await stopOf(sliceB)).pickupCodeAttempts).toBe(1);
    // That key then cannot carry the right code: a new request needs a new key.
    await expectDomainError(confirmStopPickupByCode(vendorB, { orderId: seeded.orderId, vendorOrderId: sliceB, code: codeB }, wrongKey, null), "IDEMPOTENCY_CONFLICT");
    expect(await stopOf(sliceB)).toMatchObject({ state: "READY_FOR_PICKUP", pickupCodeAttempts: 1 });
    expect(await db().auditEvent.count()).toBe(auditsBeforeWrong);

    // Neither code is held, as typed, embedded or spaced, in any audit record, idempotency record or log line.
    const audits = await db().auditEvent.findMany();
    const idempotency = await db().idempotencyRecord.findMany();
    const withoutIds = (value: string) =>
      value
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "")
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "");
    for (const record of idempotency) {
      expect(record.keyHash).toMatch(/^[0-9a-f]{64}$/);
      expect(record.requestHash).toMatch(/^[0-9a-f]{64}$/);
    }
    const withoutDigests = idempotency.map(({ keyHash: _keyHash, requestHash: _requestHash, ...rest }) => rest);
    const kept = [...strings(audits), ...strings(withoutDigests), ...strings(logged)];
    for (const secret of [code, codeB, wrongCodeFor(code), wrongCodeFor(codeB)]) {
      expect(kept).not.toContain(secret);
      expect(kept.some((value) => withoutIds(value).includes(secret))).toBe(false);
      expect(kept.some((value) => value.includes(formatSpacedPickupCode(secret)))).toBe(false);
    }
    const fieldNames = audits.flatMap((e) => [...Object.keys(e.beforeSummary ?? {}), ...Object.keys(e.afterSummary ?? {})]);
    expect(fieldNames.some((name) => /code/i.test(name))).toBe(false);
    // The idempotency record keeps a hash of the request, which is not the stop's stored code hash.
    const pickups = idempotency.filter((record) => record.scope.includes(":stop-pickup:"));
    expect(pickups).toHaveLength(2);
    const storedHashes = [settled.stop.pickupCodeHash, (await stopOf(sliceB)).pickupCodeHash];
    for (const record of pickups) expect(storedHashes).not.toContain(record.requestHash);
  });
});
