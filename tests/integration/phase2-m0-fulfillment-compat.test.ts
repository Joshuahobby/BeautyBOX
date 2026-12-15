import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { getCustomerOrderView } from "@/modules/orders/customer-views";
import { getStaffOrder } from "@/modules/orders/staff-views";
import { counterLanes } from "@/modules/staff/overview";
import type { StaffIdentity } from "@/modules/staff/identity";
import {
  addToCart,
  drainJobs,
  key,
  newCustomer,
  ownerQuery,
  pay,
  readyCheckout,
  resetDatabase,
  seedShop,
  settleAndDrain,
  type Shop,
} from "./harness";

let shop: Shop;
let ops: StaffIdentity;

async function createOpsStaff(): Promise<StaffIdentity> {
  const authUserId = randomUUID();
  const member = await db().staffMember.create({
    data: {
      authUserId,
      email: `compat-ops-${authUserId.slice(0, 6)}@example.test`,
      displayName: "Compat Ops",
      role: "OPERATIONS",
    },
  });
  return {
    staffId: member.id,
    authUserId,
    role: member.role,
    displayName: member.displayName,
    email: member.email,
    roleVersion: member.roleVersion,
  };
}

async function createPaidOrder() {
  const customer = await newCustomer();
  await addToCart(customer, shop.cleanser.id, 1);
  const { attemptId } = await pay(customer, await readyCheckout(customer));
  await drainJobs();
  await settleAndDrain(6);
  const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  const order = await db().order.findUniqueOrThrow({ where: { id: attempt.orderId } });
  expect(order.state).toBe("PAID");
  return { customer, order };
}

async function runCommand(orderId: string, cmd: Record<string, unknown>) {
  const { version } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  await applyOrderCommand(ops, orderId, { ...cmd, expectedVersion: version } as OrderCommand, key(), null);
}

async function hasLegacyOrderIdUniqueIndex(): Promise<boolean> {
  const { rows } = await ownerQuery(
    `SELECT 1 FROM pg_indexes WHERE schemaname = 'commerce' AND tablename = 'fulfillments' AND indexname = 'fulfillments_order_id_key'`,
  );
  return rows.length === 1;
}

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  ops = await createOpsStaff();
});

afterAll(async () => {
  expect(await hasLegacyOrderIdUniqueIndex()).toBe(true);
});

