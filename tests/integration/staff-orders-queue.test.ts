import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { prepareStaffCheckout, requestStaffDraftPayment } from "@/modules/orders/staff-draft";
import { requestStaffPayment, requoteStaffOrder, staffPaymentReadiness } from "@/modules/payments/staff-request";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { AUDIT_LIMIT, getStaffOrder, listStaffOrders, staffOrderCounts, staffOrderQueue } from "@/modules/orders/staff-views";
import type { StaffIdentity } from "@/modules/staff/identity";
import { addToCart, advanceSeconds, drainJobs, key, newCustomer, pay, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";

// Staff → Orders queue: first-in, first-out sorting for paid work, per-state counts for the
// status tabs, the contract summary unchanged, and the order history keeping its newest events.

let shop: Shop;
let ops: StaffIdentity;

async function staff(role: "OPERATIONS" | "ADMIN" | "FINANCE"): Promise<StaffIdentity> {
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

describe("staff recipient corrections", () => {
  const values = { action: "EDIT_RECIPIENT" as const, reason: "Recipient requested correction", name: "Demo Recipient", phone: "+250788555112", email: "demo@example.test", landmark: "Blue door", instructions: "Call on arrival" };
  it("updates a paid order with version checks and a redacted audit", async () => {
    const order = await paidOrder(shop.cleanser.id);
    await applyOrderCommand(ops, order.id, { ...values, expectedVersion: order.version }, key(), null);
    const changed = await db().order.findUniqueOrThrow({ where: { id: order.id } });
    expect(changed.recipientName).toBe(values.name);
    expect(changed.recipientPhone).toBe(values.phone);
    expect(changed.version).toBe(order.version + 1);
    await expect(applyOrderCommand(ops, order.id, { ...values, expectedVersion: order.version }, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const audit = await db().auditEvent.findFirstOrThrow({ where: { entityId: order.id, action: "ORDER_EDIT_RECIPIENT" } });
    expect(JSON.stringify(audit.afterSummary)).not.toContain(values.phone);
    await expect(applyOrderCommand({ ...ops, role: "FINANCE" }, order.id, { ...values, expectedVersion: changed.version }, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("RF-23: roles without contact access see a correction's reason redacted", async () => {
    const order = await paidOrder(shop.cleanser.id);
    await applyOrderCommand(ops, order.id, { ...values, reason: "Customer called: new number +250788555112, gate 7", expectedVersion: order.version }, key(), null);
    const finance = await staff("FINANCE");
    expect(JSON.stringify((await getStaffOrder(finance, order.id)).audit)).not.toMatch(/250788555112|gate 7/);
    expect(JSON.stringify((await getStaffOrder(ops, order.id)).audit)).toMatch(/gate 7/);
  });
  it("invalidates the previous quote after an unpaid order correction", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const ready = await readyCheckout(customer);
    const { attemptId } = await pay(customer, ready, { phone: "+250788123001" });
    await drainJobs();
    await settleAndDrain(6);
    const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    const order = await db().order.findUniqueOrThrow({ where: { id: attempt.orderId } });
    const checkoutBefore = await db().checkout.findUniqueOrThrow({ where: { id: order.checkoutId } });
    await applyOrderCommand(ops, order.id, { ...values, expectedVersion: order.version }, key(), null);
    const checkout = await db().checkout.findUniqueOrThrow({ where: { id: order.checkoutId } });
    expect(checkout.recipientName).toBe(values.name);
    expect(checkout.currentQuoteId).toBeNull();
    expect(checkout.revision).toBe(checkoutBefore.revision + 1);
  });
  it("refuses changes while a payment is unresolved", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const { attemptId } = await pay(customer, await readyCheckout(customer));
    const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    const order = await db().order.findUniqueOrThrow({ where: { id: attempt.orderId } });
    await expect(applyOrderCommand(ops, order.id, { ...values, expectedVersion: order.version }, key(), null)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect((await db().order.findUniqueOrThrow({ where: { id: order.id } })).recipientName).toBe(order.recipientName);
  });
});


describe("staff order removal", () => {
  it("archives and restores a closed order while retaining its records and enforcing roles and versions", async () => {
    const admin = await staff("ADMIN");
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const { attemptId } = await pay(customer, await readyCheckout(customer), { phone: "+250788123001" });
    await drainJobs(); await settleAndDrain(6);
    const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    const order = await db().order.findUniqueOrThrow({ where: { id: attempt.orderId } });
    await applyOrderCommand(ops, order.id, { action: "CANCEL", expectedVersion: order.version, reason: "Customer request" }, key(), null);
    const cancelled = await db().order.findUniqueOrThrow({ where: { id: order.id } });
    await expect(applyOrderCommand(ops, order.id, { action: "DELETE_ORDER", expectedVersion: cancelled.version, reason: "Clean up queue" }, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await applyOrderCommand(admin, order.id, { action: "DELETE_ORDER", expectedVersion: cancelled.version, reason: "Clean up queue" }, key(), null);
    const archived = await db().order.findUniqueOrThrow({ where: { id: order.id } });
    expect(archived.archivedAt).not.toBeNull();
    expect((await staffOrderQueue({})).items.some((i) => i.id === order.id)).toBe(false);
    expect((await staffOrderQueue({ archived: true })).items.some((i) => i.id === order.id)).toBe(true);
    expect(await db().orderLine.count({ where: { orderId: order.id } })).toBeGreaterThan(0);
    await expect(applyOrderCommand(admin, order.id, { action: "RESTORE_ORDER", expectedVersion: cancelled.version, reason: "Restore" }, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await applyOrderCommand(admin, order.id, { action: "RESTORE_ORDER", expectedVersion: archived.version, reason: "Restore" }, key(), null);
    expect((await staffOrderQueue({})).items.some((i) => i.id === order.id)).toBe(true);
    expect(await db().auditEvent.count({ where: { entityId: order.id, action: { in: ["ORDER_DELETE_ORDER", "ORDER_RESTORE_ORDER"] } } })).toBe(2);
  });
  it("rejects removal of active orders and cancelled orders with an open refund", async () => {
    const admin = await staff("ADMIN");
    const order = await paidOrder(shop.cleanser.id);
    await expect(applyOrderCommand(admin, order.id, { action: "DELETE_ORDER", expectedVersion: order.version, reason: "Remove" }, key(), null)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    await applyOrderCommand(ops, order.id, { action: "CANCEL", expectedVersion: order.version, reason: "Customer request" }, key(), null);
    const cancelled = await db().order.findUniqueOrThrow({ where: { id: order.id } });
    await expect(applyOrderCommand(admin, order.id, { action: "DELETE_ORDER", expectedVersion: cancelled.version, reason: "Remove" }, key(), null)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });
});


describe("staff payment prompt", () => {
  it("uses guarded payment initiation, attributes staff, and replays the same prompt", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const first = await pay(customer, await readyCheckout(customer), { phone: "+250788123001" });
    await drainJobs(); await settleAndDrain(6);
    const failed = await db().paymentAttempt.findUniqueOrThrow({ where: { id: first.attemptId } });
    const order = await db().order.findUniqueOrThrow({ where: { id: failed.orderId } });
    const ready = await readyCheckout(customer);
    const request = { expectedRevision: ready.checkout.revision, quoteId: ready.quote.id, acceptedTotalRwf: ready.total, method: "MTN_MOMO_RWA" as const, payerPhone: "+250788123000" };
    await expect(requestStaffPayment({ ...ops, role: "FINANCE" }, order.id, order.version, request, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(requestStaffPayment(ops, order.id, order.version + 1, request, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const intentKey = key();
    const sent = await requestStaffPayment(ops, order.id, order.version, request, intentKey, null);
    const replay = await requestStaffPayment(ops, order.id, order.version, request, intentKey, null);
    expect(replay.attemptId).toBe(sent.attemptId);
    expect(replay.replayed).toBe(true);
    await expect(requestStaffPayment(ops, order.id, order.version, request, key(), null)).rejects.toMatchObject({ code: "PAYMENT_UNRESOLVED" });
    const pending = await db().order.findUniqueOrThrow({ where: { id: order.id } });
    expect(pending.state).toBe("AWAITING_PAYMENT");
    expect(await db().paymentAttempt.count({ where: { orderId: order.id } })).toBe(2);
    expect(await db().auditEvent.count({ where: { entityId: order.id, action: "PAYMENT_STARTED", actorType: "STAFF", actorId: ops.staffId } })).toBe(1);
    await drainJobs(); await settleAndDrain(6);
    expect((await db().order.findUniqueOrThrow({ where: { id: order.id } })).state).toBe("PAID");
  });
});


describe("staff re-quote after a failed prompt", () => {
  const input = { recipient: { name: "Demo Recipient", phone: "+250788555111" }, destination: { lat: -1.945, lng: 30.065 }, destinationConfirmed: "CUSTOMER_CONFIRMED" as const };
  it("a staff-created order whose prompt failed is re-quoted, prompted again and paid", async () => {
    const draftKey = key();
    const draft = await prepareStaffCheckout(ops, { ...input, lines: [{ variantId: shop.cleanser.id, quantity: 1 }] }, draftKey, null);
    const first = await requestStaffDraftPayment(ops, draftKey, draft.checkoutId, { expectedRevision: draft.revision, quoteId: draft.quoteId, acceptedTotalRwf: draft.totalRwf, method: "MTN_MOMO_RWA", payerPhone: "+250788123001" }, key(), null);
    const orderId = (await db().paymentAttempt.findUniqueOrThrow({ where: { id: first.attemptId } })).orderId;
    // While the prompt is unresolved, nothing can be re-quoted.
    const pendingOrder = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    await expect(requoteStaffOrder(ops, orderId, pendingOrder.version, key(), null)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    await drainJobs(); await settleAndDrain(6);
    expect((await db().paymentAttempt.findUniqueOrThrow({ where: { id: first.attemptId } })).state).toBe("FAILED");
    // The verified failure clears the quote: without a re-quote this order could never be paid.
    expect(await staffPaymentReadiness(orderId)).toEqual({ kind: "NEEDS_QUOTE" });
    const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    await expect(requoteStaffOrder({ ...ops, role: "FINANCE" }, orderId, order.version, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(requoteStaffOrder(ops, orderId, order.version + 1, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const requoteKey = key();
    const quoted = await requoteStaffOrder(ops, orderId, order.version, requoteKey, null);
    const replay = await requoteStaffOrder(ops, orderId, order.version, requoteKey, null);
    expect(replay.quoteId).toBe(quoted.quoteId);
    expect(quoted.totalRwf).toBe(draft.totalRwf);
    expect(await staffPaymentReadiness(orderId)).toMatchObject({ kind: "READY", quoteId: quoted.quoteId, totalRwf: quoted.totalRwf });
    expect(await db().auditEvent.count({ where: { entityId: orderId, action: "ORDER_REQUOTED", actorType: "STAFF", actorId: ops.staffId } })).toBe(1);
    const second = await requestStaffPayment(ops, orderId, order.version, { expectedRevision: quoted.expectedRevision, quoteId: quoted.quoteId, acceptedTotalRwf: quoted.totalRwf, method: "MTN_MOMO_RWA", payerPhone: "+250788123000" }, key(), null);
    await drainJobs(); await settleAndDrain(6);
    expect((await db().paymentAttempt.findUniqueOrThrow({ where: { id: second.attemptId } })).orderId).toBe(orderId);
    expect((await db().order.findUniqueOrThrow({ where: { id: orderId } })).state).toBe("PAID");
    expect(await db().order.count()).toBe(1);
    await expect(requoteStaffOrder(ops, orderId, (await db().order.findUniqueOrThrow({ where: { id: orderId } })).version, key(), null)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });
});

describe("staff checkout preparation", () => {
  it("requests one simulated payment for the staff member's own prepared draft", async () => {
    const input = { lines: [{ variantId: shop.cleanser.id, quantity: 1 }], recipient: { name: "Demo Recipient", phone: "+250788555111" }, destination: { lat: -1.945, lng: 30.065 }, destinationConfirmed: "CUSTOMER_CONFIRMED" as const };
    const draftKey = key();
    const draft = await prepareStaffCheckout(ops, input, draftKey, null);
    const payment = { expectedRevision: draft.revision, quoteId: draft.quoteId, acceptedTotalRwf: draft.totalRwf, method: "MTN_MOMO_RWA" as const, payerPhone: "+250788123000" };
    const other = await staff("ADMIN");
    await expect(requestStaffDraftPayment(other, draftKey, draft.checkoutId, payment, key(), null)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const paymentKey = key();
    const sent = await requestStaffDraftPayment(ops, draftKey, draft.checkoutId, payment, paymentKey, null);
    const replay = await requestStaffDraftPayment(ops, draftKey, draft.checkoutId, payment, paymentKey, null);
    expect(replay.attemptId).toBe(sent.attemptId);
    await expect(requestStaffDraftPayment(ops, draftKey, draft.checkoutId, payment, key(), null)).rejects.toMatchObject({ code: "PAYMENT_UNRESOLVED" });
    const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: sent.attemptId } });
    expect((await db().order.findUniqueOrThrow({ where: { id: attempt.orderId } })).state).toBe("AWAITING_PAYMENT");
    await drainJobs(); await settleAndDrain(6);
    expect((await db().order.findUniqueOrThrow({ where: { id: attempt.orderId } })).state).toBe("PAID");
  });

  it("prepares an independently priced checkout without a payment and safely replays it", async () => {
    const input = { lines: [{ variantId: shop.cleanser.id, quantity: 2 }], recipient: { name: "Demo Recipient", phone: "+250788555111" }, destination: { lat: -1.945, lng: 30.065 }, destinationConfirmed: "CUSTOMER_CONFIRMED" as const };
    const intentKey = key();
    await expect(prepareStaffCheckout({ ...ops, role: "SUPPORT" }, input, intentKey, null)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const draft = await prepareStaffCheckout(ops, input, intentKey, null);
    const replay = await prepareStaffCheckout(ops, input, intentKey, null);
    expect(replay).toEqual(draft);
    expect(draft.totalRwf).toBeGreaterThan(30000);
    expect(await db().paymentAttempt.count()).toBe(0);
    expect(await db().order.count()).toBe(0);
    await expect(prepareStaffCheckout(ops, { ...input, lines: [{ ...input.lines[0]!, quantity: 1 }] }, intentKey, null)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
});
