import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { acceptVendorOrder, ensureStopsForOrder } from "@/modules/fulfillment/stops";
import { isSellerSellable } from "@/modules/inventory/eligibility";
import { cancelVendorOrder } from "@/modules/orders/slice-commands";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import { applyVendorDecision } from "@/modules/staff/vendors";
import { requireEligibleVendorContext, type VendorContext } from "@/modules/vendors/identity";
import { SELF_PAUSE_REASON, getVendorShopStatus, setVendorShopState } from "@/modules/vendors/shop-status";
import { db, transaction } from "@/server/db";
import { hasNonTransactionalSql } from "../../scripts/lib/ops-target";
import { drainJobs, expectDomainError, key, ownerQuery, resetDatabase, seedShop } from "./harness";
import { approvedVendor, seedThirdPartyOrder, setMarketplaceForTests, staffIdentity } from "./vendor-helpers";

// DR-214: the owner of an approved shop pauses it and opens it again. A paused shop is hidden from shoppers, and
// the orders shoppers have already paid for go on. Migration 20261230200000_phase2_shop_pause.

const CONTACT = "contact@example.test";
const MIGRATION = "prisma/migrations/20261230200000_phase2_shop_pause/migration.sql";

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
});

const contextOf = (authUserId: string): Promise<VendorContext> =>
  requireEligibleVendorContext({ cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": `${authUserId}:aal2` }) });

async function shop() {
  const vendor = await approvedVendor();
  await db().seller.update({ where: { id: vendor.sellerId }, data: { contactEmail: CONTACT } });
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId: vendor.sellerId } });
  const ctx = await contextOf(member.authUserId);
  const seller = () => db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
  const set = async (state: "OPEN" | "PAUSED", over: { version?: number; token?: string } = {}) =>
    setVendorShopState(ctx, { state, expectedVersion: over.version ?? (await seller()).version }, over.token ?? key(), null);
  const notices = (eventType: string) => db().vendorNotification.findMany({ where: { sellerId: vendor.sellerId, eventType } });
  return { vendor, member, ctx, seller, set, notices };
}