describe("phase 2 M0 fulfillment composite compatibility & deliveredConfirmedAt", () => {
  it("records server deliveredConfirmedAt independently of a backdated occurredAt on CONFIRM_DELIVERY", async () => {
    const { order } = await createPaidOrder();

    await runCommand(order.id, { action: "START_PREPARATION", reason: "Packed for delivery" });
    await runCommand(order.id, { action: "ASSIGN_RIDER", reason: "Rider assigned", riderReference: "RIDER-101" });
    await runCommand(order.id, {
      action: "HAND_OVER",
      reason: "Handed to rider",
      riderReference: "RIDER-101",
      occurredAt: now().toISOString(),
    });

    const serverClockBeforeConfirm = now();
    const backdatedOccurredAt = new Date(serverClockBeforeConfirm.getTime() - 72 * 60 * 60 * 1000);
    await runCommand(order.id, {
      action: "CONFIRM_DELIVERY",
      reason: "Delivered per rider report",
      occurredAt: backdatedOccurredAt.toISOString(),
      confirmationReference: "POD-72H-BACKDATED",
    });
    const serverClockAfterConfirm = now();

    const fulfillment = await db().fulfillment.findUniqueOrThrow({
      where: { orderId_sequence: { orderId: order.id, sequence: 1 } },
    });
    expect(fulfillment.sequence).toBe(1);
    expect(fulfillment.state).toBe("DELIVERED");
    expect(fulfillment.deliveredAt?.toISOString()).toBe(backdatedOccurredAt.toISOString());
    expect(fulfillment.deliveredConfirmedAt).not.toBeNull();
    expect(fulfillment.deliveredConfirmedAt!.getTime()).toBeGreaterThanOrEqual(serverClockBeforeConfirm.getTime() - 5_000);
    expect(fulfillment.deliveredConfirmedAt!.getTime()).toBeLessThanOrEqual(serverClockAfterConfirm.getTime() + 5_000);
    expect(fulfillment.deliveredConfirmedAt!.getTime() - fulfillment.deliveredAt!.getTime()).toBeGreaterThanOrEqual(71 * 60 * 60 * 1000);
  });

  it("fulfillment-composite-compat: completes full lifecycle, redelivery, cancellation, and views without commerce.fulfillments_order_id_key", async () => {
    const { customer: customer1, order: order1 } = await createPaidOrder();
    const { order: order2 } = await createPaidOrder();

    try {
      await ownerQuery("DROP INDEX commerce.fulfillments_order_id_key");
      expect(await hasLegacyOrderIdUniqueIndex()).toBe(false);

      // Order 1: full lifecycle including hold/resume upsert, failed attempt, redelivery, and delivery confirmation.
      await runCommand(order1.id, { action: "START_PREPARATION", reason: "Initial prep" });
      await runCommand(order1.id, { action: "HOLD", reason: "Double-checking batch" });
      await runCommand(order1.id, { action: "START_PREPARATION", reason: "Resume prep after hold" });
      await runCommand(order1.id, { action: "ASSIGN_RIDER", reason: "First rider", riderReference: "RIDER-1" });
      await runCommand(order1.id, {
        action: "HAND_OVER",
        reason: "First handover",
        riderReference: "RIDER-1",
        occurredAt: now().toISOString(),
      });
      await runCommand(order1.id, {
        action: "RECORD_FAILED_ATTEMPT",
        reason: "Recipient unavailable, returned to shop",
        occurredAt: now().toISOString(),
        custody: "BEAUTYBOX",
      });
      await runCommand(order1.id, { action: "ASSIGN_RIDER", reason: "Second rider for redelivery", riderReference: "RIDER-2" });
      await runCommand(order1.id, {
        action: "HAND_OVER",
        reason: "Redelivery handover",
        riderReference: "RIDER-2",
        occurredAt: now().toISOString(),
      });
      const confirmAt = now();
      await runCommand(order1.id, {
        action: "CONFIRM_DELIVERY",
        reason: "Delivered on redelivery",
        occurredAt: confirmAt.toISOString(),
        confirmationReference: "POD-REDELIVERY",
      });

      const delivered = await db().fulfillment.findUniqueOrThrow({
        where: { orderId_sequence: { orderId: order1.id, sequence: 1 } },
      });
      expect(delivered.sequence).toBe(1);
      expect(delivered.state).toBe("DELIVERED");
      expect(delivered.riderReference).toBe("RIDER-2");
      expect(delivered.deliveredAt).not.toBeNull();
      expect(delivered.deliveredConfirmedAt).not.toBeNull();
      expect(Math.abs(delivered.deliveredConfirmedAt!.getTime() - confirmAt.getTime())).toBeLessThan(5_000);

      // Verify existing read views keep working with sequence=1 rows without fulfillments_order_id_key.
      const staffView = await getStaffOrder(ops, order1.id);
      expect(staffView.state).toBe("DELIVERED");
      expect(staffView.deliveryState).toBe("DELIVERED");
      expect(staffView.riderReference).toBe("RIDER-2");

      const customerView = await getCustomerOrderView(order1.id, { guestSession: customer1, orderSessionTokens: [] });
      expect(customerView.state).toBe("DELIVERED");
      expect(customerView.fulfillment?.state).toBe("DELIVERED");
      expect(customerView.fulfillment?.deliveredAt).not.toBeNull();

      const lanes = await counterLanes(now());
      const deliveredLane = lanes.find((l) => l.key === "DELIVERED");
      expect(deliveredLane?.tickets.some((t) => t.id === order1.id)).toBe(true);

      // Order 2: pre-handover cancellation resets sequence=1 fulfillment via scoped updateMany.
      await runCommand(order2.id, { action: "START_PREPARATION", reason: "Start prep before cancel" });
      await runCommand(order2.id, { action: "ASSIGN_RIDER", reason: "Assign before cancel", riderReference: "RIDER-CANCEL" });
      await runCommand(order2.id, { action: "CANCEL", reason: "Customer cancelled before handover" });

      const cancelledFulfillment = await db().fulfillment.findUniqueOrThrow({
        where: { orderId_sequence: { orderId: order2.id, sequence: 1 } },
      });
      expect(cancelledFulfillment.sequence).toBe(1);
      expect(cancelledFulfillment.state).toBe("UNASSIGNED");
      expect(cancelledFulfillment.riderReference).toBeNull();
    } finally {
      await ownerQuery("CREATE UNIQUE INDEX IF NOT EXISTS fulfillments_order_id_key ON commerce.fulfillments (order_id)");
    }

    expect(await hasLegacyOrderIdUniqueIndex()).toBe(true);
  });

  it("fulfillment-composite-compat: isolates sequence=1 mutations from sibling sequence=2 fulfillments when commerce.fulfillments_order_id_key is absent", async () => {
    const { order: orderCancel } = await createPaidOrder();
    const { order: orderDeliver } = await createPaidOrder();

    try {
      await ownerQuery("DROP INDEX commerce.fulfillments_order_id_key");
      expect(await hasLegacyOrderIdUniqueIndex()).toBe(false);

      // Cancellation resets only sequence=1 and leaves a sibling sequence=2 untouched.
      await runCommand(orderCancel.id, { action: "START_PREPARATION", reason: "Start prep before cancel" });
      await runCommand(orderCancel.id, { action: "ASSIGN_RIDER", reason: "Assign before cancel", riderReference: "RIDER-CANCEL" });
      await ownerQuery(
        `INSERT INTO commerce.fulfillments (order_id, sequence, state, rider_reference) VALUES ($1::uuid, 2, 'ASSIGNED', 'RIDER-SIBLING-2')`,
        [orderCancel.id],
      );
      await runCommand(orderCancel.id, { action: "CANCEL", reason: "Customer cancelled before handover" });

      const cancelledPrimary = await db().fulfillment.findUniqueOrThrow({
        where: { orderId_sequence: { orderId: orderCancel.id, sequence: 1 } },
      });
      expect(cancelledPrimary.state).toBe("UNASSIGNED");
      expect(cancelledPrimary.riderReference).toBeNull();

      const cancelledSibling = await db().fulfillment.findUniqueOrThrow({
        where: { orderId_sequence: { orderId: orderCancel.id, sequence: 2 } },
      });
      expect(cancelledSibling.state).toBe("ASSIGNED");
      expect(cancelledSibling.riderReference).toBe("RIDER-SIBLING-2");

      // Primary fulfillment commands target only (orderId, sequence=1) even when sequence=2 already exists.
      await ownerQuery(
        `INSERT INTO commerce.fulfillments (order_id, sequence, state, rider_reference) VALUES ($1::uuid, 2, 'ASSIGNED', 'RIDER-VENDOR-2')`,
        [orderDeliver.id],
      );
      await runCommand(orderDeliver.id, { action: "START_PREPARATION", reason: "Start primary prep alongside sequence=2" });
      await runCommand(orderDeliver.id, { action: "ASSIGN_RIDER", reason: "Assign primary rider", riderReference: "RIDER-PRIMARY-1" });
      await runCommand(orderDeliver.id, {
        action: "HAND_OVER",
        reason: "Hand over primary",
        riderReference: "RIDER-PRIMARY-1",
        occurredAt: now().toISOString(),
      });
      await runCommand(orderDeliver.id, {
        action: "CONFIRM_DELIVERY",
        reason: "Confirm primary delivery",
        occurredAt: now().toISOString(),
        confirmationReference: "POD-PRIMARY-1",
      });

      const deliveredPrimary = await db().fulfillment.findUniqueOrThrow({
        where: { orderId_sequence: { orderId: orderDeliver.id, sequence: 1 } },
      });
      expect(deliveredPrimary.state).toBe("DELIVERED");
      expect(deliveredPrimary.riderReference).toBe("RIDER-PRIMARY-1");
      expect(deliveredPrimary.deliveredConfirmedAt).not.toBeNull();

      const deliveredSibling = await db().fulfillment.findUniqueOrThrow({
        where: { orderId_sequence: { orderId: orderDeliver.id, sequence: 2 } },
      });
      expect(deliveredSibling.state).toBe("ASSIGNED");
      expect(deliveredSibling.riderReference).toBe("RIDER-VENDOR-2");
    } finally {
      await ownerQuery("DELETE FROM commerce.fulfillments WHERE sequence <> 1");
      await ownerQuery("CREATE UNIQUE INDEX IF NOT EXISTS fulfillments_order_id_key ON commerce.fulfillments (order_id)");
    }

    expect(await hasLegacyOrderIdUniqueIndex()).toBe(true);
  });
});
