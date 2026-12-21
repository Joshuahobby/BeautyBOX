import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { applyOrderCommand } from "@/modules/fulfillment/commands";
import { db } from "@/server/db";
import { PHONES, addToCart, drainJobs, key, newCustomer, ownerQuery, pay, readyCheckout, resetDatabase, seedShop, settleAndDrain } from "./harness";

// Phase 2 M3a Task 1: the financial core schema. Each test states the rule it pins.

const MIGRATION = "prisma/migrations/20261221000000_phase2_m3a_financial_core/migration.sql";

beforeEach(resetDatabase);

type Row = Record<string, unknown>;

/** Runs one statement as the runtime role, as the app does (DR-009). */
function asRuntime(sql: string, params: unknown[] = []) {
  return db().$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL ROLE beautybox_runtime`;
    return tx.$queryRawUnsafe<Row[]>(sql, ...params);
  });
}

/** A PostgreSQL error raised through Prisma's driver adapter. */
const pgError = (code: string, message = "") => ({
  meta: { driverAdapterError: { cause: { originalCode: code, originalMessage: expect.stringContaining(message) } } },
});

/** A PostgreSQL error raised through the owner's pg connection. */
const ownerError = (code: string, constraint?: string) => (constraint ? { code, constraint } : { code });

/** A statement block of the migration between `-- Begin <name>` and `-- End <name>`. */
function migrationBlock(name: string) {
  const text = readFileSync(MIGRATION, "utf8");
  const match = text.match(new RegExp(`-- Begin ${name}\\r?\\n([\\s\\S]*?)-- End ${name}`));
  expect(match, `migration block "${name}"`).toBeTruthy();
  return match![1]!;
}

/** One real first-party order paid through checkout: the M2c build's own write path. */
async function paidOrder() {
  const shop = await seedShop();
  const session = await newCustomer();
  await addToCart(session, shop.cleanser.id, 1);
  const ready = await readyCheckout(session);
  const started = await pay(session, ready);
  await drainJobs();
  await settleAndDrain();
  const { rows } = await ownerQuery(
    `SELECT o.id AS order_id, o.seller_id, o.reference, o.snapshot_revision, o.delivery_rwf,
            r.id AS receipt_id, v.id AS vendor_order_id, l.id AS order_line_id
       FROM commerce.payment_attempts a
       JOIN commerce.orders o ON o.id = a.order_id
       JOIN commerce.payment_receipts r ON r.attempt_id = a.id
       JOIN commerce.vendor_orders v ON v.order_id = o.id AND v.snapshot_revision = o.snapshot_revision
       JOIN commerce.order_lines l ON l.order_id = o.id AND l.snapshot_revision = o.snapshot_revision
      WHERE a.id = $1`,
    [started.attemptId],
  );
  expect(rows).toHaveLength(1);
  return rows[0] as {
    order_id: string; seller_id: string; reference: string; snapshot_revision: number; delivery_rwf: string;
    receipt_id: string; vendor_order_id: string; order_line_id: string;
  };
}

type Order = Awaited<ReturnType<typeof paidOrder>>;

let sellerCounter = 0;
async function thirdPartySeller(commissionBpsOverride: number | null = null) {
  sellerCounter += 1;
  return db().seller.create({
    data: { name: `Amina Beauty ${sellerCounter}`, type: "THIRD_PARTY", status: "APPROVED", isActive: true, commissionBpsOverride },
  });
}

/** A slice inserted the way the M2c build writes it: no commission columns. */
function insertM2cSlice(order: Order, sellerId: string, sellerType: string, sliceIndex: number, subtotal: number) {
  return asRuntime(
    `INSERT INTO commerce.vendor_orders
       (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, state, subtotal_rwf, line_count)
     VALUES ($1::uuid, $2, $3::uuid, $4::commerce."SellerType", $5, $6, 'AWAITING_PAYMENT', $7::bigint, 1)
     RETURNING id, commission_bps, commission_rwf::text, vendor_net_rwf::text, commission_rule`,
    [order.order_id, order.snapshot_revision, sellerId, sellerType, sliceIndex,
      `${order.reference}-R${order.snapshot_revision}-${sliceIndex}`, subtotal],
  ).then((rows) => rows[0] as { id: string; commission_bps: number; commission_rwf: string; vendor_net_rwf: string; commission_rule: string });
}

async function staffId() {
  const member = await db().staffMember.create({
    data: { authUserId: crypto.randomUUID(), email: `ops-${crypto.randomUUID()}@example.test`, displayName: "Ops", role: "OPERATIONS" },
  });
  return member.id;
}

async function openCase(order: Order, state: "OPEN" | "CLOSED" = "OPEN") {
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.refund_cases (order_id, receipt_id, source, state, reason, closed_at)
     VALUES ($1, $2, 'STAFF_REQUEST', $3::commerce."RefundCaseState", 'Test case', CASE WHEN $3 = 'CLOSED' THEN now() END)
     RETURNING id`,
    [order.order_id, order.receipt_id, state],
  );
  return rows[0].id as string;
}

async function insertRefund(caseId: string, order: Order, amount: number) {
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.refunds (case_id, receipt_id, amount_rwf, reason) VALUES ($1, $2, $3, 'Test refund') RETURNING id`,
    [caseId, order.receipt_id, amount],
  );
  return rows[0].id as string;
}

async function insertObligation(caseId: string, order: Order, amount: number, dedupeKey = `test:${crypto.randomUUID()}`) {
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.refund_obligations (case_id, order_id, receipt_id, source, amount_rwf, dedupe_key)
     VALUES ($1, $2, $3, 'PARTIAL_CANCEL', $4, $5) RETURNING id`,
    [caseId, order.order_id, order.receipt_id, amount, dedupeKey],
  );
  return rows[0].id as string;
}

