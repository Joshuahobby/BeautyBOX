import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { hasNonTransactionalSql } from "../../scripts/lib/ops-target";
import { ownerQuery, resetDatabase, seedShop } from "./harness";
import { seedThirdPartyOrder, staffIdentity } from "./vendor-helpers";

// Phase 2 M4b: the schema of return requests (Task 6, DR-203) and verified reviews (Task 7, DR-204), migration
// 20261228000000_phase2_m4b_returns_reviews. Everything runs against the real test database. Each test states
// the rule it pins.

const MIGRATION = "prisma/migrations/20261228000000_phase2_m4b_returns_reviews/migration.sql";
const TABLES = ["product_reviews", "return_request_lines", "return_requests", "review_reports", "vendor_shop_reviews"];

const refusedBy = (constraint: string, code = "23514") => ({ code, constraint });
const uniqueOn = (constraint: string) => refusedBy(constraint, "23505");
/** A trigger's refusal names no constraint, so its message is checked. */
const guardedBy = (message: RegExp) => ({ code: "23514", message: expect.stringMatching(message) });

type Order = Awaited<ReturnType<typeof seedThirdPartyOrder>> & { lines: { id: string; productId: string }[] };

async function insert(table: string, row: Record<string, unknown>): Promise<string> {
  const columns = Object.keys(row);
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.${table} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
    columns.map((column) => row[column]),
  );
  return rows[0].id as string;
}
const set = (table: string, id: string, assignments: string) => ownerQuery(`UPDATE commerce.${table} SET ${assignments} WHERE id = $1`, [id]);

/** A delivered order of one shop: one line of three units and one of a single unit. */
async function deliveredOrder(): Promise<Order> {
  const order = await seedThirdPartyOrder({
    sellers: [{ subtotalRwf: 11_000n, lines: [{ quantity: 3, unitPriceRwf: 2_000n }, { quantity: 1, unitPriceRwf: 5_000n }] }], state: "DELIVERED",
  });
  const lines = await db().orderLine.findMany({
    where: { orderId: order.orderId }, orderBy: { quantity: "desc" }, select: { id: true, variant: { select: { productId: true } } },
  });
  return { ...order, lines: lines.map((line) => ({ id: line.id, productId: line.variant.productId })) };
}
const profile = () => insert("customer_profiles", { email: `shopper-${randomUUID().slice(0, 8)}@example.test` });
const requestRow = (orderId: string, over: Record<string, unknown> = {}) => ({ order_id: orderId, reason: "FAULTY", sealed: false, details: "", ...over });

let order: Order;
beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  order = await deliveredOrder();
});

