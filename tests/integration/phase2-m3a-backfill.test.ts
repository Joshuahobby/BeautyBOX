import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { countUnslicedRevisions, findUnslicedRevisions } from "@/modules/orders/slice-reconciliation";
import { opsSummary } from "@/modules/ops/summary";
import type { StaffIdentity } from "@/modules/staff/identity";
import { db, transaction } from "@/server/db";
import { PHONES, addToCart, drainJobs, key, newCustomer, ownerQuery, pay, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";

// Phase 2 M3a Task 3: the slice backfill, the deferred line-slice check and the reconciliation
// count. Orders are written by the real checkout path, so every line and slice is the live build's
// own. A slice-less past is then made by deleting the slices as the schema owner.

const MIGRATION = "prisma/migrations/20261221000100_phase2_m3a_slice_backfill/migration.sql";

let shop: Shop;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
});

/** The statements between `-- Begin <name>` and `-- End <name>` of the migration file. */
function migrationBlock(name: string) {
  const text = readFileSync(MIGRATION, "utf8");
  const match = text.match(new RegExp(`-- Begin ${name}\\r?\\n([\\s\\S]*?)-- End ${name}`));
  expect(match, `migration block "${name}"`).toBeTruthy();
  return match![1]!;
}

async function staffMember(): Promise<StaffIdentity> {
  const authUserId = randomUUID();
  const m = await db().staffMember.create({ data: { authUserId, email: `ops-${authUserId.slice(0, 6)}@example.test`, displayName: "Backfill Ops", role: "OPERATIONS" } });
  return { staffId: m.id, authUserId, role: m.role, displayName: m.displayName, email: m.email, roleVersion: m.roleVersion };
}

async function command(actor: StaffIdentity, orderId: string, cmd: Omit<OrderCommand, "expectedVersion"> & Record<string, unknown>) {
  const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  await applyOrderCommand(actor, orderId, { ...cmd, expectedVersion: order.version } as OrderCommand, key(), null);
}

async function orderForAttempt(attemptId: string) {
  const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  return db().order.findUniqueOrThrow({ where: { id: attempt.orderId } });
}

/** Pays with the failing test number and lets the provider report the failure. */
async function failedPayment(customer: Awaited<ReturnType<typeof newCustomer>>) {
  const { attemptId } = await pay(customer, await readyCheckout(customer), { phone: PHONES.fail });
  await drainJobs();
  await settleAndDrain();
  expect((await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } })).state).toBe("FAILED");
  return attemptId;
}

async function unpaidOrder(variantId = shop.cleanser.id) {
  const customer = await newCustomer();
  await addToCart(customer, variantId, 1);
  const { attemptId } = await pay(customer, await readyCheckout(customer), { phone: PHONES.neverSettles });
  await drainJobs();
  const order = await orderForAttempt(attemptId);
  expect(order.state).toBe("AWAITING_PAYMENT");
  return order;
}

async function paidOrder(variantId = shop.cleanser.id) {
  const customer = await newCustomer();
  await addToCart(customer, variantId, 1);
  const { attemptId } = await pay(customer, await readyCheckout(customer));
  await drainJobs();
  await settleAndDrain();
  const order = await orderForAttempt(attemptId);
  expect(order.state).toBe("PAID");
  return order;
}

/** A delivered order whose first revision failed payment, so it has two revisions. */
async function deliveredTwoRevisionOrder() {
  const customer = await newCustomer();
  await addToCart(customer, shop.cleanser.id, 1);
  await failedPayment(customer);
  const { attemptId } = await pay(customer, await readyCheckout(customer));
  await drainJobs();
  await settleAndDrain();
  const order = await orderForAttempt(attemptId);
  expect(order.snapshotRevision).toBe(2);
  const ops = await staffMember();
  await command(ops, order.id, { action: "START_PREPARATION", reason: "Packed" });
  await command(ops, order.id, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-7" });
  await command(ops, order.id, { action: "HAND_OVER", reason: "Collected", riderReference: "RIDER-7", occurredAt: new Date().toISOString() });
  await command(ops, order.id, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: new Date().toISOString(), confirmationReference: "Signed" });
  expect((await db().order.findUniqueOrThrow({ where: { id: order.id } })).state).toBe("DELIVERED");
  return order;
}

/** The slice-less past: what the database looked like before the slices existed. */
async function removeAllSlices() {
  await ownerQuery("DELETE FROM commerce.vendor_orders");
}

const slicesOf = (orderId: string) =>
  db().vendorOrder.findMany({ where: { orderId }, orderBy: [{ snapshotRevision: "asc" }, { sliceIndex: "asc" }] });