async function insertAllocation(refundId: string, obligationId: string, intended: number) {
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.refund_allocations (refund_id, obligation_id, intended_amount_rwf) VALUES ($1, $2, $3) RETURNING id`,
    [refundId, obligationId, intended],
  );
  return rows[0].id as string;
}

async function insertReturnRecord(order: Order, staff: string) {
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.return_records
       (order_id, receipt_id, reason, sealed_attested, disposition, collection_fee_rwf, refund_rwf, recorded_by_staff_id, idempotency_key)
     VALUES ($1, $2, 'FAULTY', false, 'RESTOCK', 0, 15000, $3, $4) RETURNING id`,
    [order.order_id, order.receipt_id, staff, `test-${crypto.randomUUID()}`],
  );
  return rows[0].id as string;
}

async function insertReturnLine(recordId: string, order: Order, over: { vendorOrderId?: string; orderLineId?: string } = {}) {
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.return_lines
       (return_record_id, order_line_id, vendor_order_id, quantity, first_unit, last_unit, net_rwf, commission_rwf)
     VALUES ($1, $2, $3, 1, 1, 1, 15000, 0) RETURNING id`,
    [recordId, over.orderLineId ?? order.order_line_id, over.vendorOrderId ?? order.vendor_order_id],
  );
  return rows[0].id as string;
}

function insertPayout(sellerId: string, staff: string, state = "PROCESSING", amount = 5000) {
  return ownerQuery(
    `INSERT INTO commerce.vendor_payouts
       (seller_id, state, adapter, amount_rwf, destination_version, destination_masked, destination_snapshot_encrypted, created_by_staff_id)
     VALUES ($1, $2::commerce."PayoutState", 'MANUAL_FINANCE', $3, 1, '+250 78* *** 456', 'enc:v1:test', $4) RETURNING id`,
    [sellerId, state, amount, staff],
  ).then(({ rows }) => rows[0].id as string);
}

function ledgerInsert(sql: { sellerId: string; type: string; amount: number; dedupeKey: string; vendorOrderId?: string | null; vendorPayoutId?: string | null; returnRecordId?: string | null }) {
  return asRuntime(
    `INSERT INTO commerce.vendor_ledger_entries
       (seller_id, type, amount_rwf, available_at, vendor_order_id, vendor_payout_id, return_record_id, dedupe_key)
     VALUES ($1::uuid, $2::commerce."LedgerEntryType", $3::bigint, now(), $4::uuid, $5::uuid, $6::uuid, $7)
     RETURNING id`,
    [sql.sellerId, sql.type, sql.amount, sql.vendorOrderId ?? null, sql.vendorPayoutId ?? null, sql.returnRecordId ?? null, sql.dedupeKey],
  );
}

// ---------------------------------------------------------------- vendor_orders commission (DR-037)

describe("commission on vendor_orders", () => {
  it("the M2c checkout path still writes a first-party slice, and the trigger fills 0 / 0 / subtotal / LR1", async () => {
    const order = await paidOrder();
    const { rows } = await ownerQuery(
      `SELECT commission_bps, commission_rwf::text, vendor_net_rwf::text, subtotal_rwf::text, commission_rule
         FROM commerce.vendor_orders WHERE id = $1`,
      [order.vendor_order_id],
    );
    expect(rows[0]).toEqual({ commission_bps: 0, commission_rwf: "0", vendor_net_rwf: rows[0].subtotal_rwf, subtotal_rwf: "15000", commission_rule: "LR1" });
  });

  it("an M2c-shaped third-party slice gets its seller's override, rounded half up", async () => {
    const order = await paidOrder();
    const seller = await thirdPartySeller(1250);
    // (10001 * 1250 + 5000) / 10000 = 1250
    expect(await insertM2cSlice(order, seller.id, "THIRD_PARTY", 2, 10001)).toMatchObject({
      commission_bps: 1250, commission_rwf: "1250", vendor_net_rwf: "8751", commission_rule: "LR1",
    });
    // (4 * 1250 + 5000) / 10000 = 1: exactly half a franc rounds up.
    const other = await thirdPartySeller(1250);
    expect(await insertM2cSlice(order, other.id, "THIRD_PARTY", 3, 4)).toMatchObject({ commission_rwf: "1", vendor_net_rwf: "3" });
  });

  it("a third-party seller without an override gets the latest settings default", async () => {
    const order = await paidOrder();
    const seller = await thirdPartySeller(null);
    const { rows } = await ownerQuery(`SELECT default_commission_bps FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`);
    expect(rows[0].default_commission_bps).toBe(1000);
    expect(await insertM2cSlice(order, seller.id, "THIRD_PARTY", 2, 10001)).toMatchObject({
      commission_bps: 1000, commission_rwf: "1000", vendor_net_rwf: "9001", commission_rule: "LR1",
    });
  });

  it("an explicit commission is kept, and the columns must agree", async () => {
    const order = await paidOrder();
    const seller = await thirdPartySeller(1250);
    const insert = (bps: number | null, commission: number | null, net: number | null, rule: string | null) => ownerQuery(
      `INSERT INTO commerce.vendor_orders
         (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, subtotal_rwf, line_count,
          commission_bps, commission_rwf, vendor_net_rwf, commission_rule)
       VALUES ($1, $2, $3, 'THIRD_PARTY', 2, $4, 1000, 1, $5, $6, $7, $8) RETURNING commission_bps, commission_rwf::text`,
      [order.order_id, order.snapshot_revision, seller.id, `${order.reference}-R${order.snapshot_revision}-2`, bps, commission, net, rule],
    );
    await expect(insert(5001, 0, 1000, "LR1")).rejects.toMatchObject(ownerError("23514", "vendor_orders_commission_bps_range"));
    await expect(insert(1000, 100, 901, "LR1")).rejects.toMatchObject(ownerError("23514", "vendor_orders_commission_sums_to_subtotal"));
    await expect(insert(1000, 100, null, "LR1")).rejects.toMatchObject(ownerError("23514", "vendor_orders_commission_complete"));
    const kept = await insert(2000, 200, 800, "LR1");
    expect(kept.rows[0]).toEqual({ commission_bps: 2000, commission_rwf: "200" });
  });

  it("the migration fills existing first-party slices and stops on a third-party one (R2)", async () => {
    const order = await paidOrder();
    // A pre-migration slice: written with the fill trigger off, so its commission is NULL.
    await ownerQuery(`BEGIN;
      ALTER TABLE commerce.vendor_orders DISABLE TRIGGER vendor_orders_fill_commission;
      INSERT INTO commerce.vendor_orders
        (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, subtotal_rwf, line_count)
        VALUES ('${order.order_id}', 2, '${order.seller_id}', 'FIRST_PARTY', 1, '${order.reference}-R2-1', 7000, 1);
      ALTER TABLE commerce.vendor_orders ENABLE TRIGGER vendor_orders_fill_commission;
      COMMIT;`);
    const nulls = () => ownerQuery(`SELECT count(*)::int AS n FROM commerce.vendor_orders WHERE commission_bps IS NULL`).then((r) => r.rows[0].n);
    expect(await nulls()).toBe(1);

    await ownerQuery(migrationBlock("commission backfill"));
    expect(await nulls()).toBe(0);
    const { rows } = await ownerQuery(
      `SELECT commission_bps, commission_rwf::text, vendor_net_rwf::text, commission_rule FROM commerce.vendor_orders WHERE snapshot_revision = 2`,
    );
    expect(rows).toEqual([{ commission_bps: 0, commission_rwf: "0", vendor_net_rwf: "7000", commission_rule: "LR1" }]);

    // A third-party slice without commission cannot be filled with 0: the migration stops instead.
    const seller = await thirdPartySeller(1250);
    await ownerQuery(`BEGIN;
      ALTER TABLE commerce.vendor_orders DISABLE TRIGGER vendor_orders_fill_commission;
      INSERT INTO commerce.vendor_orders
        (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, subtotal_rwf, line_count)
        VALUES ('${order.order_id}', 2, '${seller.id}', 'THIRD_PARTY', 2, '${order.reference}-R2-2', 5000, 1);
      ALTER TABLE commerce.vendor_orders ENABLE TRIGGER vendor_orders_fill_commission;
      COMMIT;`);
    await expect(ownerQuery(migrationBlock("commission backfill"))).rejects.toThrow(/third-party seller/);
    expect(await nulls()).toBe(1);
  });

  it("new slice columns have their bounds", async () => {
    const order = await paidOrder();
    const update = (set: string) => ownerQuery(`UPDATE commerce.vendor_orders SET ${set} WHERE id = $1`, [order.vendor_order_id]);
    await expect(update("leg_delivery_rwf = -1")).rejects.toMatchObject(ownerError("23514", "vendor_orders_leg_delivery_nonnegative"));
    await expect(update("payout_hold_hours_snapshot = 721")).rejects.toMatchObject(ownerError("23514", "vendor_orders_payout_hold_hours_range"));
    await expect(update("leg_delivery_rwf = 1500, payout_hold_hours_snapshot = 168, delivered_confirmed_at = now(), cancelled_at = now(), cancellation_reason = 'x'")).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------- orders.effective_delivery_rwf

describe("effective delivery", () => {
  it("is filled from delivery_rwf on insert, backfilled by the migration, and never above what was charged", async () => {
    const order = await paidOrder();
    const read = () => ownerQuery(`SELECT effective_delivery_rwf::text AS e, delivery_rwf::text AS d FROM commerce.orders WHERE id = $1`, [order.order_id]).then((r) => r.rows[0]);
    const filled = await read();
    expect(filled.e).toBe(filled.d);
    expect(Number(filled.d)).toBeGreaterThan(0);

    // The trigger fires on insert and on a change of delivery_rwf only, so an update of
    // effective_delivery_rwf alone recreates a pre-migration row.
    await ownerQuery(`UPDATE commerce.orders SET effective_delivery_rwf = NULL WHERE id = $1`, [order.order_id]);
    await ownerQuery(migrationBlock("delivery backfill"));
    expect((await read()).e).toBe(filled.d);

    const set = (value: string) => ownerQuery(`UPDATE commerce.orders SET effective_delivery_rwf = ${value} WHERE id = $1`, [order.order_id]);
    await expect(set("-1")).rejects.toMatchObject(ownerError("23514", "orders_effective_delivery_bounds"));
    await expect(set("delivery_rwf + 1")).rejects.toMatchObject(ownerError("23514", "orders_effective_delivery_bounds"));
    await expect(set("0")).resolves.toBeDefined();
  });

  it("follows delivery_rwf when the live build rewrites the fee, and keeps an explicit change (DR-037)", async () => {
    const order = await paidOrder();
    const read = () => ownerQuery(`SELECT effective_delivery_rwf::text AS e, delivery_rwf::text AS d FROM commerce.orders WHERE id = $1`, [order.order_id]).then((r) => r.rows[0]);
    // The M2c build changes delivery_rwf together with total_rwf (OVERRIDE_DELIVERY_FEE, a new payment intent).
    const setFee = (fee: number) => asRuntime(
      `UPDATE commerce.orders SET delivery_rwf = $2::bigint, total_rwf = products_rwf + $2::bigint WHERE id = $1::uuid RETURNING effective_delivery_rwf::text AS e`,
      [order.order_id, fee],
    );
    await expect(setFee(1000)).resolves.toEqual([{ e: "1000" }]);
    await expect(setFee(4000)).resolves.toEqual([{ e: "4000" }]);
    // An update that leaves delivery_rwf alone keeps an explicit effective fee (Task 7's path).
    const update = (set: string) => asRuntime(`UPDATE commerce.orders SET ${set} WHERE id = $1::uuid RETURNING effective_delivery_rwf::text AS e`, [order.order_id]);
    await expect(update("effective_delivery_rwf = 2500")).resolves.toEqual([{ e: "2500" }]);
    await expect(update("version = version + 1")).resolves.toEqual([{ e: "2500" }]);
    await expect(update("delivery_rwf = 4000, total_rwf = products_rwf + 4000")).resolves.toEqual([{ e: "2500" }]);
    // Setting both in one statement keeps the explicit value.
    await expect(update("delivery_rwf = 3000, total_rwf = products_rwf + 3000, effective_delivery_rwf = 1200")).resolves.toEqual([{ e: "1200" }]);
    expect(await read()).toEqual({ e: "1200", d: "3000" });
  });

  it("a staff delivery-fee override to a lower fee on an unpaid order still works and moves the effective fee", async () => {
    const shop = await seedShop();
    const session = await newCustomer();
    await addToCart(session, shop.cleanser.id, 1);
    const ready = await readyCheckout(session);
    const started = await pay(session, ready, { phone: PHONES.fail });
    await drainJobs();
    await settleAndDrain();
    const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: started.attemptId } });
    const before = await db().order.findUniqueOrThrow({ where: { id: attempt.orderId } });
    expect(before.state).toBe("AWAITING_PAYMENT");
    expect(before.effectiveDeliveryRwf).toBe(before.deliveryRwf);
    const lower = Number(before.deliveryRwf) - 500;
    expect(lower).toBeGreaterThan(0);

    const authUserId = crypto.randomUUID();
    const member = await db().staffMember.create({
      data: { authUserId, email: `ops-${authUserId.slice(0, 6)}@example.test`, displayName: "Ops", role: "OPERATIONS" },
    });
    const ops = { staffId: member.id, authUserId, role: member.role, displayName: member.displayName, email: member.email, roleVersion: member.roleVersion };
    await applyOrderCommand(
      ops, before.id, { action: "OVERRIDE_DELIVERY_FEE", expectedVersion: before.version, reason: "Fee correction", deliveryRwf: lower }, key(), null,
    );

    const after = await db().order.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.deliveryRwf).toBe(BigInt(lower));
    expect(after.effectiveDeliveryRwf).toBe(BigInt(lower));
  });
});

// ---------------------------------------------------------------- seller ledger

describe("vendor_ledger_entries", () => {
  it("refuses first-party sellers, cross-tenant links and wrong signs; accepts a matching entry", async () => {
    const order = await paidOrder();
    const sellerA = await thirdPartySeller(1250);
    const sellerB = await thirdPartySeller(1250);
    const sliceA = await insertM2cSlice(order, sellerA.id, "THIRD_PARTY", 2, 10001);
    const sliceB = await insertM2cSlice(order, sellerB.id, "THIRD_PARTY", 3, 5000);
    const staff = await staffId();
    const payoutB = await insertPayout(sellerB.id, staff);

    await expect(ledgerInsert({ sellerId: order.seller_id, type: "EARNING", amount: 100, vendorOrderId: order.vendor_order_id, dedupeKey: `earning:${order.vendor_order_id}` }))
      .rejects.toMatchObject(pgError("23514", "third-party sellers only"));
    await expect(ledgerInsert({ sellerId: sellerA.id, type: "EARNING", amount: 100, vendorOrderId: sliceB.id, dedupeKey: `earning:${sliceB.id}` }))
      .rejects.toMatchObject(pgError("23514", "different sellers"));
    await expect(ledgerInsert({ sellerId: sellerA.id, type: "PAYOUT_DEBIT", amount: -100, vendorPayoutId: payoutB, dedupeKey: `payout-debit:${payoutB}` }))
      .rejects.toMatchObject(pgError("23514", "different sellers"));
    await expect(ledgerInsert({ sellerId: sellerA.id, type: "EARNING", amount: -100, vendorOrderId: sliceA.id, dedupeKey: `earning:${sliceA.id}` }))
      .rejects.toMatchObject(pgError("23514", "vendor_ledger_entries_amount_sign"));
    await expect(ledgerInsert({ sellerId: sellerA.id, type: "EARNING", amount: 100, vendorOrderId: sliceA.id, dedupeKey: `payout-debit:${sliceA.id}` }))
      .rejects.toMatchObject(pgError("23514", "vendor_ledger_entries_dedupe_key_type"));
    await expect(ledgerInsert({ sellerId: sellerA.id, type: "EARNING", amount: 100, dedupeKey: `earning:${sliceA.id}` }))
      .rejects.toMatchObject(pgError("23514", "vendor_ledger_entries_links"));

    await expect(ledgerInsert({ sellerId: sellerA.id, type: "EARNING", amount: 8751, vendorOrderId: sliceA.id, dedupeKey: `earning:${sliceA.id}` }))
      .resolves.toHaveLength(1);
    await expect(ledgerInsert({ sellerId: sellerA.id, type: "EARNING", amount: 8751, vendorOrderId: sliceA.id, dedupeKey: `earning:${sliceA.id}` }))
      .rejects.toMatchObject(pgError("23505", "vendor_ledger_entries_dedupe_key_key"));
    await expect(ledgerInsert({ sellerId: sellerB.id, type: "PAYOUT_DEBIT", amount: -5000, vendorPayoutId: payoutB, dedupeKey: `payout-debit:${payoutB}` }))
      .resolves.toHaveLength(1);
    // A return link always comes with its vendor order, so the return's seller check always runs.
    const record = await insertReturnRecord(order, staff);
    await expect(ledgerInsert({ sellerId: sellerA.id, type: "MANUAL_ADJUSTMENT", amount: -50, returnRecordId: record, dedupeKey: `adjustment:${crypto.randomUUID()}` }))
      .rejects.toMatchObject(pgError("23514", "vendor_ledger_entries_links"));
    await expect(ledgerInsert({ sellerId: sellerA.id, type: "MANUAL_ADJUSTMENT", amount: -50, dedupeKey: `adjustment:${crypto.randomUUID()}` }))
      .resolves.toHaveLength(1);
  });

  it("a return entry must belong to the return's order", async () => {
    const order = await paidOrder();
    const other = await paidOrderOnSameShop();
    const seller = await thirdPartySeller(1250);
    const slice = await insertM2cSlice(order, seller.id, "THIRD_PARTY", 2, 10001);
    const staff = await staffId();
    const otherReturn = await insertReturnRecord(other, staff);
    await expect(ledgerInsert({
      sellerId: seller.id, type: "RETURN_CLAWBACK", amount: -100, vendorOrderId: slice.id, returnRecordId: otherReturn, dedupeKey: `clawback:${otherReturn}:${slice.id}`,
    })).rejects.toMatchObject(pgError("23514", "return belongs to another order"));
  });
});

/** A second paid order on the shop seeded by an earlier paidOrder() call. */
async function paidOrderOnSameShop(): Promise<Order> {
  const { rows: variants } = await ownerQuery(`SELECT id FROM commerce.variants WHERE sku = 'T-CLEANSER'`);
  const session = await newCustomer();
  await addToCart(session, variants[0].id, 1);
  const ready = await readyCheckout(session);
  const started = await pay(session, ready);
  await drainJobs();
  await settleAndDrain();
  const { rows } = await ownerQuery(
    `SELECT o.id AS order_id, o.seller_id, o.reference, o.snapshot_revision, o.delivery_rwf,
            r.id AS receipt_id, v.id AS vendor_order_id, l.id AS order_line_id
       FROM commerce.payment_attempts a
       JOIN commerce.orders o ON o.id = a.order_id
       JOIN commerce.payment_receipts r ON r.attempt_id = a.id
       JOIN commerce.vendor_orders v ON v.order_id = o.id AND v.snapshot_revision = o.snapshot_revision
       JOIN commerce.order_lines l ON l.order_id = o.id AND l.snapshot_revision = o.snapshot_revision
      WHERE a.id = $1`,
    [started.attemptId],
  );
  return rows[0] as Order;
}

// ---------------------------------------------------------------- immutability (forbid_mutation)

describe("append-only financial records", () => {
  it("ledger entries, return records, return lines and obligations reject UPDATE and DELETE", async () => {
    const order = await paidOrder();
    const seller = await thirdPartySeller(1250);
    const slice = await insertM2cSlice(order, seller.id, "THIRD_PARTY", 2, 10001);
    const [ledger] = await ledgerInsert({ sellerId: seller.id, type: "EARNING", amount: 8751, vendorOrderId: slice.id, dedupeKey: `earning:${slice.id}` });
    const staff = await staffId();
    const record = await insertReturnRecord(order, staff);
    const line = await insertReturnLine(record, order);
    const obligation = await insertObligation(await openCase(order), order, 4000);

    const targets = [
      { table: "vendor_ledger_entries", id: ledger!.id as string, column: "amount_rwf = 1" },
      { table: "return_records", id: record, column: "refund_rwf = 1" },
      { table: "return_lines", id: line, column: "net_rwf = 1" },
      { table: "refund_obligations", id: obligation, column: "amount_rwf = 1" },
    ];
    for (const { table, id, column } of targets) {
      // The owner is stopped by the trigger.
      await expect(ownerQuery(`UPDATE commerce.${table} SET ${column} WHERE id = $1`, [id])).rejects.toMatchObject(ownerError("23514"));
      await expect(ownerQuery(`DELETE FROM commerce.${table} WHERE id = $1`, [id])).rejects.toMatchObject(ownerError("23514"));
      // The runtime may lock a row (UPDATE (id)), but an actual update still meets the trigger.
      await expect(asRuntime(`SELECT id FROM commerce.${table} WHERE id = $1::uuid FOR UPDATE`, [id])).resolves.toHaveLength(1);
      await expect(asRuntime(`UPDATE commerce.${table} SET id = id WHERE id = $1::uuid`, [id])).rejects.toMatchObject(pgError("23514", "append-only"));
      await expect(asRuntime(`UPDATE commerce.${table} SET ${column} WHERE id = $1::uuid`, [id])).rejects.toMatchObject(pgError("42501", "permission denied"));
      await expect(asRuntime(`DELETE FROM commerce.${table} WHERE id = $1::uuid`, [id])).rejects.toMatchObject(pgError("42501", "permission denied"));
      await expect(asRuntime(`TRUNCATE commerce.${table}`)).rejects.toMatchObject(pgError("42501", "permission denied"));
    }
  });

  it("obligations, return records and return lines stay inside one order", async () => {
    const order = await paidOrder();
    const other = await paidOrderOnSameShop();
    const staff = await staffId();
    const caseId = await openCase(order);
    // An obligation on this order's case cannot point at the other order's receipt.
    await expect(ownerQuery(
      `INSERT INTO commerce.refund_obligations (case_id, order_id, receipt_id, source, amount_rwf, dedupe_key)
       VALUES ($1, $2, $3, 'GOODWILL', 100, 'test:cross')`,
      [caseId, order.order_id, other.receipt_id],
    )).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("same order") });
    // The obligation amount splits exactly: clawback + platform-funded never exceed it.
    await expect(ownerQuery(
      `INSERT INTO commerce.refund_obligations (case_id, order_id, receipt_id, source, amount_rwf, vendor_clawback_rwf, platform_funded_rwf, dedupe_key)
       VALUES ($1, $2, $3, 'RETURN', 100, 60, 41, 'test:split')`,
      [caseId, order.order_id, order.receipt_id],
    )).rejects.toMatchObject(ownerError("23514", "refund_obligations_split"));
    await expect(insertObligation(caseId, order, 0)).rejects.toMatchObject(ownerError("23514", "refund_obligations_amount_positive"));

    await expect(ownerQuery(
      `INSERT INTO commerce.return_records
         (order_id, receipt_id, reason, sealed_attested, disposition, collection_fee_rwf, refund_rwf, recorded_by_staff_id, idempotency_key)
       VALUES ($1, $2, 'FAULTY', false, 'RESTOCK', 0, 100, $3, 'test-cross')`,
      [order.order_id, other.receipt_id, staff],
    )).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("same order") });

    const record = await insertReturnRecord(order, staff);
    await expect(insertReturnLine(record, order, { orderLineId: other.order_line_id })).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("same order") });
    await expect(insertReturnLine(record, order, { vendorOrderId: other.vendor_order_id })).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("same order") });
    // Units are numbered within the line's quantity, and quantity matches the unit range.
    await expect(ownerQuery(
      `INSERT INTO commerce.return_lines (return_record_id, order_line_id, vendor_order_id, quantity, first_unit, last_unit, net_rwf, commission_rwf)
       VALUES ($1, $2, $3, 1, 2, 2, 100, 0)`,
      [record, order.order_line_id, order.vendor_order_id],
    )).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("line's quantity") });
    await expect(ownerQuery(
      `INSERT INTO commerce.return_lines (return_record_id, order_line_id, vendor_order_id, quantity, first_unit, last_unit, net_rwf, commission_rwf)
       VALUES ($1, $2, $3, 2, 1, 1, 100, 0)`,
      [record, order.order_line_id, order.vendor_order_id],
    )).rejects.toMatchObject(ownerError("23514", "return_lines_unit_range"));
    await expect(insertReturnLine(record, order)).resolves.toBeDefined();
    // No unit is returned twice, across returns.
    const again = await insertReturnRecord(order, staff);
    await expect(insertReturnLine(again, order)).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("already returned") });
  });
});

// ---------------------------------------------------------------- refund allocations

describe("refund_allocations", () => {
  it("settles once: verified amount and release time are each set once, verified never above intended", async () => {
    const order = await paidOrder();
    const caseId = await openCase(order);
    const obligation = await insertObligation(caseId, order, 5000);
    const first = await insertAllocation(await insertRefund(caseId, order, 4000), obligation, 4000);
    const second = await insertAllocation(await insertRefund(caseId, order, 1000), obligation, 1000);

    const settle = (id: string, set: string) => asRuntime(`UPDATE commerce.refund_allocations SET ${set} WHERE id = $1::uuid RETURNING verified_amount_rwf::text`, [id]);
    await expect(settle(first, "verified_amount_rwf = 4000")).resolves.toEqual([{ verified_amount_rwf: "4000" }]);
    await expect(settle(first, "verified_amount_rwf = 3000")).rejects.toMatchObject(pgError("23514", "set once"));
    await expect(settle(first, "verified_amount_rwf = NULL")).rejects.toMatchObject(pgError("23514", "set once"));
    await expect(settle(second, "verified_amount_rwf = 1001")).rejects.toMatchObject(pgError("23514", "set once"));
    await expect(settle(second, "verified_amount_rwf = -1")).rejects.toMatchObject(pgError("23514", "set once"));
    await expect(settle(second, "released_at = now()")).resolves.toHaveLength(1);
    await expect(settle(second, "released_at = now() + interval '1 second'")).rejects.toMatchObject(pgError("23514", "set once"));
    // DR-043: a provider success after a release still records its evidence.
    await expect(settle(second, "verified_amount_rwf = 1000")).resolves.toEqual([{ verified_amount_rwf: "1000" }]);

    await expect(settle(first, "intended_amount_rwf = 1")).rejects.toMatchObject(pgError("42501", "permission denied"));
    await expect(ownerQuery(`UPDATE commerce.refund_allocations SET intended_amount_rwf = 1 WHERE id = $1`, [first])).rejects.toMatchObject(ownerError("23514"));
    await expect(ownerQuery(`DELETE FROM commerce.refund_allocations WHERE id = $1`, [first])).rejects.toMatchObject(ownerError("23514"));
    await expect(asRuntime(`DELETE FROM commerce.refund_allocations WHERE id = $1::uuid`, [first])).rejects.toMatchObject(pgError("42501", "permission denied"));
  });

  it("one allocation per refund and obligation, on the same receipt, with a positive intended amount", async () => {
    const order = await paidOrder();
    const other = await paidOrderOnSameShop();
    const caseId = await openCase(order);
    const obligation = await insertObligation(caseId, order, 5000);
    const refund = await insertRefund(caseId, order, 1000);
    await expect(insertAllocation(refund, obligation, 0)).rejects.toMatchObject(ownerError("23514", "refund_allocations_intended_positive"));
    await insertAllocation(refund, obligation, 1000);
    await expect(insertAllocation(refund, obligation, 1000)).rejects.toMatchObject(ownerError("23505", "refund_allocations_refund_id_obligation_id_key"));
    const otherCase = await openCase(other);
    const otherRefund = await insertRefund(otherCase, other, 1000);
    await expect(insertAllocation(otherRefund, obligation, 1000)).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("same receipt") });
  });
});

// ---------------------------------------------------------------- payouts

describe("vendor_payouts", () => {
  it("at most one outstanding payout per seller", async () => {
    const seller = await thirdPartySeller(1250);
    const staff = await staffId();
    await insertPayout(seller.id, staff, "PROCESSING");
    await expect(insertPayout(seller.id, staff, "PROCESSING")).rejects.toMatchObject(ownerError("23505", "vendor_payouts_one_outstanding_per_seller"));
    await expect(insertPayout(seller.id, staff, "DRAFT")).rejects.toMatchObject(ownerError("23505", "vendor_payouts_one_outstanding_per_seller"));
    await expect(insertPayout(seller.id, staff, "PAID")).resolves.toBeDefined();
    await expect(insertPayout(seller.id, staff, "FAILED")).resolves.toBeDefined();
    const other = await thirdPartySeller(1250);
    await expect(insertPayout(other.id, staff, "DRAFT")).resolves.toBeDefined();
  });

  it("is for third-party sellers, keeps its amount and destination, and never leaves a final state", async () => {
    const order = await paidOrder();
    const staff = await staffId();
    await expect(insertPayout(order.seller_id, staff)).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("third-party sellers only") });
    await expect(insertPayout((await thirdPartySeller()).id, staff, "DRAFT", 0)).rejects.toMatchObject(ownerError("23514", "vendor_payouts_amount_positive"));

    const seller = await thirdPartySeller(1250);
    const payout = await insertPayout(seller.id, staff, "DRAFT");
    const update = (set: string) => asRuntime(`UPDATE commerce.vendor_payouts SET ${set} WHERE id = $1::uuid RETURNING state::text`, [payout]);
    await expect(update("amount_rwf = 1")).rejects.toMatchObject(pgError("23514", "immutable"));
    await expect(update("destination_snapshot_encrypted = 'enc:v1:other'")).rejects.toMatchObject(pgError("23514", "immutable"));
    await expect(update(`approved_by_staff_id = created_by_staff_id`)).rejects.toMatchObject(pgError("23514", "vendor_payouts_approver_differs"));
    await expect(update(`approved_by_staff_id = created_by_staff_id, solo_approval_note = 'Only admin on shift', state = 'PROCESSING', version = version + 1`))
      .resolves.toEqual([{ state: "PROCESSING" }]);
    await expect(update(`state = 'PAID', provider_reference = 'MANUAL-1', resolved_at = now()`)).resolves.toEqual([{ state: "PAID" }]);
    await expect(update(`state = 'FAILED'`)).rejects.toMatchObject(pgError("23514", "final state"));
    await expect(asRuntime(`DELETE FROM commerce.vendor_payouts WHERE id = $1::uuid`, [payout])).rejects.toMatchObject(pgError("42501", "permission denied"));
  });
});

// ---------------------------------------------------------------- refund cases

describe("refund_cases", () => {
  it("one open case per receipt", async () => {
    const order = await paidOrder();
    await openCase(order, "CLOSED");
    await openCase(order);
    await expect(openCase(order)).rejects.toMatchObject(ownerError("23505", "refund_cases_one_open_per_receipt"));
  });

  it("the migration stops before indexing if a receipt already has two open cases", async () => {
    const order = await paidOrder();
    const guard = migrationBlock("open-case guard");
    // Rebuild the pre-migration state inside one transaction that is never committed.
    await expect(ownerQuery(`BEGIN;
      DROP INDEX commerce.refund_cases_one_open_per_receipt;
      INSERT INTO commerce.refund_cases (order_id, receipt_id, source, reason) VALUES
        ('${order.order_id}', '${order.receipt_id}', 'STAFF_REQUEST', 'one'),
        ('${order.order_id}', '${order.receipt_id}', 'STAFF_REQUEST', 'two');
      ${guard}
      COMMIT;`)).rejects.toThrow(/more than one open refund case/);
    const { rows } = await ownerQuery(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'refund_cases_one_open_per_receipt'`);
    expect(rows[0].n).toBe(1);
  });
});