describe("pausing and opening the shop", () => {
  it("pauses the shop, marks it as the owner's, tells the owner and the contact address, and a replay changes nothing", async () => {
    const { vendor, member, ctx, seller, set, notices } = await shop();
    const before = await seller();
    expect(await getVendorShopStatus(ctx)).toEqual({ state: "OPEN", version: before.version });

    const token = key();
    const paused = await set("PAUSED", { token });
    expect(paused).toEqual({ state: "PAUSED", version: before.version + 1 });
    expect(await seller()).toMatchObject({ isPaused: true, pauseReason: SELF_PAUSE_REASON, version: before.version + 1 });
    expect((await seller()).ownerPausedAt).toBeInstanceOf(Date);
    expect((await notices("VENDOR_SHOP_PAUSED")).map((n) => n.recipientEmail).sort()).toEqual([member.email, CONTACT].sort());
    const events = await db().auditEvent.findMany({ where: { entityId: vendor.sellerId, action: "VENDOR_PAUSED_BY_OWNER" } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorType: "VENDOR", actorId: member.id });
    expect(events[0]!.afterSummary).toMatchObject({ isPaused: true, version: before.version + 1 });

    // The same request again: no second change, no second notice, no second audit event.
    expect(await set("PAUSED", { token, version: before.version })).toEqual(paused);
    expect(await notices("VENDOR_SHOP_PAUSED")).toHaveLength(2);
    expect(await db().auditEvent.count({ where: { entityId: vendor.sellerId, action: "VENDOR_PAUSED_BY_OWNER" } })).toBe(1);
    expect((await seller()).version).toBe(before.version + 1);

    await drainJobs();
    const sent = await db().vendorNotification.findMany({ where: { eventType: "VENDOR_SHOP_PAUSED", state: "SENT" } });
    expect(sent).toHaveLength(2);
  });

  it("opens the shop again and tells the owner and the contact address", async () => {
    const { vendor, member, seller, set, notices } = await shop();
    await set("PAUSED");
    const opened = await set("OPEN");
    expect(opened.state).toBe("OPEN");
    expect(await seller()).toMatchObject({ isPaused: false, pauseReason: null, ownerPausedAt: null });
    expect((await notices("VENDOR_SHOP_OPENED")).map((n) => n.recipientEmail).sort()).toEqual([member.email, CONTACT].sort());
    expect(await db().auditEvent.count({ where: { entityId: vendor.sellerId, action: "VENDOR_OPENED_BY_OWNER" } })).toBe(1);
  });

  it("hides the shop from shoppers while it is paused and queues the photo check only when that changes", async () => {
    const { vendor, seller, set } = await shop();
    await setMarketplaceForTests(true);
    await db().seller.update({ where: { id: vendor.sellerId }, data: { visibleToShoppers: true } });
    const settings = { marketplaceEnabled: true };
    expect(isSellerSellable(await seller(), settings)).toBe(true);
    const syncs = () => db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: vendor.sellerId } });

    await set("PAUSED");
    expect(isSellerSellable(await seller(), settings)).toBe(false);
    expect(await syncs()).toBe(1);
    await set("OPEN");
    expect(isSellerSellable(await seller(), settings)).toBe(true);
    expect(await syncs()).toBe(2);

    // A shop shoppers cannot see anyway queues nothing.
    await db().seller.update({ where: { id: vendor.sellerId }, data: { visibleToShoppers: false } });
    await set("PAUSED");
    expect(await syncs()).toBe(2);
  });

  it("refuses a stale version, a change to the state it is already in, and a pause that BeautyBOX set", async () => {
    const { vendor, seller, set } = await shop();
    const before = await seller();
    await expect(set("PAUSED", { version: before.version + 1 })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(set("OPEN")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    await set("PAUSED");
    await expect(set("PAUSED")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });

    // A pause that BeautyBOX set cannot be undone by the shop, even when it carries the same words.
    await db().seller.update({ where: { id: vendor.sellerId }, data: { ownerPausedAt: null, pauseReason: SELF_PAUSE_REASON } });
    await expect(set("OPEN")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringContaining("BeautyBOX paused") });
    expect(await seller()).toMatchObject({ isPaused: true });
  });

  it("is for the owner of an approved shop only, and a suspended shop cannot change itself", async () => {
    const { vendor, ctx, seller, set } = await shop();
    await expect(setVendorShopState({ ...ctx, sellerStatus: "DRAFT" }, { state: "PAUSED", expectedVersion: 1 }, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db().seller.update({ where: { id: vendor.sellerId }, data: { status: "SUSPENDED", isPaused: true, pauseReason: "Complaint." } });
    await expect(set("OPEN")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(set("PAUSED")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await seller()).toMatchObject({ status: "SUSPENDED", isPaused: true, ownerPausedAt: null });
  });

  it("is undone by BeautyBOX's own decisions: suspending a paused shop clears the owner's mark, resuming opens it", async () => {
    const { vendor, seller, set } = await shop();
    await set("PAUSED");
    const staff = await staffIdentity("OPERATIONS");
    const detail = (decision: "SUSPEND" | "RESUME") => async () =>
      applyVendorDecision(staff, vendor.sellerId, { expectedVersion: (await seller()).version, decision, reason: "Checked" }, key(), null);
    await detail("SUSPEND")();
    expect(await seller()).toMatchObject({ status: "SUSPENDED", isPaused: true, pauseReason: "Checked", ownerPausedAt: null });
    await detail("RESUME")();
    expect(await seller()).toMatchObject({ status: "APPROVED", isPaused: false, pauseReason: null, ownerPausedAt: null });
  });
});

describe("a shop its owner paused still handles the orders shoppers have paid for", () => {
  const ACCESS_PAUSED = "Your access to this shop is paused.";

  /** The signed-in owner of a shop, as the seller app sends it. */
  async function vendorOf(sellerId: string): Promise<VendorContext> {
    const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId }, include: { seller: true } });
    return {
      authUserId: member.authUserId, email: member.email, membershipId: member.id, sellerId: member.sellerId, role: member.role,
      mfaState: member.mfaState, sellerStatus: member.seller.status, sellerSlug: member.seller.slug, sessionId: randomUUID(),
      credentialEpoch: member.credentialEpoch, aal: "aal2", amrMethods: ["password", "totp"], passwordVerifiedAt: null, totpVerifiedAt: null,
      firstFactor: "password", oauthVerifiedAt: null, providers: ["email"], ipHash: "test", userAgentHash: "test",
    };
  }

  /** A paid order of one shop, with the pickup stop planned. */
  async function paidOrder() {
    const seeded = await seedThirdPartyOrder({
      sellers: [{ subtotalRwf: 4_200n, lines: [{ quantity: 2, unitPriceRwf: 2_100n }], legDeliveryRwf: 1_500n }], state: "PAID", allocations: "COMMITTED",
    });
    await transaction(async (tx) => {
      await setCommandTimeouts(tx);
      await lockOrderAggregate(tx, seeded.orderId);
      const fulfillment = await ensurePrimaryFulfillment(tx, seeded.orderId);
      await ensureStopsForOrder(tx, seeded.orderId, fulfillment.id);
    });
    const sellerId = seeded.sellerIds[0]!;
    return { orderId: seeded.orderId, sellerId, vendorOrderId: seeded.vendorOrderIds[0]!, vendor: await vendorOf(sellerId) };
  }
  const orderVersion = async (orderId: string) => (await db().order.findUniqueOrThrow({ where: { id: orderId } })).version;
  const sliceState = async (id: string) => (await db().vendorOrder.findUniqueOrThrow({ where: { id } })).state;
  const accept = async (who: VendorContext, orderId: string, vendorOrderId: string) =>
    acceptVendorOrder(who, { orderId, vendorOrderId, expectedOrderVersion: await orderVersion(orderId) }, key(), null);
  const pausedBy = (sellerId: string, who: "OWNER" | "BEAUTYBOX") =>
    db().seller.update({ where: { id: sellerId }, data: who === "OWNER"
      ? { isPaused: true, pauseReason: SELF_PAUSE_REASON, ownerPausedAt: new Date() }
      : { isPaused: true, pauseReason: "Complaint", ownerPausedAt: null } });

  it("lets it accept an order after its owner paused it, but not after BeautyBOX paused it", async () => {
    const { orderId, sellerId, vendorOrderId, vendor } = await paidOrder();

    await pausedBy(sellerId, "BEAUTYBOX");
    await expectDomainError(accept(vendor, orderId, vendorOrderId), "FORBIDDEN").then((error) => expect((error as Error).message).toBe(ACCESS_PAUSED));
    expect(await sliceState(vendorOrderId)).toBe("PAID_PENDING_ACCEPT");

    await pausedBy(sellerId, "OWNER");
    await accept(vendor, orderId, vendorOrderId);
    expect(await sliceState(vendorOrderId)).toBe("ACCEPTED");
  });

  it("lets it cancel an order it cannot fill, while the owner's pause is the only reason it is paused", async () => {
    const { orderId, sellerId, vendorOrderId, vendor } = await paidOrder();
    const cancel = async () => cancelVendorOrder(vendor, { orderId, vendorOrderId, expectedVersion: await orderVersion(orderId), reason: "Out of stock" }, key(), null);

    await pausedBy(sellerId, "BEAUTYBOX");
    await expectDomainError(cancel(), "FORBIDDEN").then((error) => expect((error as Error).message).toBe(ACCESS_PAUSED));
    expect(await sliceState(vendorOrderId)).toBe("PAID_PENDING_ACCEPT");

    await pausedBy(sellerId, "OWNER");
    expect(await cancel()).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
  });

  it("does not let the owner's mark override a suspension or a switched-off shop", async () => {
    const { orderId, sellerId, vendorOrderId, vendor } = await paidOrder();
    await pausedBy(sellerId, "OWNER");
    for (const [name, data, undo] of [
      ["suspended", { status: "SUSPENDED" as const }, { status: "APPROVED" as const }],
      ["switched off", { isActive: false }, { isActive: true }],
    ] as const) {
      await db().seller.update({ where: { id: sellerId }, data });
      await expectDomainError(accept(vendor, orderId, vendorOrderId), "FORBIDDEN").then((error) => expect((error as Error).message, name).toBe(ACCESS_PAUSED));
      await db().seller.update({ where: { id: sellerId }, data: undo });
    }
    expect(await sliceState(vendorOrderId)).toBe("PAID_PENDING_ACCEPT");
  });
});