describe("migration 20261228000000_phase2_m4b_returns_reviews", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("runs in one transaction, takes its locks up front with NOWAIT and only adds", () => {
    expect(hasNonTransactionalSql(sql)).toBe(false);
    expect(sql).not.toMatch(/CONCURRENTLY|VACUUM|\bCOMMIT\b|\bBEGIN;/i);
    const locks = [...sql.matchAll(/^LOCK TABLE ([^;]+);/gm)];
    expect(locks).toHaveLength(2);
    for (const [, lock] of locks) expect(lock).toMatch(/ MODE NOWAIT$/);
    expect(sql.search(/^\s*(?:ALTER|CREATE|DROP|GRANT|DO)\b/m)).toBeGreaterThan(locks[1]!.index);
    // Every live table that is altered or gets a foreign key is locked first.
    const locked = new Set(locks.flatMap(([, lock]) => [...lock!.matchAll(/commerce\.(\w+)/g)].map((match) => match[1])));
    const touched = [...sql.matchAll(/(?:ALTER TABLE|REFERENCES) commerce\.(\w+)/g)].map((match) => match[1]!);
    expect(touched.filter((table) => !TABLES.includes(table) && !locked.has(table))).toEqual([]);
    expect(sql).not.toMatch(/^\s*DROP\b|DROP (?:TABLE|COLUMN|TYPE|INDEX|CONSTRAINT)|RENAME|ALTER COLUMN|SET NOT NULL|ADD VALUE/im);
  });

  it("gives the runtime role SELECT, INSERT and UPDATE on every new table, and DELETE only on reports, which go after 90 days (DR-009, DR-206)", async () => {
    const { rows } = await ownerQuery(
      `SELECT t AS name, p AS privilege, has_table_privilege('beautybox_runtime', 'commerce.' || t, p) AS granted
         FROM unnest($1::text[]) AS t CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p`,
      [TABLES],
    );
    for (const table of TABLES) {
      const granted = Object.fromEntries(rows.filter((r) => r.name === table).map((r) => [r.privilege, r.granted]));
      expect(granted, table).toEqual({ SELECT: true, INSERT: true, UPDATE: true, DELETE: table === "review_reports", TRUNCATE: false });
    }
  });

  it("adds both switches as false on existing rows, and lets the live M4a build keep writing settings (DR-037)", async () => {
    const { rows } = await ownerQuery(
      `SELECT column_name, udt_name, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'commerce' AND table_name = 'settings_versions' AND column_name IN ('return_requests_enabled', 'reviews_enabled') ORDER BY 1`,
    );
    const column = { udt_name: "bool", is_nullable: "NO", column_default: "false" };
    expect(rows).toEqual([{ column_name: "return_requests_enabled", ...column }, { column_name: "reviews_enabled", ...column }]);
    await ownerQuery(`INSERT INTO commerce.settings_versions
      (version, checkout_enabled, live_payments_enabled, notifications_enabled, quote_ttl_seconds, reservation_ttl_seconds,
       payment_method_allowlist, active_tariff_id, active_location_id, policies_approved, shopper_accounts_enabled, data_origin, reason)
      SELECT version + 1, checkout_enabled, live_payments_enabled, notifications_enabled, quote_ttl_seconds, reservation_ttl_seconds,
       payment_method_allowlist, active_tariff_id, active_location_id, policies_approved, true, data_origin, 'M4a build'
      FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`);
    const all = await db().settingsVersion.findMany({ orderBy: { version: "asc" } });
    expect(all.at(-1)).toMatchObject({ reason: "M4a build", shopperAccountsEnabled: true });
    expect(all.every((row) => !row.returnRequestsEnabled && !row.reviewsEnabled)).toBe(true);
  });

  it("lets the live M4a build keep recording returns and payouts, which leave the new columns out", async () => {
    const staff = await staffIdentity("ADMIN");
    const record = await insert("return_records", {
      order_id: order.orderId, receipt_id: order.receiptId, reason: "FAULTY", sealed_attested: false, disposition: "WRITE_OFF",
      collection_fee_rwf: 0, refund_rwf: 0, recorded_by_staff_id: staff.staffId, idempotency_key: "m4a-return",
    });
    expect(await db().returnRecord.findUniqueOrThrow({ where: { id: record } })).toMatchObject({ returnRequestId: null });
    const payout = await insert("vendor_payouts", {
      seller_id: order.sellerIds[0], amount_rwf: 5_000, destination_version: 1, destination_masked: "masked", destination_snapshot_encrypted: "x", created_by_staff_id: staff.staffId,
    });
    expect(await db().vendorPayout.findUniqueOrThrow({ where: { id: payout } })).toMatchObject({ payoutNumber: null, balanceLeftRwf: null, earningsCounted: null });
  });

  it("keeps what a payout left behind whole: a number of its own, a balance of 0 or more and the earnings, or none of them", async () => {
    const staff = await staffIdentity("ADMIN");
    const reserve = (state: string, over: Record<string, unknown>) => insert("vendor_payouts", {
      seller_id: order.sellerIds[0], state, amount_rwf: 5_000, destination_version: 1, destination_masked: "masked", destination_snapshot_encrypted: "x", created_by_staff_id: staff.staffId, ...over,
    });
    const first = await reserve("FAILED", { payout_number: 1, balance_left_rwf: 0, earnings_counted: "{}" });
    for (const part of ["payout_number = NULL", "balance_left_rwf = NULL", "earnings_counted = NULL", "balance_left_rwf = -1", "earnings_counted = '[]'", "payout_number = 0"]) {
      await expect(set("vendor_payouts", first, part), part).rejects.toMatchObject(refusedBy("vendor_payouts_left_behind_check"));
    }
    await expect(reserve("PAID", { payout_number: 1, balance_left_rwf: 0, earnings_counted: "{}" })).rejects.toMatchObject(uniqueOn("vendor_payouts_seller_id_payout_number_key"));
    await reserve("PAID", { payout_number: 2, balance_left_rwf: 0, earnings_counted: "{}" });
  });
});