// ---------------------------------------------------------------- DR-043, enums, grants, indexes

describe("schema surface", () => {
  it("the refund budget trigger is unchanged (DR-043)", async () => {
    const { rows } = await ownerQuery(`SELECT pg_get_functiondef('commerce.enforce_refund_budget'::regproc) AS def`);
    const live = rows[0].def as string;
    const liveBody = live.match(/\$function\$([\s\S]*?)\$function\$/)![1]!;
    const source = readFileSync("prisma/sql/0001_invariants.sql", "utf8");
    const sourceBody = source.match(/FUNCTION "commerce"\.enforce_refund_budget\(\)[\s\S]*?AS \$\$([\s\S]*?)\$\$;/)![1]!;
    const normalise = (text: string) => text.replace(/\s+/g, " ").trim();
    expect(normalise(liveBody)).toBe(normalise(sourceBody));
    expect(live).toContain("SET search_path TO ''");
  });

  it("creates the enums with their exact values", async () => {
    const values = async (type: string) => (await ownerQuery(`SELECT unnest(enum_range(NULL::commerce."${type}"))::text AS v`)).rows.map((r) => r.v);
    expect(await values("RefundObligationSource")).toEqual(["PARTIAL_CANCEL", "FULL_CANCEL", "RETURN", "OVERPAYMENT", "MISMATCH", "GOODWILL", "SHORTFALL_PLATFORM"]);
    expect(await values("ReturnReason")).toEqual(["CHANGE_OF_MIND", "FAULTY", "DAMAGED", "WRONG_ITEM", "EXPIRED"]);
    expect(await values("ReturnDisposition")).toEqual(["RESTOCK", "RETURN_TO_SELLER", "WRITE_OFF"]);
    expect(await values("LedgerEntryType")).toEqual([
      "EARNING", "RETURN_CLAWBACK", "RETURN_COLLECTION_FEE", "RETURN_DELIVERY_REFUND", "PAYOUT_DEBIT", "PAYOUT_REVERSAL", "MANUAL_ADJUSTMENT",
    ]);
    expect(await values("PayoutState")).toEqual(["DRAFT", "PROCESSING", "PAID", "NEEDS_REVIEW", "FAILED", "CANCELLED"]);
    expect(await values("PayoutAdapter")).toEqual(["MANUAL_FINANCE", "PAWAPAY_PAYOUT"]);
    expect(await values("RefundCaseSource")).toEqual(expect.arrayContaining(["PARTIAL_CANCEL", "RETURN"]));
    expect(await values("JobType")).toEqual(expect.arrayContaining(["ORDER_CHOICE_DEADLINE", "VENDOR_PAYOUT_BATCH"]));
  });

  it("seller columns default safely", async () => {
    const seller = await thirdPartySeller();
    const { rows } = await ownerQuery(`SELECT fast_payout_enabled, negative_balance_since FROM commerce.sellers WHERE id = $1`, [seller.id]);
    expect(rows[0]).toEqual({ fast_payout_enabled: false, negative_balance_since: null });
  });

  it("runtime grants follow DR-009", async () => {
    const tables = ["refund_obligations", "refund_allocations", "return_records", "return_lines", "vendor_ledger_entries", "vendor_payouts"];
    for (const table of tables) {
      const { rows } = await ownerQuery(
        `SELECT has_table_privilege('beautybox_runtime', $1, 'SELECT') AS s, has_table_privilege('beautybox_runtime', $1, 'INSERT') AS i,
                has_table_privilege('beautybox_runtime', $1, 'UPDATE') AS u, has_table_privilege('beautybox_runtime', $1, 'DELETE') AS d,
                has_table_privilege('beautybox_runtime', $1, 'TRUNCATE') AS t, has_column_privilege('beautybox_runtime', $1, 'id', 'UPDATE') AS uid`,
        [`commerce.${table}`],
      );
      expect({ table, ...rows[0] }).toEqual({ table, s: true, i: true, u: table === "vendor_payouts", d: false, t: false, uid: true });
    }
    const column = (name: string) => ownerQuery(`SELECT has_column_privilege('beautybox_runtime', 'commerce.refund_allocations', $1, 'UPDATE') AS ok`, [name]).then((r) => r.rows[0].ok);
    expect(await column("verified_amount_rwf")).toBe(true);
    expect(await column("released_at")).toBe(true);
    expect(await column("intended_amount_rwf")).toBe(false);
  });

  it("creates the spec indexes 3 to 7", async () => {
    const { rows } = await ownerQuery(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'commerce'`);
    const byName = new Map(rows.map((r: { indexname: string; indexdef: string }) => [r.indexname, r.indexdef]));
    for (const [name, columns] of [
      ["vendor_ledger_entries_seller_id_available_at_id_idx", "(seller_id, available_at, id)"],
      ["vendor_ledger_entries_vendor_order_id_type_idx", "(vendor_order_id, type)"],
      ["vendor_payouts_state_created_at_id_idx", "(state, created_at, id)"],
      ["vendor_payouts_one_outstanding_per_seller", "(seller_id) WHERE (state = ANY (ARRAY['DRAFT'"],
      ["refund_allocations_refund_id_obligation_id_key", "(refund_id, obligation_id)"],
      ["refund_allocations_obligation_id_refund_id_idx", "(obligation_id, refund_id)"],
      ["refund_obligations_case_id_id_idx", "(case_id, id)"],
      ["refund_obligations_receipt_id_id_idx", "(receipt_id, id)"],
      ["return_lines_order_line_id_return_record_id_idx", "(order_line_id, return_record_id)"],
      ["refund_cases_one_open_per_receipt", "(receipt_id) WHERE (state = 'OPEN'"],
    ] as const) {
      expect(byName.get(name), name).toContain(columns);
    }
    expect(byName.get("vendor_payouts_one_outstanding_per_seller")).toMatch(/UNIQUE[\s\S]*'PROCESSING'[\s\S]*'NEEDS_REVIEW'/);
  });

  it("every new trigger function runs with an empty search_path", async () => {
    const { rows } = await ownerQuery(
      `SELECT p.proname, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'commerce' AND p.proname = ANY($1)`,
      [["vendor_orders_fill_commission", "orders_fill_effective_delivery", "vendor_ledger_tenant_guard", "refund_allocations_settle_once",
        "refund_allocations_tenant_guard", "refund_obligations_tenant_guard", "return_records_tenant_guard", "return_lines_tenant_guard", "vendor_payouts_guard"]],
    );
    expect(rows).toHaveLength(9);
    for (const row of rows) expect(row.proconfig, row.proname).toEqual(["search_path=\"\""]);
  });
});

describe("final fix wave: the obligation tenant guard (M3)", () => {
  it("refuses an obligation on a case that has no receipt", async () => {
    const order = await paidOrder();
    const { rows } = await ownerQuery(
      `INSERT INTO commerce.refund_cases (order_id, receipt_id, source, state, reason) VALUES ($1, NULL, 'STAFF_REQUEST', 'OPEN', 'No receipt') RETURNING id`,
      [order.order_id],
    );
    await expect(insertObligation(rows[0].id as string, order, 100)).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("same order") });
    // The same obligation on the order's receipt case is accepted.
    await expect(insertObligation(await openCase(order), order, 100)).resolves.toEqual(expect.any(String));
  });
});
