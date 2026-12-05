import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { AUDIT_LIMIT, getStaffOrder, listStaffOrders, staffOrderCounts, staffOrderQueue } from "@/modules/orders/staff-views";
import type { StaffIdentity } from "@/modules/staff/identity";
import { addToCart, advanceSeconds, drainJobs, key, newCustomer, pay, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";

// Staff → Orders queue: first-in, first-out sorting for paid work, per-state counts for the
// status tabs, the contract summary unchanged, and the order history keeping its newest events.

let shop: Shop;
let ops: StaffIdentity;

async function staff(role: "OPERATIONS"): Promise<StaffIdentity> {
  const authUserId = randomUUID();
  const m = await db().staffMember.create({ data: { authUserId, email: `queue-${authUserId.slice(0, 6)}@example.test`, displayName: "Queue Ops", role } });
  return { staffId: m.id, authUserId, role: m.role, displayName: m.displayName, email: m.email, roleVersion: m.roleVersion };
}

async function paidOrder(variantId: string) {
  const customer = await newCustomer();
  await addToCart(customer, variantId, 1);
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

describe("staff order queue", () => {
  it("sorts oldest or newest first, pages with a cursor and counts orders per state", async () => {
    const first = await paidOrder(shop.cleanser.id);
    advanceSeconds(120);
    const second = await paidOrder(shop.cleanser.id);
    advanceSeconds(120);
    const third = await paidOrder(shop.lipBrownie.id);
    await command(third.id, { action: "START_PREPARATION", reason: "Packed" });

    const oldest = await staffOrderQueue({ state: "PAID", sort: "oldest" });
    expect(oldest.items.map((o) => o.reference)).toEqual([first.reference, second.reference]);
    expect(oldest.items[0]!.paidAt).toBe(first.paidAt!.toISOString());
    const newest = await staffOrderQueue({ state: "PAID", sort: "newest" });
    expect(newest.items.map((o) => o.reference)).toEqual([second.reference, first.reference]);

    // Cursor paging continues in the same direction.
    const pageOne = await staffOrderQueue({ sort: "oldest", limit: 2 });
    expect(pageOne.items.map((o) => o.id)).toEqual([first.id, second.id]);
    const pageTwo = await staffOrderQueue({ sort: "oldest", limit: 2, cursor: pageOne.nextCursor });
    expect(pageTwo.items.map((o) => o.id)).toEqual([third.id]);
    expect(pageTwo.nextCursor).toBeNull();

    const counts = await staffOrderCounts({});
    expect(counts).toEqual({ states: { PAID: 2, PREPARING: 1 }, total: 3, cancellationRequests: 0 });
    expect(await staffOrderCounts({ reference: second.reference })).toEqual({ states: { PAID: 1 }, total: 1, cancellationRequests: 0 });
    const future = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    expect(await staffOrderCounts({ from: future })).toEqual({ states: {}, total: 0, cancellationRequests: 0 });
  });

  it("keeps the contract summary free of page-only fields", async () => {
    await paidOrder(shop.cleanser.id);
    const page = await listStaffOrders({});
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).not.toHaveProperty("paidAt");
  });
});

describe("staff order history", () => {
  it("keeps the newest events when an order has more than the history limit", async () => {
    const order = await paidOrder(shop.cleanser.id);
    const base = Date.now() - 24 * 60 * 60 * 1000;
    await db().auditEvent.createMany({
      data: Array.from({ length: AUDIT_LIMIT + 5 }, (_, i) => ({
        actorType: "SYSTEM" as const,
        entityType: "order",
        entityId: order.id,
        action: `TEST_EVENT_${i}`,
        occurredAt: new Date(base + i * 1000),
      })),
    });
    await command(order.id, { action: "START_PREPARATION", reason: "Packed" });

    const view = await getStaffOrder(ops, order.id);
    expect(view.audit).toHaveLength(AUDIT_LIMIT);
    // Oldest first on screen, ending with the command just applied.
    expect(view.audit.at(-1)!.action).toBe("ORDER_START_PREPARATION");
    const times = view.audit.map((a) => a.occurredAt);
    expect([...times].sort()).toEqual(times);
    expect(view.audit.map((a) => a.action)).not.toContain("TEST_EVENT_0");
  });
});
