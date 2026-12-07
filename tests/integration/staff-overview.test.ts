import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { createOffers } from "@/modules/catalog/offers";
import { attentionCounts, counterLanes, promotionOverview, promotions, salesOverview, shelfLevels } from "@/modules/staff/overview";
import type { StaffIdentity } from "@/modules/staff/identity";
import { PHONES, addToCart, advanceSeconds, drainJobs, key, newCustomer, pay, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";

// Staff overview projections: sales from confirmed payments only, the counter in order of
// waiting time without contact details, and the shelf lowest stock first.

let shop: Shop;
let ops: StaffIdentity;

async function staff(role: "ADMIN" | "OPERATIONS"): Promise<StaffIdentity> {
  const authUserId = randomUUID();
  const m = await db().staffMember.create({ data: { authUserId, email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`, displayName: `Overview ${role}`, role } });
  return { staffId: m.id, authUserId, role: m.role, displayName: m.displayName, email: m.email, roleVersion: m.roleVersion };
}

async function paidOrder(variantId: string, qty = 1) {
  const customer = await newCustomer();
  await addToCart(customer, variantId, qty);
  const { attemptId } = await pay(customer, await readyCheckout(customer));
  await drainJobs();
  await settleAndDrain(6);
  const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  return db().order.findUniqueOrThrow({ where: { id: attempt.orderId } });
}

async function command(orderId: string, cmd: Record<string, unknown>) {
  const { version } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  await applyOrderCommand(ops, orderId, { ...cmd, expectedVersion: version } as OrderCommand, key(), null);
}

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  ops = await staff("OPERATIONS");
});

describe("sales overview", () => {
  it("counts confirmed payments only, with units, product, category and brand", async () => {
    const order = await paidOrder(shop.cleanser.id, 2);
    expect(order.state).toBe("PAID");
    // A checkout that is never paid must not count.
    const unpaid = await newCustomer();
    await addToCart(unpaid, shop.lipBrownie.id, 1);
    await readyCheckout(unpaid);

    const sales = await salesOverview("7d", now());
    expect(sales.current).toEqual({ revenueRwf: Number(order.totalRwf), orders: 1, units: 2 });
    expect(sales.previous).toEqual({ revenueRwf: 0, orders: 0, units: 0 });
    expect(sales.demoOrders).toBe(1);
    expect(sales.products).toEqual([expect.objectContaining({ title: "Test Cleanser", brand: "Test Brand", category: "Skincare", units: 2, revenueRwf: 30000 })]);
    expect(sales.categories).toEqual([{ name: "Skincare", units: 2 }]);
    expect(sales.brands).toEqual([expect.objectContaining({ brand: "Test Brand", units: 2, revenueRwf: 30000, previousUnits: 0 })]);
    expect(sales.series.orders.reduce((a, b) => a + b, 0)).toBe(1);
  });

  it("leaves out cancelled orders", async () => {
    const order = await paidOrder(shop.cleanser.id);
    await command(order.id, { action: "CANCEL", reason: "Customer changed their mind" });
    const sales = await salesOverview("7d", now());
    expect(sales.current.orders).toBe(0);
  });

  it("moves last week's sales into the comparison period", async () => {
    await paidOrder(shop.cleanser.id);
    advanceSeconds(7 * 24 * 3600);
    const sales = await salesOverview("7d", now());
    expect(sales.current.orders).toBe(0);
    expect(sales.previous.orders).toBe(1);
  });
});

describe("the counter", () => {
  it("lists paid orders oldest first, flags long waits and carries no contact details", async () => {
    const first = await paidOrder(shop.cleanser.id);
    const second = await paidOrder(shop.lipBrownie.id, 2);
    advanceSeconds(31 * 60);

    const lanes = await counterLanes(now());
    const paid = lanes.find((l) => l.key === "PAID")!;
    expect(paid.count).toBe(2);
    expect(paid.tickets.map((t) => t.reference)).toEqual([first.reference, second.reference]);
    expect(paid.tickets[0]).toMatchObject({ flagged: true, itemCount: 1, items: "Test Cleanser", isDemo: true });
    expect(paid.tickets[1]!.items).toBe("Test Lip · Brownie ×2");
    const serialized = JSON.stringify(lanes);
    expect(serialized).not.toContain("Test Recipient");
    expect(serialized).not.toContain("788555111");
    expect(serialized).not.toContain("buyer@example.com");
  });

  it("follows an order from preparing to delivered today", async () => {
    const order = await paidOrder(shop.cleanser.id);
    await command(order.id, { action: "START_PREPARATION", reason: "Packing" });
    let lanes = await counterLanes(now());
    expect(lanes.map((l) => [l.key, l.count])).toEqual([["PAID", 0], ["PREPARING", 1], ["DISPATCHED", 0], ["DELIVERED", 0]]);

    await command(order.id, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "R-1" });
    await command(order.id, { action: "HAND_OVER", reason: "Collected", riderReference: "R-1", occurredAt: now().toISOString() });
    lanes = await counterLanes(now());
    const road = lanes.find((l) => l.key === "DISPATCHED")!;
    expect(road.count).toBe(1);
    expect(road.tickets[0]!.collectedAt).not.toBeNull();

    await command(order.id, { action: "CONFIRM_DELIVERY", reason: "Handed to recipient", occurredAt: now().toISOString(), confirmationReference: "C-1" });
    lanes = await counterLanes(now());
    expect(lanes.find((l) => l.key === "DELIVERED")!.count).toBe(1);
    expect(lanes.find((l) => l.key === "DISPATCHED")!.count).toBe(0);
  });
});

describe("the shelf", () => {
  it("shows published stock lowest first and marks 2 or fewer as low", async () => {
    const shelf = await shelfLevels();
    expect(shelf.items.map((i) => [i.sku, i.available, i.low])).toEqual([
      ["T-LIP-ROYAL", 0, true],
      ["T-LAST", 1, true],
      ["T-BULKY", 2, true],
      ["T-LIP-BROWNIE", 3, false],
      ["T-CLEANSER", 10, false],
    ]);
    expect(shelf.items.map((i) => i.sku)).not.toContain("T-DRAFT");
    expect(shelf.lowCount).toBe(3);
    expect(shelf.items[0]).toMatchObject({ name: "Test Lip · Royal", product: "Test Lip", shade: "Royal" });

    const low = await shelfLevels({ lowOnly: true });
    expect(low.items.map((i) => i.sku)).toEqual(["T-LIP-ROYAL", "T-LAST", "T-BULKY"]);
    expect((await shelfLevels({ limit: 2 })).items).toHaveLength(2);
  });

  it("counts reserved and committed units as unavailable", async () => {
    await paidOrder(shop.lipBrownie.id, 2);
    const item = (await shelfLevels()).items.find((i) => i.sku === "T-LIP-BROWNIE")!;
    expect(item).toMatchObject({ available: 1, low: true });
  });
});

describe("offers and queues", () => {
  it("groups one campaign's product offers into a single line", async () => {
    const at = now();
    const iso = (s: number) => new Date(at.getTime() + s * 1000).toISOString();
    const ids = await Promise.all(["test-cleanser", "test-lip"].map(async (slug) => (await db().product.findUniqueOrThrow({ where: { slug } })).id));
    await createOffers(ops, { productIds: ids, campaign: "Weekend glow", percentOff: 20, startsAt: iso(-60), endsAt: iso(86400) }, key(), null);
    await createOffers(ops, { productIds: [ids[0]!], campaign: "Next week", percentOff: 10, startsAt: iso(3 * 86400), endsAt: iso(4 * 86400) }, key(), null);

    const items = await promotions(now());
    expect(items.map((p) => [p.kind, p.name, p.detail, p.live])).toEqual([
      ["Offer", "Weekend glow", "20% off · 2 products", true],
      ["Offer", "Next week", "10% off · 1 product", false],
    ]);
    const summary = await promotionOverview(now(), 1);
    expect(summary.total).toBe(2);
    expect(summary.items).toHaveLength(1);
  });

  it("counts overdue paid orders and payment queues only for permitted roles", async () => {
    await paidOrder(shop.cleanser.id);
    advanceSeconds(31 * 60);
    expect(await attentionCounts(false, now())).toMatchObject({ paidOverdue: 1, paidOverdueDemo: 1, unresolved: 0 });
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    await pay(customer, await readyCheckout(customer), { phone: PHONES.neverSettles });
    await drainJobs();
    expect((await attentionCounts(true, now())).unresolved).toBe(1);
    expect(await attentionCounts(false, now())).toMatchObject({ unresolved: 0, flagged: 0, openCases: 0 });
  });
});
