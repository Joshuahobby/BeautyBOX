import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { prepareStaffCheckout, requestStaffDraftPayment } from "@/modules/orders/staff-draft";
import type { StaffIdentity } from "@/modules/staff/identity";
import { PHONES, addToCart, drainJobs, key, newCustomer, ownerQuery, pay, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";

// Phase 2 M2a: every order snapshot revision gets one FIRST_PARTY Vendor Order slice,
// and older revisions' slices are marked superseded, never rewritten.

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

  it("a refused slice plan rolls back the whole snapshot", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    await addToCart(customer, shop.lipBrownie.id, 1);
    await failedPayment(customer);
    const ready = await readyCheckout(customer);
    const before = await counts();
    expect(before).toEqual({ orders: 1, lines: 2, slices: 1 });

    // As table owner, hand one carted product to a third-party seller after the checkout is ready.
    const other = await db().seller.create({ data: { name: "Other shop", type: "THIRD_PARTY", status: "APPROVED", isActive: true } });
    await ownerQuery(
      `UPDATE commerce.products SET seller_id = $1 WHERE id = (SELECT product_id FROM commerce.variants WHERE id = $2)`,
      [other.id, shop.lipBrownie.id],
    );

    await expect(pay(customer, ready)).rejects.toBeDefined();
    expect(await counts()).toEqual(before);
    const order = await db().order.findFirstOrThrow();
    expect(order.snapshotRevision).toBe(1);
    expect((await slicesFor(order.id)).map((s) => s.supersededAt)).toEqual([null]);
  });
});