describe("return_requests", () => {
  it("accepts only known states, short texts, and an approval or refusal that names who decided", async () => {
    const id = await insert("return_requests", requestRow(order.orderId, { details: "d".repeat(500) }));
    await expect(insert("return_requests", requestRow(order.orderId, { details: "d".repeat(501) }))).rejects.toMatchObject(refusedBy("return_requests_details_check"));
    await expect(set("return_requests", id, "state = 'OPEN'")).rejects.toMatchObject(refusedBy("return_requests_state_check"));
    for (const state of ["APPROVED", "DECLINED"]) {
      await expect(set("return_requests", id, `state = '${state}'`)).rejects.toMatchObject(refusedBy("return_requests_decided_check"));
    }
    for (const message of ["''", "repeat('m', 301)"]) {
      await expect(set("return_requests", id, `staff_message = ${message}`)).rejects.toMatchObject(refusedBy("return_requests_staff_message_check"));
    }
    await set("return_requests", id, "state = 'APPROVED', decided_by_staff_id = gen_random_uuid(), staff_message = repeat('m', 300)");
    for (const state of ["COMPLETED", "CANCELLED"]) await set("return_requests", id, `state = '${state}', decided_by_staff_id = NULL`);
  });

  it("asks for each order line once, for one unit or more, never more than the line has or a line of another order", async () => {
    const id = await insert("return_requests", requestRow(order.orderId));
    const line = { request_id: id, order_line_id: order.lines[0]!.id, quantity: 3 };
    await expect(insert("return_request_lines", { ...line, quantity: 0 })).rejects.toMatchObject(refusedBy("return_request_lines_quantity_positive"));
    await expect(insert("return_request_lines", { ...line, quantity: 4 })).rejects.toMatchObject(guardedBy(/more units than the order line has/));
    await insert("return_request_lines", line);
    await expect(insert("return_request_lines", { ...line, quantity: 1 })).rejects.toMatchObject(uniqueOn("return_request_lines_request_id_order_line_id_key"));
    const other = await deliveredOrder();
    await expect(insert("return_request_lines", { ...line, order_line_id: other.lines[0]!.id })).rejects.toMatchObject(guardedBy(/must belong to the order/));
  });

  it("links a recorded return only to a request of the same order", async () => {
    const [id, other] = [await insert("return_requests", requestRow(order.orderId)), await deliveredOrder()];
    const record = (from: Order, idempotencyKey: string) => insert("return_records", {
      order_id: from.orderId, receipt_id: from.receiptId, reason: "FAULTY", sealed_attested: false, disposition: "WRITE_OFF",
      collection_fee_rwf: 0, refund_rwf: 0, recorded_by_staff_id: randomUUID(), idempotency_key: idempotencyKey, return_request_id: id,
    });
    await record(order, "same-order");
    await expect(record(other, "other-order")).rejects.toMatchObject(refusedBy("return_records_return_request_fkey", "23503"));
  });
});

// The two review tables follow the same rules, so each rule is checked on both.
describe.each([
  { table: "product_reviews", about: () => ({ order_line_id: order.lines[0]!.id, product_id: order.lines[0]!.productId }), once: "product_reviews_order_line_id_key" },
  { table: "vendor_shop_reviews", about: () => ({ vendor_order_id: order.vendorOrderIds[0], seller_id: order.sellerIds[0] }), once: "vendor_shop_reviews_vendor_order_id_key" },
])("$table", ({ table, about, once }) => {
  const review = async (over: Record<string, unknown> = {}) => insert(table, { ...about(), customer_id: await profile(), stars: 5, ...over });

  it("holds one review per purchase, with 1 to 5 stars and short texts", async () => {
    for (const stars of [0, 6]) await expect(review({ stars })).rejects.toMatchObject(refusedBy(`${table}_stars_check`));
    await expect(review({ display_name: "n".repeat(41) })).rejects.toMatchObject(refusedBy(`${table}_display_name_check`));
    await expect(review({ display_name: "" })).rejects.toMatchObject(refusedBy(`${table}_display_name_check`));
    await expect(review({ body: "b".repeat(1001), text_state: "PENDING" })).rejects.toMatchObject(refusedBy(`${table}_body_check`));
    await expect(review({ rating_state: "OTHER" })).rejects.toMatchObject(refusedBy(`${table}_rating_state_check`));
    await expect(review({ flag: "Some words" })).rejects.toMatchObject(refusedBy(`${table}_flag_check`));
    await review({ stars: 1, display_name: "n".repeat(40), body: "b".repeat(1000), text_state: "PENDING", rating_state: "HELD", flag: "SELLER" });
    await expect(review()).rejects.toMatchObject(uniqueOn(once));
  });

  it("has a text state exactly when it has words", async () => {
    await expect(review({ text_state: "PENDING" })).rejects.toMatchObject(refusedBy(`${table}_text_check`));
    await expect(review({ body: "Nice" })).rejects.toMatchObject(refusedBy(`${table}_text_check`));
    await expect(review({ body: "Nice", text_state: "SHOWN" })).rejects.toMatchObject(refusedBy(`${table}_text_state_check`));
    const id = await review({ body: "Nice", text_state: "PENDING" });
    for (const state of ["PUBLISHED", "HIDDEN"]) await set(table, id, `text_state = '${state}'`);
  });

  it("keeps no words and no name once the shopper removed it", async () => {
    const id = await review({ body: "Nice", text_state: "PUBLISHED", display_name: "Amina" });
    await expect(set(table, id, "removed_at = now()")).rejects.toMatchObject(refusedBy(`${table}_removed_check`));
    await expect(set(table, id, "removed_at = now(), body = NULL, text_state = 'NONE'")).rejects.toMatchObject(refusedBy(`${table}_removed_check`));
    await set(table, id, "removed_at = now(), body = NULL, text_state = 'NONE', display_name = NULL");
  });

  it("is about what that purchase really was", async () => {
    const other = await deliveredOrder();
    const wrong = table === "product_reviews" ? { product_id: other.lines[0]!.productId } : { seller_id: other.sellerIds[0] };
    await expect(review(wrong)).rejects.toMatchObject(guardedBy(/must be about the (?:product|shop)/));
    const id = await review();
    const [column, value] = Object.entries(wrong)[0]!;
    await expect(set(table, id, `${column} = '${value}'`)).rejects.toMatchObject(guardedBy(/must be about the (?:product|shop)/));
  });
});