describe("migration 20261230200000_phase2_shop_pause", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("runs in one transaction, takes its lock first with NOWAIT and only adds", () => {
    expect(hasNonTransactionalSql(sql)).toBe(false);
    const lock = sql.search(/^LOCK TABLE commerce\.sellers IN ACCESS EXCLUSIVE MODE NOWAIT;/m);
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(sql.search(/^\s*ALTER\b/m)).toBeGreaterThan(lock);
    expect(sql).not.toMatch(/DROP|RENAME|ALTER COLUMN|SET NOT NULL|TRUNCATE|DELETE/i);
  });

  it("adds a nullable column that is empty for every existing shop, and a paused shop is the only one that may set it", async () => {
    const vendor = await approvedVendor();
    const { rows } = await ownerQuery("SELECT owner_paused_at FROM commerce.sellers WHERE id = $1", [vendor.sellerId]);
    expect(rows[0].owner_paused_at).toBeNull();
    await expect(ownerQuery("UPDATE commerce.sellers SET owner_paused_at = now() WHERE id = $1", [vendor.sellerId]))
      .rejects.toMatchObject({ code: "23514", constraint: "sellers_owner_paused_check" });
    await ownerQuery("UPDATE commerce.sellers SET is_paused = true, owner_paused_at = now() WHERE id = $1", [vendor.sellerId]);
    // Opening the shop without clearing the mark is refused too.
    await expect(ownerQuery("UPDATE commerce.sellers SET is_paused = false WHERE id = $1", [vendor.sellerId]))
      .rejects.toMatchObject({ code: "23514", constraint: "sellers_owner_paused_check" });
  });
});
