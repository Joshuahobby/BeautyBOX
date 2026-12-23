import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db, transaction } from "@/server/db";
import { createProduct } from "@/modules/dev/fixtures";
import { evaluateBasket } from "@/modules/cart/basket";
import { stockScope } from "@/modules/catalog/catalog";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { firstPartySliceState, syncFirstPartySlices } from "@/modules/orders/vendor-orders";
import { prepareStaffCheckout, requestStaffDraftPayment } from "@/modules/orders/staff-draft";
import { applyVerifiedFailure, applyVerifiedSuccess } from "@/modules/payments/outcomes";
import type { StaffIdentity } from "@/modules/staff/identity";
import { setMarketplaceForTests } from "./vendor-helpers";
import { PHONES, addToCart, advanceSeconds, drainJobs, key, newCustomer, ownerQuery, pay, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";

// Phase 2 M2a: every order snapshot revision gets one FIRST_PARTY Vendor Order slice,
// older revisions' slices are marked superseded, never rewritten, and the current slice
// mirrors the order's state in DR-011 lock order (orders -> vendor_orders -> payment_attempts).

let shop: Shop;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
});

async function orderForAttempt(attemptId: string) {
  const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  return db().order.findUniqueOrThrow({ where: { id: attempt.orderId } });
}

function slicesFor(orderId: string) {
  return db().vendorOrder.findMany({ where: { orderId }, orderBy: [{ snapshotRevision: "asc" }, { sliceIndex: "asc" }] });
}

async function counts() {
  const { rows } = await ownerQuery(`SELECT
      (SELECT COUNT(*) FROM commerce.orders)::int AS orders,
      (SELECT COUNT(*) FROM commerce.order_lines)::int AS lines,
      (SELECT COUNT(*) FROM commerce.vendor_orders)::int AS slices`);
  return rows[0] as { orders: number; lines: number; slices: number };
}

/** Pays with the failing test number and lets the provider report the failure. */
async function failedPayment(customer: Awaited<ReturnType<typeof newCustomer>>) {
  const { attemptId } = await pay(customer, await readyCheckout(customer), { phone: PHONES.fail });
  await drainJobs();
  await settleAndDrain();
  expect((await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } })).state).toBe("FAILED");
  return attemptId;
}

