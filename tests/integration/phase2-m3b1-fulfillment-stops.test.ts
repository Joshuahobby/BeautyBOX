import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, transaction } from "@/server/db";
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
import { cancelVendorOrder } from "@/modules/orders/slice-commands";
import { vendorOrderReference } from "@/modules/orders/vendor-orders";
import { now } from "@/modules/shared/clock";
import { lockOrderAggregate } from "@/modules/shared/locks";
import type { StaffIdentity } from "@/modules/staff/identity";
import type { VendorContext } from "@/modules/vendors/identity";
import { seedThirdPartyOrder, staffIdentity, type ThirdPartySellerSeed } from "./vendor-helpers";
import { expectDomainError, key, resetDatabase, seedShop } from "./harness";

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
        await lockOrderAggregate(tx, seeded.orderId);
        await ensureStopsForOrder(tx, seeded.orderId, otherTrip.id);
      }),
      "NOT_FOUND",
    );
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
  it("collects a ready stop for Operations with an audited reason", async () => {
    const seeded = await bag();
    const [sliceA] = seeded.vendorOrderIds as [string, string];
    const [sellerA] = seeded.sellerIds as [string, string];
    await planStops(seeded.orderId);
    const override = async (staff: StaffIdentity, reason: string, expectedOrderVersion?: number) =>
      opsPickupOverride(staff, { orderId: seeded.orderId, vendorOrderId: sliceA, expectedOrderVersion: expectedOrderVersion ?? (await orderOf(seeded.orderId)).version, reason }, key(), "req-override");

    // Not packed yet: there is nothing to collect.
    await accept(seeded.orderId, sliceA, ops);
    await expectDomainError(override(ops, "Shop phone is offline"), "ACTION_NOT_ALLOWED");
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
    expect((await stopOf(sliceB)).state).toBe("PENDING_PACK");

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