describe("slice backfill", () => {
  it("backfill slices every past revision", async () => {
    const delivered = await deliveredTwoRevisionOrder();
    const cancelled = await paidOrder();
    await command(await staffMember(), cancelled.id, { action: "CANCEL", reason: "Customer asked" });
    const unpaid = await unpaidOrder();
    const paid = await paidOrder();
    await removeAllSlices();
    expect(await countUnslicedRevisions(db())).toBe(5);

    await ownerQuery(migrationBlock("slice backfill"));

    expect(await countUnslicedRevisions(db())).toBe(0);
    expect(await findUnslicedRevisions(db())).toEqual([]);

    const deliveredSlices = await slicesOf(delivered.id);
    expect(deliveredSlices.map((s) => [s.snapshotRevision, s.sliceIndex, s.reference, s.state])).toEqual([
      [1, 1, `${delivered.reference}-R1-1`, "AWAITING_PAYMENT"],
      [2, 1, `${delivered.reference}-R2-1`, "DELIVERED"],
    ]);
    expect(deliveredSlices[0]!.supersededAt).not.toBeNull();
    expect(deliveredSlices[1]!.supersededAt).toBeNull();
    for (const slice of deliveredSlices) {
      expect(slice).toMatchObject({
        sellerId: delivered.sellerId, sellerType: "FIRST_PARTY", subtotalRwf: delivered.productsRwf, lineCount: 1, version: 1,
        commissionBps: 0, commissionRwf: 0n, vendorNetRwf: delivered.productsRwf, commissionRule: "LR1",
      });
    }

    const [cancelledSlice] = await slicesOf(cancelled.id);
    expect(cancelledSlice).toMatchObject({ reference: `${cancelled.reference}-R1-1`, state: "CANCELLED_BEFORE_PICKUP", supersededAt: null, acceptedAt: null });
    const [unpaidSlice] = await slicesOf(unpaid.id);
    expect(unpaidSlice).toMatchObject({ reference: `${unpaid.reference}-R1-1`, state: "AWAITING_PAYMENT", supersededAt: null, acceptedAt: null });
    const [paidSlice] = await slicesOf(paid.id);
    const paidOrderRow = await db().order.findUniqueOrThrow({ where: { id: paid.id } });
    expect(paidSlice).toMatchObject({ state: "ACCEPTED", supersededAt: null });
    expect(paidSlice!.acceptedAt).toEqual(paidOrderRow.paidAt);
  });

  it("splits a revision with several sellers, the order's own seller first and the others by seller id", async () => {
    const order = await paidOrder();
    const sellerA = await db().seller.create({ data: { name: "Second shop", type: "FIRST_PARTY", status: "APPROVED", isActive: true } });
    const sellerB = await db().seller.create({ data: { name: "Third shop", type: "FIRST_PARTY", status: "APPROVED", isActive: true } });
    // Two more lines of the same revision, each from another shop, written as the owner with the
    // deferred check off: the lines of an old revision exist without slices.
    const other = [sellerA, sellerB].sort((a, b) => (a.id < b.id ? -1 : 1));
    const variants = await db().variant.findMany({ where: { id: { in: [shop.lipBrownie.id, shop.last.id] } } });
    expect(variants).toHaveLength(2);
    await db().product.update({ where: { id: variants[0]!.productId }, data: { sellerId: other[1]!.id } });
    await db().product.update({ where: { id: variants[1]!.productId }, data: { sellerId: other[0]!.id } });
    await removeAllSlices();
    await ownerQuery(`BEGIN;
      ALTER TABLE commerce.order_lines DISABLE TRIGGER order_lines_have_slice;
      INSERT INTO commerce.order_lines (order_id, snapshot_revision, variant_id, sku, title, attributes, unit_price_rwf, quantity, bundle_saving_rwf, line_total_rwf)
        SELECT '${order.id}', ${order.snapshotRevision}, v.id, v.sku, 'Extra', '{}'::jsonb, 3000, 1, 0, 3000
          FROM commerce.variants v WHERE v.id IN ('${variants[0]!.id}', '${variants[1]!.id}');
      ALTER TABLE commerce.order_lines ENABLE TRIGGER order_lines_have_slice;
      COMMIT;`);
    await ownerQuery(migrationBlock("slice backfill"));

    const slices = await slicesOf(order.id);
    expect(slices.map((s) => [s.sliceIndex, s.sellerId, s.subtotalRwf, s.lineCount])).toEqual([
      [1, order.sellerId, order.productsRwf, 1],
      [2, other[0]!.id, 3000n, 1],
      [3, other[1]!.id, 3000n, 1],
    ]);
    expect(slices.map((s) => s.reference)).toEqual([1, 2, 3].map((i) => `${order.reference}-R1-${i}`));
  });

  it("backfill is idempotent", async () => {
    await deliveredTwoRevisionOrder();
    await paidOrder();
    await removeAllSlices();
    await ownerQuery(migrationBlock("slice backfill"));
    const first = await db().vendorOrder.findMany({ orderBy: { id: "asc" } });
    expect(first).toHaveLength(3);

    await ownerQuery(migrationBlock("slice backfill"));
    const second = await db().vendorOrder.findMany({ orderBy: { id: "asc" } });
    expect(second).toEqual(first);
  });

  it("backfill leaves the slices that already exist untouched", async () => {
    const live = await paidOrder();
    const before = await slicesOf(live.id);
    const old = await paidOrder();
    await ownerQuery(`DELETE FROM commerce.vendor_orders WHERE order_id = $1`, [old.id]);
    await ownerQuery(migrationBlock("slice backfill"));
    expect(await slicesOf(live.id)).toEqual(before);
    expect(await slicesOf(old.id)).toHaveLength(1);
  });

  it("backfill stops on third-party lines", async () => {
    const order = await paidOrder(shop.lipBrownie.id);
    const seller = await db().seller.create({ data: { name: "Amina Beauty", type: "THIRD_PARTY", status: "APPROVED", isActive: true, commissionBpsOverride: 1250 } });
    await db().product.update({ where: { id: shop.lipBrownie.productId }, data: { sellerId: seller.id, moderationState: "APPROVED" } });
    await removeAllSlices();

    await expect(ownerQuery(migrationBlock("slice backfill"))).rejects.toThrow(/third-party/);
    expect(await slicesOf(order.id)).toEqual([]);
    expect(await countUnslicedRevisions(db())).toBe(1);
  });
});

