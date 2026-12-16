import { beforeEach, expect, it } from "vitest";
import { countWaitingVendorOrders } from "@/modules/vendors/orders";
import { addToCart, newCustomer, ownerQuery, pay, readyCheckout, resetDatabase, seedShop } from "./harness";

// Phase 2 M2b Task 4 (ruling R-H11): the Orders tab badge counts this seller's current Vendor Order
// slices that wait on the seller (PAID_PENDING_ACCEPT), and nothing from another seller.

beforeEach(resetDatabase);

async function thirdPartySeller(tag: string) {
  const { rows } = await ownerQuery(
    "INSERT INTO commerce.sellers (name, is_active, type, status, slug) VALUES ($1, true, 'THIRD_PARTY', 'APPROVED', $2) RETURNING id",
    [`Synthetic shell shop ${tag}`, `shell-shop-${tag}`],
  );
  return rows[0].id as string;
}

/** One real order to hang hand-written slices on; its own checkout slice is removed. */
async function anOrder() {
  const shop = await seedShop();
  const session = await newCustomer();
  await addToCart(session, shop.cleanser.id, 1);
  const started = await pay(session, await readyCheckout(session));
  const { rows } = await ownerQuery(
    "SELECT o.id FROM commerce.orders o JOIN commerce.payment_attempts a ON a.order_id = o.id WHERE a.id = $1",
    [started.attemptId],
  );
  await ownerQuery("DELETE FROM commerce.vendor_orders WHERE order_id = $1", [rows[0].id]);
  return rows[0].id as string;
}

let revision = 0;
function slice(orderId: string, sellerId: string, state: string, superseded = false) {
  revision += 1;
  return ownerQuery(
    `INSERT INTO commerce.vendor_orders
       (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, state, subtotal_rwf, line_count, accepted_at, superseded_at)
     VALUES ($1, $2, $3, 'THIRD_PARTY', 1, $4, $5::commerce."VendorOrderState", 15000, 1, $6, $7)`,
    [
      orderId,
      revision,
      sellerId,
      `BB-2345-ABCD-R${revision}-1`,
      state,
      state === "ACCEPTED" ? new Date() : null,
      superseded ? new Date() : null,
    ],
  );
}

it("counts only this seller's current slices waiting for acceptance", async () => {
  const orderId = await anOrder();
  const mine = await thirdPartySeller("mine");
  const theirs = await thirdPartySeller("theirs");
  expect(await countWaitingVendorOrders({ sellerId: mine })).toBe(0);

  await slice(orderId, mine, "PAID_PENDING_ACCEPT");
  await slice(orderId, mine, "PAID_PENDING_ACCEPT");
  await slice(orderId, mine, "PAID_PENDING_ACCEPT", true);
  for (const state of ["AWAITING_PAYMENT", "ACCEPTED", "READY_FOR_PICKUP", "DELIVERED", "CANCELLED_BEFORE_PICKUP", "ON_HOLD"]) {
    await slice(orderId, mine, state);
  }
  await slice(orderId, theirs, "PAID_PENDING_ACCEPT");

  expect(await countWaitingVendorOrders({ sellerId: mine })).toBe(2);
  expect(await countWaitingVendorOrders({ sellerId: theirs })).toBe(1);
});
