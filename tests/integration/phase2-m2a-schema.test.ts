import { readFileSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { db, type Tx } from "@/server/db";
import { addToCart, newCustomer, ownerQuery, pay, readyCheckout, resetDatabase, seedShop } from "./harness";

beforeEach(resetDatabase);

function asRuntime<T>(run: (tx: Tx) => Promise<T>) {
  return db().$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL ROLE beautybox_runtime`;
    return run(tx);
  });
}

function postgresError(originalCode: string, message: string) {
  return { meta: { driverAdapterError: { cause: { originalCode, originalMessage: expect.stringContaining(message) } } } };
}

/** One real order; returns it with the shop. */
async function paidOrder() {
  const shop = await seedShop();
  const session = await newCustomer();
  await addToCart(session, shop.cleanser.id, 1);
  const ready = await readyCheckout(session);
  const started = await pay(session, ready);
  const { rows } = await ownerQuery(`SELECT o.id, o.seller_id, o.primary_seller_id FROM commerce.orders o
     JOIN commerce.payment_attempts a ON a.order_id = o.id WHERE a.id = $1`, [started.attemptId]);
  // Checkout already wrote this order's slice (Task 2); start from no slices so these
  // tests exercise the table's own constraints with hand-written rows.
  await ownerQuery(`DELETE FROM commerce.vendor_orders WHERE order_id = $1`, [rows[0].id]);
  return { shop, order: rows[0] as { id: string; seller_id: string; primary_seller_id: string | null } };
}

function insertSlice(orderId: string, sellerId: string, overrides: Record<string, string | number | null> = {}) {
  const v = {
    snapshot_revision: 1, slice_index: 1, reference: "BB-2345-ABCD-R1-1", state: "AWAITING_PAYMENT",
    subtotal_rwf: 15000, line_count: 1, accepted_at: null, ...overrides,
  };
  return ownerQuery(
    `INSERT INTO commerce.vendor_orders
       (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, state, subtotal_rwf, line_count, accepted_at)
     VALUES ($1, $2, $3, 'FIRST_PARTY', $4, $5, $6::commerce."VendorOrderState", $7, $8, $9)`,
    [orderId, v.snapshot_revision, sellerId, v.slice_index, v.reference, v.state, v.subtotal_rwf, v.line_count, v.accepted_at],
  );
}

/** Copies an order row with new identity, leaving primary_seller_id out of the column list when asked. */
async function cloneOrder(sourceId: string, over: Record<string, unknown>, omitPrimary: boolean) {
  const { rows } = await ownerQuery(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'commerce' AND table_name = 'orders' ORDER BY ordinal_position`,
  );
  const cols = rows.map((r: { column_name: string }) => r.column_name).filter((c) => !(omitPrimary && c === "primary_seller_id"));
  const list = cols.map((c) => `"${c}"`).join(", ");
  const pick = cols.map((c) => `rec."${c}"`).join(", ");
  const result = await ownerQuery(
    `INSERT INTO commerce.orders (${list})
     SELECT ${pick} FROM commerce.orders src,
       LATERAL jsonb_populate_record(NULL::commerce.orders, to_jsonb(src) || $2::jsonb) rec
     WHERE src.id = $1
     RETURNING id, seller_id, primary_seller_id`,
    [sourceId, JSON.stringify(over)],
  );
  return result.rows[0] as { id: string; seller_id: string; primary_seller_id: string | null };
}

it("creates vendor_orders with the spec indexes", async () => {
  const { rows } = await ownerQuery(
    `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'commerce' AND tablename = 'vendor_orders'`,
  );
  const byName = new Map(rows.map((r: { indexname: string; indexdef: string }) => [r.indexname, r.indexdef]));
  expect(byName.has("vendor_orders_seller_id_state_created_at_id_idx")).toBe(true);
  const sla = byName.get("vendor_orders_sla_open_idx") ?? "";
  expect(sla).toContain("WHERE (state = ANY (ARRAY['PAID_PENDING_ACCEPT'");
  expect(sla).toContain("'ACCEPTED'");
});

it("rejects malformed slices", async () => {
  const { order } = await paidOrder();
  const check = (name: string) => ({ code: "23514", constraint: name });
  await expect(insertSlice(order.id, order.seller_id, { slice_index: 0 })).rejects.toMatchObject(check("vendor_orders_slice_index_positive"));
  await expect(insertSlice(order.id, order.seller_id, { snapshot_revision: 0 })).rejects.toMatchObject(check("vendor_orders_revision_positive"));
  await expect(insertSlice(order.id, order.seller_id, { subtotal_rwf: -1 })).rejects.toMatchObject(check("vendor_orders_subtotal_nonnegative"));
  await expect(insertSlice(order.id, order.seller_id, { line_count: 0 })).rejects.toMatchObject(check("vendor_orders_line_count_positive"));
  await expect(insertSlice(order.id, order.seller_id, { reference: "BB-1234-ABCD-R0-1" })).rejects.toMatchObject(check("vendor_orders_reference_format"));
  await expect(insertSlice(order.id, order.seller_id, { state: "ACCEPTED", accepted_at: null })).rejects.toMatchObject(check("vendor_orders_accepted_at"));

  await expect(insertSlice(order.id, order.seller_id)).resolves.toBeDefined();
  const unique = (name: string) => ({ code: "23505", constraint: name });
  // Each case differs from the stored slice only in what its own unique key ignores.
  await expect(insertSlice(order.id, order.seller_id, { slice_index: 2, reference: "BB-2345-ABCD-R1-2" })).rejects.toMatchObject(
    unique("vendor_orders_order_id_snapshot_revision_seller_id_key"),
  );
  const other = await db().seller.create({ data: { name: "Other seller", isActive: true } });
  await expect(insertSlice(order.id, other.id, { reference: "BB-2345-ABCD-R1-2" })).rejects.toMatchObject(
    unique("vendor_orders_order_id_snapshot_revision_slice_index_key"),
  );
  await expect(insertSlice(order.id, order.seller_id, { snapshot_revision: 2 })).rejects.toMatchObject(unique("vendor_orders_reference_key"));
  // The same rows with their own keys are accepted.
  await expect(insertSlice(order.id, other.id, { slice_index: 2, reference: "BB-2345-ABCD-R1-2" })).resolves.toBeDefined();
  await expect(insertSlice(order.id, order.seller_id, { snapshot_revision: 2, reference: "BB-2345-ABCD-R2-1" })).resolves.toBeDefined();
});