describe("first-party slices on every snapshot revision", () => {
  it("a new checkout writes one FIRST_PARTY slice for revision 1", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 2);
    await addToCart(customer, shop.lipBrownie.id, 1);
    const { attemptId } = await pay(customer, await readyCheckout(customer));
    const order = await orderForAttempt(attemptId);

    expect(order.primarySellerId).toBe(order.sellerId);
    const slices = await slicesFor(order.id);
    expect(slices).toHaveLength(1);
    expect(slices[0]).toMatchObject({
      snapshotRevision: 1,
      sellerId: order.sellerId,
      sellerType: "FIRST_PARTY",
      sliceIndex: 1,
      reference: `${order.reference}-R1-1`,
      state: "AWAITING_PAYMENT",
      subtotalRwf: order.productsRwf,
      lineCount: 2,
      acceptedAt: null,
      supersededAt: null,
      version: 1,
    });
  });

  it("a retried unpaid order writes a slice per revision and marks older ones superseded", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const firstAttempt = await failedPayment(customer);
    await failedPayment(customer);
    const { attemptId } = await pay(customer, await readyCheckout(customer));
    const order = await orderForAttempt(attemptId);
    expect(order.id).toBe((await orderForAttempt(firstAttempt)).id);
    expect(order.snapshotRevision).toBe(3);

    const slices = await slicesFor(order.id);
    expect(slices.map((s) => [s.snapshotRevision, s.sliceIndex, s.reference])).toEqual([
      [1, 1, `${order.reference}-R1-1`],
      [2, 1, `${order.reference}-R2-1`],
      [3, 1, `${order.reference}-R3-1`],
    ]);
    for (const old of slices.slice(0, 2)) {
      expect(old.supersededAt).not.toBeNull();
      expect(old.state).toBe("AWAITING_PAYMENT");
    }
    expect(slices[2]!.supersededAt).toBeNull();
    expect(slices.every((s) => s.subtotalRwf === order.productsRwf && s.lineCount === 1)).toBe(true);
  });

  it("a staff draft payment writes the slice", async () => {
    const authUserId = randomUUID();
    const member = await db().staffMember.create({ data: { authUserId, email: `slices-${authUserId.slice(0, 6)}@example.test`, displayName: "Slice Ops", role: "OPERATIONS" } });
    const ops: StaffIdentity = { staffId: member.id, authUserId, role: member.role, displayName: member.displayName, email: member.email, roleVersion: member.roleVersion };
    const draftKey = key();
    const draft = await prepareStaffCheckout(ops, {
      lines: [{ variantId: shop.cleanser.id, quantity: 1 }],
      recipient: { name: "Demo Recipient", phone: "+250788555111" },
      destination: { lat: -1.945, lng: 30.065 },
      destinationConfirmed: "CUSTOMER_CONFIRMED",
    }, draftKey, null);
    const { attemptId } = await requestStaffDraftPayment(ops, draftKey, draft.checkoutId, {
      expectedRevision: draft.revision, quoteId: draft.quoteId, acceptedTotalRwf: draft.totalRwf, method: "MTN_MOMO_RWA", payerPhone: PHONES.success,
    }, key(), null);
    const order = await orderForAttempt(attemptId);

    expect(order.primarySellerId).toBe(order.sellerId);
    const slices = await slicesFor(order.id);
    expect(slices).toHaveLength(1);
    expect(slices[0]).toMatchObject({ reference: `${order.reference}-R1-1`, sellerType: "FIRST_PARTY", state: "AWAITING_PAYMENT", subtotalRwf: order.productsRwf, supersededAt: null });
  });

  // A THIRD_PARTY product is unavailable while the marketplace is off, so the basket guard
  // refuses it first (STOCK_CHANGED). Another eligible FIRST_PARTY seller passes the basket
  // guard and reaches the transactional backstop in planSlices (ACTION_NOT_ALLOWED).
  it.each([
    { sellerType: "THIRD_PARTY", code: "STOCK_CHANGED", message: "The available quantity changed" },
    { sellerType: "FIRST_PARTY", code: "ACTION_NOT_ALLOWED", message: "can't be bought here yet" },
  ] as const)("a basket with a $sellerType product of another seller is refused with $code and rolls back the whole snapshot", async ({ sellerType, code, message }) => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const cart = await addToCart(customer, shop.lipBrownie.id, 1);
    await failedPayment(customer);
    const ready = await readyCheckout(customer);
    const before = await counts();
    expect(before).toEqual({ orders: 1, lines: 2, slices: 1 });
    let thirdPartyLocationId: string | undefined;

    // Simulate a seller change after checkout. The first-party corruption case
    // deliberately keeps the original stock in scope to reach planSlices.
    // Visible to shoppers, with an approved location below (DR-183): only the marketplace switch hides a third-party line.
    const other = await db().seller.create({ data: { name: "Other shop", type: sellerType, status: "APPROVED", isActive: true, visibleToShoppers: true } });
    await db().product.update({
      where: { id: shop.lipBrownie.productId },
      data: { sellerId: other.id, moderationState: sellerType === "THIRD_PARTY" ? "APPROVED" : "NOT_REQUIRED" },
    });
    if (sellerType === "THIRD_PARTY") {
      const location = await db().dispatchLocation.create({
        data: { ...shop.location, id: randomUUID(), sellerId: other.id, approvalState: "APPROVED", hours: undefined, parcelRules: {} },
      });
      await db().inventoryLot.updateMany({
        where: { variantId: shop.lipBrownie.id },
        data: { locationId: location.id, isVendorManaged: true },
      });
      // Even at the stocked location the marketplace switch must hide this line.
      thirdPartyLocationId = location.id;
      const basket = await evaluateBasket(db(), cart.id, { ...await stockScope(), locationId: location.id });
      expect(basket.lines.find((line) => line.variantId === shop.lipBrownie.id)).toMatchObject({ purchasable: false });
    }

    await expect(pay(customer, ready)).rejects.toMatchObject({ code, message: expect.stringContaining(message) });
    expect(await counts()).toEqual(before);
    const order = await db().order.findFirstOrThrow();
    expect(order.snapshotRevision).toBe(1);
    expect((await slicesFor(order.id)).map((s) => s.supersededAt)).toEqual([null]);
    if (thirdPartyLocationId) {
      // Positive control, after the refusal so it cannot change it: the same line at the same location is
      // purchasable once the marketplace is open, so the purchasable:false above comes from the switch.
      await setMarketplaceForTests(true);
      const open = await evaluateBasket(db(), cart.id, { ...await stockScope(), locationId: thirdPartyLocationId });
      expect(open.lines.find((line) => line.variantId === shop.lipBrownie.id)).toMatchObject({ purchasable: true });
    }
  });
});