describe("final fix wave: slice backfill states, acceptance times and superseded revisions (A4)", () => {
  it("maps ON_HOLD to ON_HOLD and DISPATCHED to IN_TRANSIT, with the acceptance time of a slice past acceptance", async () => {
    const ops = await staffMember();
    const held = await paidOrder();
    await command(ops, held.id, { action: "HOLD", reason: "Customer asked to wait" });
    const dispatched = await paidOrder();
    await command(ops, dispatched.id, { action: "START_PREPARATION", reason: "Packed" });
    await command(ops, dispatched.id, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-7" });
    await command(ops, dispatched.id, { action: "HAND_OVER", reason: "Collected", riderReference: "RIDER-7", occurredAt: new Date().toISOString() });
    await removeAllSlices();
    await ownerQuery(migrationBlock("slice backfill"));

    const [heldSlice] = await slicesOf(held.id);
    expect(heldSlice).toMatchObject({ state: "ON_HOLD", supersededAt: null, acceptedAt: null });
    const [dispatchedSlice] = await slicesOf(dispatched.id);
    const dispatchedRow = await db().order.findUniqueOrThrow({ where: { id: dispatched.id } });
    expect(dispatchedSlice).toMatchObject({ state: "IN_TRANSIT", supersededAt: null });
    expect(dispatchedSlice!.acceptedAt).toEqual(dispatchedRow.paidAt);
  });

  it("an accepted slice of an order with no paid_at gets the backfill time, so the accepted_at check holds", async () => {
    const order = await paidOrder();
    await removeAllSlices();
    await ownerQuery(`UPDATE commerce.orders SET paid_at = NULL WHERE id = $1`, [order.id]);
    await ownerQuery(migrationBlock("slice backfill"));
    const [slice] = await slicesOf(order.id);
    expect(slice).toMatchObject({ state: "ACCEPTED" });
    expect(slice!.acceptedAt).not.toBeNull();
  });

  it("a live slice of an older revision is marked superseded, once", async () => {
    const delivered = await deliveredTwoRevisionOrder();
    // A past where revision 2 has no slices yet and revision 1's slice is still live.
    await ownerQuery(`DELETE FROM commerce.vendor_orders WHERE order_id = $1 AND snapshot_revision = 2`, [delivered.id]);
    await ownerQuery(`UPDATE commerce.vendor_orders SET superseded_at = NULL WHERE order_id = $1`, [delivered.id]);
    await ownerQuery(migrationBlock("slice backfill"));
    const slices = await slicesOf(delivered.id);
    expect(slices.map((s) => [s.snapshotRevision, s.state])).toEqual([[1, "AWAITING_PAYMENT"], [2, "DELIVERED"]]);
    expect(slices[0]!.supersededAt).not.toBeNull();
    expect(slices[1]!.supersededAt).toBeNull();
    // Running it again changes nothing.
    await ownerQuery(migrationBlock("slice backfill"));
    expect(await slicesOf(delivered.id)).toEqual(slices);
  });
});

describe("a revision without slices cannot commit", () => {
  /** One more order line for a revision of an existing order, as a plain owner statement. */
  const insertLine = (orderId: string, revision: number) => `
    INSERT INTO commerce.order_lines (order_id, snapshot_revision, variant_id, sku, title, attributes, unit_price_rwf, quantity, bundle_saving_rwf, line_total_rwf)
      SELECT '${orderId}', ${revision}, v.id, v.sku, 'Late line', '{}'::jsonb, 4000, 1, 0, 4000
        FROM commerce.variants v WHERE v.id = '${shop.lipBrownie.id}'`;

  it("an order line without its slice is refused at commit", async () => {
    const order = await paidOrder();
    await expect(ownerQuery(insertLine(order.id, 2))).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("slice") });
    await expect(ownerQuery(`BEGIN; ${insertLine(order.id, 2)}; COMMIT;`)).rejects.toMatchObject({ code: "23514" });
    expect(await db().orderLine.count({ where: { orderId: order.id, snapshotRevision: 2 } })).toBe(0);
  });

  it("an order line with its slice written in the same transaction commits", async () => {
    const order = await paidOrder();
    await ownerQuery(`BEGIN; ${insertLine(order.id, 2)};
      INSERT INTO commerce.vendor_orders (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, subtotal_rwf, line_count)
        VALUES ('${order.id}', 2, '${order.sellerId}', 'FIRST_PARTY', 1, '${order.reference}-R2-1', 4000, 1);
      COMMIT;`);
    expect(await db().orderLine.count({ where: { orderId: order.id, snapshotRevision: 2 } })).toBe(1);
    expect(await countUnslicedRevisions(db())).toBe(0);
  });

  it("a slice of another seller does not cover the line", async () => {
    const order = await paidOrder();
    const other = await db().seller.create({ data: { name: "Other shop", type: "FIRST_PARTY", status: "APPROVED", isActive: true } });
    await expect(
      ownerQuery(`BEGIN; ${insertLine(order.id, 2)};
        INSERT INTO commerce.vendor_orders (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, subtotal_rwf, line_count)
          VALUES ('${order.id}', 2, '${other.id}', 'FIRST_PARTY', 1, '${order.reference}-R2-1', 4000, 1);
        COMMIT;`),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("the live checkout path still writes lines and slices together, retries included", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    await failedPayment(customer);
    const { attemptId } = await pay(customer, await readyCheckout(customer));
    const order = await orderForAttempt(attemptId);
    expect(order.snapshotRevision).toBe(2);
    expect((await slicesOf(order.id)).map((s) => s.snapshotRevision)).toEqual([1, 2]);
    expect(await countUnslicedRevisions(db())).toBe(0);
    await transaction(async (tx) => {
      expect(await findUnslicedRevisions(tx)).toEqual([]);
    });
  });
});

describe("reconciliation", () => {
  it("finds the revisions without slices, oldest order first, within the limit", async () => {
    const first = await deliveredTwoRevisionOrder();
    const second = await paidOrder();
    await removeAllSlices();
    expect(await countUnslicedRevisions(db())).toBe(3);
    const found = await findUnslicedRevisions(db());
    expect(found).toEqual([
      { orderId: first.id, snapshotRevision: 1 },
      { orderId: first.id, snapshotRevision: 2 },
      { orderId: second.id, snapshotRevision: 1 },
    ]);
    expect(await findUnslicedRevisions(db(), 2)).toEqual(found.slice(0, 2));
  });

  it("ops summary reports unsliced revisions", async () => {
    const order = await paidOrder();
    expect(await opsSummary()).toMatchObject({ unslicedOrderRevisions: 0 });
    expect((await opsSummary()).alerts).not.toContain("UNSLICED_ORDER_REVISIONS");

    await removeAllSlices();
    const summary = await opsSummary();
    expect(summary.unslicedOrderRevisions).toBe(1);
    expect(summary.alerts).toContain("UNSLICED_ORDER_REVISIONS");

    await ownerQuery(migrationBlock("slice backfill"));
    const after = await opsSummary();
    expect(after.unslicedOrderRevisions).toBe(0);
    expect(after.alerts).not.toContain("UNSLICED_ORDER_REVISIONS");
    expect(await slicesOf(order.id)).toHaveLength(1);
  });
});