it("runtime role can insert, lock and update but not delete or truncate", async () => {
  const { order } = await paidOrder();
  await expect(asRuntime(async (tx) => {
    const inserted = await tx.$executeRaw`INSERT INTO commerce.vendor_orders
        (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, state, subtotal_rwf, line_count)
      VALUES (${order.id}::uuid, 1, ${order.seller_id}::uuid, 'FIRST_PARTY', 1, 'BB-2345-ABCD-R1-1', 'AWAITING_PAYMENT', 15000, 1)`;
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce.vendor_orders WHERE order_id = ${order.id}::uuid FOR UPDATE`;
    const updated = await tx.$executeRaw`UPDATE commerce.vendor_orders SET version = version + 1 WHERE order_id = ${order.id}::uuid`;
    return { inserted, locked: locked.length, updated };
  })).resolves.toEqual({ inserted: 1, locked: 1, updated: 1 });
  const { rows } = await ownerQuery(`SELECT version FROM commerce.vendor_orders WHERE order_id = $1`, [order.id]);
  expect(rows).toEqual([{ version: 2 }]);
  // Each refused operation aborts its transaction, so each gets its own.
  await expect(asRuntime((tx) => tx.$executeRaw`DELETE FROM commerce.vendor_orders`)).rejects.toMatchObject(
    postgresError("42501", "permission denied"),
  );
  await expect(asRuntime((tx) => tx.$executeRaw`TRUNCATE commerce.vendor_orders`)).rejects.toMatchObject(
    postgresError("42501", "permission denied"),
  );
});

it("fills primary_seller_id on insert when omitted and keeps an explicit value", async () => {
  const { shop, order } = await paidOrder();
  const other = await db().seller.create({ data: { name: "Other seller", isActive: true } });
  const second = await readyCheckout(await newCustomerWithItem(shop));

  const omitted = await cloneOrder(order.id, { id: crypto.randomUUID(), reference: "BB-TEST-0001", checkout_id: second.checkout.id }, true);
  expect(omitted.primary_seller_id).toBe(omitted.seller_id);

  const third = await readyCheckout(await newCustomerWithItem(shop));
  const explicit = await cloneOrder(
    order.id,
    { id: crypto.randomUUID(), reference: "BB-TEST-0002", checkout_id: third.checkout.id, primary_seller_id: other.id },
    false,
  );
  expect(explicit.primary_seller_id).toBe(other.id);
});

async function newCustomerWithItem(shop: Awaited<ReturnType<typeof seedShop>>) {
  const customer = await newCustomer();
  await addToCart(customer, shop.cleanser.id, 1);
  return customer;
}

it("backfill leaves no null primary seller", async () => {
  const { order } = await paidOrder();
  expect(order.primary_seller_id).toBe(order.seller_id);
  // The trigger only fires on insert, so an update can recreate the pre-migration null.
  await ownerQuery(`UPDATE commerce.orders SET primary_seller_id = NULL WHERE id = $1`, [order.id]);
  // Replay the migration's own backfill block, so a broken or deleted statement fails here.
  const migration = readFileSync("prisma/migrations/20261216000000_phase2_m2a_vendor_orders/migration.sql", "utf8");
  const backfill = migration.match(/-- Begin backfill([\s\S]*?)-- End backfill/);
  expect(backfill).toBeTruthy();
  await ownerQuery(backfill![1]!);
  const { rows } = await ownerQuery(`SELECT count(*)::int AS n FROM commerce.orders WHERE primary_seller_id IS NULL`);
  expect(rows[0].n).toBe(0);
});

it("job types exist", async () => {
  const { rows } = await ownerQuery(`SELECT unnest(enum_range(NULL::commerce."JobType"))::text AS value`);
  const values = rows.map((r: { value: string }) => r.value);
  expect(values).toEqual(
    expect.arrayContaining(["VENDOR_PUSH_SEND", "MEDIA_PUBLIC_SYNC_BATCH", "VENDOR_ORDER_SLA_CHECK", "VENDOR_PAYOUT_EXECUTE"]),
  );
});