async function staffMember(): Promise<StaffIdentity> {
  const authUserId = randomUUID();
  const m = await db().staffMember.create({ data: { authUserId, email: `ops-${authUserId.slice(0, 6)}@example.test`, displayName: "Slice Ops", role: "OPERATIONS" } });
  return { staffId: m.id, authUserId, role: m.role, displayName: m.displayName, email: m.email, roleVersion: m.roleVersion };
}

async function command(actor: StaffIdentity, orderId: string, cmd: Omit<OrderCommand, "expectedVersion"> & Record<string, unknown>) {
  const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  await applyOrderCommand(actor, orderId, { ...cmd, expectedVersion: order.version } as OrderCommand, key(), null);
}

/** The current revision's slice, asserted to mirror the order's state. */
async function mirroredSlice(orderId: string) {
  const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  const current = await db().vendorOrder.findMany({ where: { orderId, supersededAt: null } });
  expect(current).toHaveLength(1);
  expect(current[0]!.snapshotRevision).toBe(order.snapshotRevision);
  expect(current[0]!.state).toBe(firstPartySliceState(order));
  return { order, slice: current[0]! };
}

async function paidOrder() {
  const customer = await newCustomer();
  await addToCart(customer, shop.cleanser.id, 1);
  const { attemptId } = await pay(customer, await readyCheckout(customer));
  await drainJobs();
  await settleAndDrain();
  const order = await orderForAttempt(attemptId);
  expect(order.state).toBe("PAID");
  return order;
}