describe("review_reports", () => {
  it("is about exactly one review, and takes one report per visitor and review", async () => {
    const customer = await profile();
    const product = await insert("product_reviews", { order_line_id: order.lines[0]!.id, product_id: order.lines[0]!.productId, customer_id: customer, stars: 4 });
    const shop = await insert("vendor_shop_reviews", { vendor_order_id: order.vendorOrderIds[0], seller_id: order.sellerIds[0], customer_id: customer, stars: 2 });
    const report = (over: Record<string, unknown>) => insert("review_reports", { reason: "LOOKS_FAKE", reporter_hash: "r".repeat(43), ...over });
    await expect(report({})).rejects.toMatchObject(refusedBy("review_reports_one_review_check"));
    await expect(report({ product_review_id: product, shop_review_id: shop })).rejects.toMatchObject(refusedBy("review_reports_one_review_check"));
    await expect(report({ product_review_id: product, reason: "BORING" })).rejects.toMatchObject(refusedBy("review_reports_reason_check"));
    await report({ product_review_id: product });
    await report({ shop_review_id: shop });
    await expect(report({ product_review_id: product, reason: "OTHER" })).rejects.toMatchObject(uniqueOn("review_reports_product_review_id_reporter_hash_key"));
    await expect(report({ shop_review_id: shop, reason: "OTHER" })).rejects.toMatchObject(uniqueOn("review_reports_shop_review_id_reporter_hash_key"));
    for (const reason of ["NOT_ABOUT_PRODUCT", "OFFENSIVE", "PRIVATE_INFORMATION", "OTHER"]) await report({ shop_review_id: shop, reason, reporter_hash: reason });
  });
});

describe("indexes", () => {
  it("serve the staff queues, the payout hold, the public lists and the recompute", async () => {
    const { rows } = await ownerQuery(`SELECT indexname AS name, substring(indexdef FROM 'USING btree (.*)') AS keys FROM pg_indexes
      WHERE schemaname = 'commerce' AND tablename = ANY($1::text[])`, [[...TABLES, "return_records"]]);
    const keys = Object.fromEntries(rows.map((row) => [row.name, row.keys]));
    expect(keys).toMatchObject({
      return_requests_state_created_at_id_idx: "(state, created_at, id)",
      return_requests_order_id_idx: "(order_id)",
      return_request_lines_order_line_id_idx: "(order_line_id)",
      return_records_return_request_id_idx: "(return_request_id) WHERE (return_request_id IS NOT NULL)",
      product_reviews_product_customer_idx: "(product_id, customer_id, created_at DESC, id DESC)",
      vendor_shop_reviews_seller_customer_idx: "(seller_id, customer_id, created_at DESC, id DESC)",
      review_reports_open_idx: "(created_at, id) WHERE (resolved_at IS NULL)",
      review_reports_resolved_idx: "(resolved_at) WHERE (resolved_at IS NOT NULL)",
    });
    for (const [table, subject] of [["product_reviews", "product_id"], ["vendor_shop_reviews", "seller_id"]]) {
      expect(keys[`${table}_public_idx`]).toBe(`(${subject}, created_at DESC, id DESC) WHERE ((rating_state = 'COUNTED'::text) AND (removed_at IS NULL))`);
      expect(keys[`${table}_waiting_idx`]).toBe(
        "(created_at, id) WHERE (((text_state = 'PENDING'::text) OR (rating_state = 'HELD'::text)) AND (removed_at IS NULL))",
      );
      expect(keys[`${table}_customer_id_idx`]).toBe("(customer_id)");
      expect(keys[`${table}_created_at_id_idx`]).toBe("(created_at DESC, id DESC)");
    }
  });
});