describe("first-party slices mirror the order state", () => {
  it("payment success moves the slice to ACCEPTED with accepted_at", async () => {
    const order = await paidOrder();
    const { slice } = await mirroredSlice(order.id);
    expect(slice).toMatchObject({ state: "ACCEPTED", version: 2 });
    expect(slice.acceptedAt).not.toBeNull();
    // Accepted in the same transaction that recorded the payment, never before it.
    expect(slice.acceptedAt!.getTime()).toBeGreaterThanOrEqual(order.paidAt!.getTime());
    expect(slice.acceptedAt!.getTime() - order.paidAt!.getTime()).toBeLessThan(5_000);
  });

  it("a stock shortfall at payment puts the slice ON_HOLD", async () => {
    await resetDatabase();
    shop = await seedShop({ reservationTtlSeconds: 60 });
    const slow = await newCustomer();
    await addToCart(slow, shop.last.id, 1);
    const ready = await readyCheckout(slow);
    const { attemptId } = await pay(slow, ready, { phone: PHONES.neverSettles });
    await drainJobs();
    advanceSeconds(61);
    await drainJobs(); // the last unit is released while the payment is unresolved
    const fast = await newCustomer();
    await addToCart(fast, shop.last.id, 1);
    await pay(fast, await readyCheckout(fast));
    await drainJobs();
    await settleAndDrain(); // the fast buyer pays and takes the unit

    expect(await applyVerifiedSuccess(attemptId, { amountRwf: ready.total, currency: "RWF", providerTransactionId: "late", providerStatus: "COMPLETED", evidenceRef: "late" })).toBe("ON_HOLD");
    const { order, slice } = await mirroredSlice((await orderForAttempt(attemptId)).id);
    expect(order.holdReason).toBe("STOCK_UNAVAILABLE");
    expect(slice.state).toBe("ON_HOLD");
    expect(slice.acceptedAt).toBeNull();
  });

  it("resuming preparation after a hold returns the slice to ACCEPTED", async () => {
    const ops = await staffMember();
    const order = await paidOrder();
    const acceptedAt = (await mirroredSlice(order.id)).slice.acceptedAt;
    await command(ops, order.id, { action: "HOLD", reason: "Check the parcel" });
    expect((await mirroredSlice(order.id)).slice.state).toBe("ON_HOLD");
    await command(ops, order.id, { action: "START_PREPARATION", reason: "Parcel checked" });
    const { order: resumed, slice } = await mirroredSlice(order.id);
    expect(resumed.state).toBe("PREPARING");
    expect(slice.state).toBe("ACCEPTED");
    // accepted_at records the first acceptance only.
    expect(slice.acceptedAt).toEqual(acceptedAt);
  });

  it("an amount mismatch puts the slice ON_HOLD", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const { attemptId } = await pay(customer, await readyCheckout(customer), { phone: PHONES.mismatch });
    await drainJobs();
    await settleAndDrain();
    const { order, slice } = await mirroredSlice((await orderForAttempt(attemptId)).id);
    expect(order).toMatchObject({ state: "ON_HOLD", holdReason: "PAYMENT_REVIEW" });
    expect(slice).toMatchObject({ state: "ON_HOLD", acceptedAt: null });
  });

  it("hand-over, delivery and cancellation mirror to IN_TRANSIT, DELIVERED and CANCELLED_BEFORE_PICKUP", async () => {
    const ops = await staffMember();
    const delivered = await paidOrder();
    await command(ops, delivered.id, { action: "START_PREPARATION", reason: "Packed" });
    expect((await mirroredSlice(delivered.id)).slice.state).toBe("ACCEPTED");
    await command(ops, delivered.id, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-7" });
    expect((await mirroredSlice(delivered.id)).slice.state).toBe("ACCEPTED");
    await command(ops, delivered.id, { action: "HAND_OVER", reason: "Collected", riderReference: "RIDER-7", occurredAt: new Date().toISOString() });
    expect((await mirroredSlice(delivered.id)).slice.state).toBe("IN_TRANSIT");
    await command(ops, delivered.id, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: new Date().toISOString(), confirmationReference: "Signed" });
    expect((await mirroredSlice(delivered.id)).slice).toMatchObject({ state: "DELIVERED", version: 4 });

    // Cancelled after payment.
    const paidThenCancelled = await paidOrder();
    await command(ops, paidThenCancelled.id, { action: "CANCEL", reason: "Customer asked" });
    expect((await mirroredSlice(paidThenCancelled.id)).slice.state).toBe("CANCELLED_BEFORE_PICKUP");

    // Cancelled before payment; the late success is refunded and the slice stays cancelled.
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const { attemptId } = await pay(customer, await readyCheckout(customer));
    await drainJobs();
    const unpaid = await orderForAttempt(attemptId);
    expect(unpaid.state).toBe("AWAITING_PAYMENT");
    await command(ops, unpaid.id, { action: "CANCEL", reason: "Customer changed mind" });
    expect((await mirroredSlice(unpaid.id)).slice).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", acceptedAt: null });
    await settleAndDrain();
    expect(await db().paymentReceipt.count({ where: { orderId: unpaid.id, disposition: "AFTER_CANCELLATION" } })).toBe(1);
    expect((await mirroredSlice(unpaid.id)).slice).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", acceptedAt: null, version: 2 });
  });

  // Review I1: the M1 build cancels an order whose payment is unresolved without touching the
  // slice. The late verified outcome changes only the order's payment state, and must bring
  // the stale current slice to CANCELLED_BEFORE_PICKUP under the locks it already holds.
  it.each([
    { phone: PHONES.success, result: "AFTER_CANCELLATION", paymentState: "PAID", receipts: [{ disposition: "AFTER_CANCELLATION" }], refundSources: ["CANCELLATION"] },
    { phone: PHONES.mismatch, result: "MISMATCH", paymentState: "EXCEPTION", receipts: [{ disposition: "REVIEW" }], refundSources: ["PAYMENT_REVIEW"] },
    { phone: PHONES.fail, result: "FAILED", paymentState: "UNPAID", receipts: [], refundSources: [] },
  ])("rollback: a late $result after an M1-build cancellation cancels the stale slice", async ({ phone, result, paymentState, receipts, refundSources }) => {
    const ops = await staffMember();
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const { attemptId } = await pay(customer, await readyCheckout(customer), { phone });
    await drainJobs();
    const unpaid = await orderForAttempt(attemptId);
    expect(unpaid).toMatchObject({ state: "AWAITING_PAYMENT", paymentState: "PENDING" });
    // The order-side cancellation is the same in both builds; the M1 build leaves the slice behind.
    await command(ops, unpaid.id, { action: "CANCEL", reason: "Customer changed mind" });
    await ownerQuery(`UPDATE commerce.vendor_orders SET state = 'AWAITING_PAYMENT', version = 1 WHERE order_id = $1`, [unpaid.id]);
    expect((await slicesFor(unpaid.id))[0]).toMatchObject({ state: "AWAITING_PAYMENT", version: 1, supersededAt: null });

    await settleAndDrain();
    const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    expect(attempt.state).toBe(result === "FAILED" ? "FAILED" : "SUCCEEDED");
    const { order, slice } = await mirroredSlice(unpaid.id);
    expect(order).toMatchObject({ state: "CANCELLED", paymentState });
    expect(slice).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", acceptedAt: null, version: 2 });
    // AWAITING_PAYMENT -> CANCELLED_BEFORE_PICKUP is a slice move: nothing to reconcile in the audit log.
    expect(await db().auditEvent.count({ where: { action: "VENDOR_ORDER_SLICE_RECONCILED" } })).toBe(0);
    // The money path is unchanged: the same receipt and refund case as an M2a cancellation.
    const money = async () => ({
      receipts: await db().paymentReceipt.findMany({ where: { orderId: order.id }, select: { disposition: true } }),
      refundSources: (await db().refundCase.findMany({ where: { orderId: order.id }, select: { source: true } })).map((c) => c.source),
      order: await db().order.findUniqueOrThrow({ where: { id: order.id }, select: { state: true, paymentState: true, version: true } }),
    });
    const settled = await money();
    expect(settled.receipts).toEqual(receipts);
    expect(settled.refundSources).toEqual(refundSources);

    // A replayed outcome is a no-op for the order, the money and the slice.
    const replay = result === "FAILED"
      ? await applyVerifiedFailure(attemptId, { failureCode: "PAYER_DECLINED", providerStatus: "FAILED" })
      : await applyVerifiedSuccess(attemptId, { amountRwf: result === "MISMATCH" ? 1 : Number(order.totalRwf), currency: "RWF", providerTransactionId: "replay", providerStatus: "COMPLETED", evidenceRef: "replay" });
    expect(replay).toBe("DUPLICATE");
    expect(await money()).toEqual(settled);
    expect((await mirroredSlice(order.id)).slice).toEqual(slice);
  });

  it("superseded slices are never touched by sync", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    await failedPayment(customer);
    const { attemptId } = await pay(customer, await readyCheckout(customer));
    const [before] = await db().vendorOrder.findMany({ where: { snapshotRevision: 1 } });
    expect(before).toMatchObject({ state: "AWAITING_PAYMENT", version: 2 });
    expect(before!.supersededAt).not.toBeNull();

    await drainJobs();
    await settleAndDrain();
    const { order, slice } = await mirroredSlice((await orderForAttempt(attemptId)).id);
    expect(order.snapshotRevision).toBe(2);
    expect(slice.state).toBe("ACCEPTED");
    // Sync is idempotent and leaves the superseded revision exactly as it was.
    await transaction((tx) => syncFirstPartySlices(tx, order.id));
    await transaction((tx) => syncFirstPartySlices(tx, order.id));
    expect(await db().vendorOrder.findUniqueOrThrow({ where: { id: before!.id } })).toEqual(before);
    expect((await mirroredSlice(order.id)).slice).toEqual(slice);
  });

  it("reconciles a slice that cannot move there directly and records it in the audit log", async () => {
    const order = await paidOrder();
    const { slice: accepted } = await mirroredSlice(order.id);
    await ownerQuery(`UPDATE commerce.vendor_orders SET state = 'DELIVERED' WHERE order_id = $1`, [order.id]);

    // DELIVERED -> ACCEPTED is not a slice move, but the order is authoritative (ruling R6).
    await transaction((tx) => syncFirstPartySlices(tx, order.id));
    await transaction((tx) => syncFirstPartySlices(tx, order.id));
    const { slice } = await mirroredSlice(order.id);
    expect(slice).toMatchObject({ state: "ACCEPTED", acceptedAt: accepted.acceptedAt, version: accepted.version + 1 });
    const entries = await db().auditEvent.findMany({ where: { action: "VENDOR_ORDER_SLICE_RECONCILED" } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actorType: "SYSTEM",
      entityType: "vendor_order",
      entityId: slice.id,
      beforeSummary: { orderId: order.id, sliceId: slice.id, state: "DELIVERED" },
      afterSummary: { orderId: order.id, sliceId: slice.id, state: "ACCEPTED" },
    });
  });

  it("rollback: delivery after an M1-build hand-over still succeeds and brings the slice along", async () => {
    const ops = await staffMember();
    const order = await paidOrder();
    await command(ops, order.id, { action: "START_PREPARATION", reason: "Packed" });
    await command(ops, order.id, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-7" });
    const { slice: accepted } = await mirroredSlice(order.id);
    expect(accepted.state).toBe("ACCEPTED");

    // The M1 build hands over without knowing about slices: only the order and fulfilment move.
    await ownerQuery(`UPDATE commerce.orders SET state = 'DISPATCHED', version = version + 1 WHERE id = $1`, [order.id]);
    await ownerQuery(`UPDATE commerce.fulfillments SET state = 'COLLECTED', collected_at = now(), version = version + 1 WHERE order_id = $1`, [order.id]);
    expect((await db().vendorOrder.findUniqueOrThrow({ where: { id: accepted.id } })).state).toBe("ACCEPTED");

    await command(ops, order.id, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: new Date().toISOString(), confirmationReference: "Signed" });
    const { order: delivered, slice } = await mirroredSlice(order.id);
    expect(delivered.state).toBe("DELIVERED");
    expect(slice).toMatchObject({ id: accepted.id, state: "DELIVERED", acceptedAt: accepted.acceptedAt });
    const entries = await db().auditEvent.findMany({ where: { action: "VENDOR_ORDER_SLICE_RECONCILED" } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      entityId: accepted.id,
      beforeSummary: { orderId: order.id, sliceId: accepted.id, state: "ACCEPTED" },
      afterSummary: { orderId: order.id, sliceId: accepted.id, state: "DELIVERED" },
    });
  });

  it("rollback: a payment for an M1-build revision never rewrites the older revision's unmarked slice", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    await failedPayment(customer);
    const { attemptId } = await pay(customer, await readyCheckout(customer));
    const orderId = (await orderForAttempt(attemptId)).id;
    // The M1 build writes revision 2 without a slice and without marking revision 1 superseded.
    await ownerQuery(`DELETE FROM commerce.vendor_orders WHERE order_id = $1 AND snapshot_revision = 2`, [orderId]);
    await ownerQuery(`UPDATE commerce.vendor_orders SET superseded_at = NULL, version = 1 WHERE order_id = $1 AND snapshot_revision = 1`, [orderId]);
    const row = () => ownerQuery(`SELECT * FROM commerce.vendor_orders WHERE order_id = $1`, [orderId]).then((r) => r.rows);
    const before = await row();
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ snapshot_revision: 1, state: "AWAITING_PAYMENT", superseded_at: null });

    await drainJobs();
    await settleAndDrain();
    const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order).toMatchObject({ state: "PAID", snapshotRevision: 2 });
    expect(await row()).toEqual(before);
  });
});

describe("DR-011 lock order under contention", () => {
  /**
   * Sees every transaction the application aborts, even those transaction() retries on its
   * own: deadlocks (40P01), serialization failures (40001) and Prisma write conflicts (P2034).
   */
  function watchAbortedTransactions() {
    const client = db();
    const aborted: string[] = [];
    const original = client.$transaction.bind(client) as (...args: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(client, "$transaction").mockImplementation(((...args: unknown[]) =>
      original(...args).catch((error: unknown) => {
        const e = error as { message?: string; code?: unknown; meta?: unknown };
        const text = `${String(e?.code ?? "")} ${e?.message ?? ""} ${JSON.stringify(e?.meta ?? {})}`;
        if (/P2034|40P01|40001|deadlock detected|could not serialize|write conflict/i.test(text)) aborted.push(text);
        throw error;
      })) as never);
    return { aborted, restore: () => spy.mockRestore() };
  }
  /**
   * Backends blocked by the barrier, directly or behind another waiter (a second row-lock
   * waiter queues behind the first). Unrelated waits elsewhere in the cluster are not counted.
   */
  const blockedBehind = async (barrierPid: number) =>
    Number((await ownerQuery(
      `WITH RECURSIVE chain(pid) AS (
         SELECT a.pid FROM pg_stat_activity a WHERE $1::int = ANY(pg_blocking_pids(a.pid))
         UNION
         SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
       ) SELECT count(*)::int AS n FROM chain`,
      [barrierPid],
    )).rows[0].n);

  it("concurrent payment success and staff hold never deadlock, whichever reaches the locks first", async () => {
    const ops = await staffMember();
    const serum = await createProduct({
      sellerId: shop.seller.id, locationId: shop.location.id, dataOrigin: "SYNTHETIC_DEMO", brand: "Test Brand", description: "Test product",
      categorySlug: "skincare", slug: "race-serum", title: "Race Serum",
      variants: [{ sku: "T-RACE", priceRwf: 10000, lots: [{ quantity: 30 }] }],
    });
    const variantId = serum.variants[0]!.id;
    const watch = watchAbortedTransactions();
    try {
      for (let i = 0; i < 25; i++) {
        const paymentFirst = i % 2 === 0;
        const customer = await newCustomer();
        await addToCart(customer, variantId, 1);
        const ready = await readyCheckout(customer);
        const { attemptId } = await pay(customer, ready);
        const order = await orderForAttempt(attemptId);
        const success = () => applyVerifiedSuccess(attemptId, { amountRwf: ready.total, currency: "RWF", providerTransactionId: `race-${i}`, providerStatus: "COMPLETED", evidenceRef: `race-${i}` });
        // The hold is valid only after the payment: it expects the version the payment writes.
        const hold = () => applyOrderCommand(ops, order.id, { action: "HOLD", expectedVersion: order.version + 1, reason: "Check the parcel" }, key(), null);

        // Hold the checkout row (the first DR-011 lock) so both transactions queue on it in a
        // known order, then let them run against each other.
        let held!: (pid: number) => void;
        let release!: () => void;
        const holding = new Promise<number>((resolve) => { held = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const barrier = transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM commerce.checkouts WHERE id = ${order.checkoutId}::uuid FOR UPDATE`;
          const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          held(backend!.pid);
          await gate;
        });
        const settle = <T,>(p: Promise<T>) => p.then((value) => ({ status: "fulfilled" as const, value }), (reason: unknown) => ({ status: "rejected" as const, reason }));
        const starts = paymentFirst ? [success, hold] : [hold, success];
        const pending: Promise<{ status: "fulfilled"; value: unknown } | { status: "rejected"; reason: unknown }>[] = [];
        try {
          const barrierPid = await Promise.race([holding, barrier.then(() => { throw new Error("The barrier ended before it held the checkout."); })]);
          for (const [index, start] of starts.entries()) {
            pending.push(settle(start() as Promise<unknown>));
            await vi.waitFor(async () => expect(await blockedBehind(barrierPid)).toBeGreaterThanOrEqual(index + 1), { timeout: 5000 });
          }
        } finally {
          // Never leave the checkout row locked or a transaction running, even on a failed wait.
          release();
          await Promise.allSettled([barrier, ...pending]);
        }
        await barrier;
        const results = await Promise.all(pending);
        const [paid, held2] = paymentFirst ? results : [results[1]!, results[0]!];

        expect(paid).toEqual({ status: "fulfilled", value: "APPLIED" });
        if (paymentFirst) {
          expect(held2).toMatchObject({ status: "fulfilled" });
        } else {
          expect(held2).toMatchObject({ status: "rejected", reason: { code: "VERSION_CONFLICT" } });
        }
        const { order: after, slice } = await mirroredSlice(order.id);
        expect(after.state).toBe(paymentFirst ? "ON_HOLD" : "PAID");
        expect(slice.state).toBe(paymentFirst ? "ON_HOLD" : "ACCEPTED");
        expect(slice.acceptedAt).not.toBeNull();
      }
    } finally {
      watch.restore();
    }
    expect(watch.aborted).toEqual([]);
  });
});
