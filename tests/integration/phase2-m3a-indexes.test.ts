import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { sellerBalances } from "@/modules/ledger/ledger";
import { PayoutRefusal, reservePayout } from "@/modules/payouts/payouts";
import { owedUnallocatedRwf } from "@/modules/refunds/obligations";
import type { StaffIdentity } from "@/modules/staff/identity";
import { captureSql, explainPlan, planReadsIndex, seedThirdPartyOrder, staffIdentity, type CapturedQuery } from "./vendor-helpers";
import { key, resetDatabase, seedShop } from "./harness";

// Phase 2 M3a Task 11: the M3a read paths use the indexes the migration made for them (spec
// §4.3.F, indexes 3-7). Each of the six new tables holds at least 10,000 rows, written set-based
// as the owner with every trigger on, so the rows obey the same tenant, overlap and budget rules
// the application's rows obey. After ANALYZE, the queries the modules really send (captured from
// Prisma's query log; sellerBalances is raw SQL) are run under EXPLAIN (ANALYZE, BUFFERS, FORMAT
// JSON), and the plan must read the named index.

const ROWS = 10_000;
const SELLERS = 200;
const RECEIPTS = 1_000;
const CASES = 2_500;
const ORDER_LINES = 2_000;

type Seeded = { orderId: string; sellerId: string; outstandingSellerId: string; receiptId: string; caseId: string; orderLineIds: string[]; finance: StaffIdentity };
let seeded: Seeded;

/** Runs statements in one owner session, in order. */
async function ownerScript(statements: [string, unknown[]?][]) {
  const client = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    const results = [];
    for (const [sql, params] of statements) results.push(await client.query(sql, params ?? []));
    return results;
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  await resetDatabase();
  await seedShop();
  const staff = await staffIdentity("FINANCE");
  // A real delivered third-party order: its order, slice, lines and APPLIED receipt are the parents
  // of the seeded rows, so every foreign key and tenant guard holds.
  const base = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 10_000n, lines: [{ quantity: 5, unitPriceRwf: 2_000n }] }], state: "DELIVERED" });
  const [orderId, sliceId, receiptId] = [base.orderId, base.vendorOrderIds[0]!, base.receiptId!];
  const started = Date.now();
  await ownerScript([
    // 200 more third-party shops: the ledger and payouts are spread over them.
    [`INSERT INTO commerce.sellers (type, status, is_active, name, slug)
      SELECT 'THIRD_PARTY', 'APPROVED', true, 'Index shop ' || g, 'index-shop-' || g FROM generate_series(1, ${SELLERS}) g`],
    // 1,000 more receipts on the order (overpayments: only one receipt per order is APPLIED).
    [`INSERT INTO commerce.payment_attempts (order_id, provider, provider_deposit_id, order_snapshot_revision, amount_rwf, method, payer_phone_encrypted, payer_phone_masked, state)
      SELECT $1::uuid, 'FAKE', gen_random_uuid(), 1, 1000000, 'MTN_MOMO_RWA', 'index-seed', '+250 *** *** 000', 'SUCCEEDED' FROM generate_series(1, ${RECEIPTS})`, [orderId]],
    [`INSERT INTO commerce.payment_receipts (attempt_id, order_id, verified_amount_rwf, currency, disposition, evidence_ref, verified_at)
      SELECT a.id, a.order_id, 1000000, 'RWF', 'OVERPAYMENT', 'index-seed', now()
        FROM commerce.payment_attempts a WHERE a.payer_phone_encrypted = 'index-seed'`],
    [`CREATE TEMP TABLE seed_receipts AS
      SELECT id, (row_number() OVER (ORDER BY id) - 1)::int AS n FROM commerce.payment_receipts WHERE evidence_ref = 'index-seed'`],
    // 2,500 closed cases, 2 or 3 per receipt.
    [`INSERT INTO commerce.refund_cases (order_id, receipt_id, source, reason, state, closed_at)
      SELECT $1::uuid, r.id, 'STAFF_REQUEST', 'index seed ' || g, 'CLOSED', now()
        FROM generate_series(0, ${CASES - 1}) g JOIN seed_receipts r ON r.n = g % ${RECEIPTS}`, [orderId]],
    [`CREATE TEMP TABLE seed_cases AS
      SELECT id, receipt_id, (row_number() OVER (ORDER BY id) - 1)::int AS n FROM commerce.refund_cases WHERE reason LIKE 'index seed %'`],
    // 10,000 obligations: 4 per case, 10 per receipt.
    [`INSERT INTO commerce.refund_obligations (case_id, order_id, receipt_id, source, amount_rwf, dedupe_key)
      SELECT c.id, $1::uuid, c.receipt_id, 'GOODWILL', 100 + g % 50, 'index-seed:' || g
        FROM generate_series(0, ${ROWS - 1}) g JOIN seed_cases c ON c.n = g % ${CASES}`, [orderId]],
    // One rejected refund per obligation (outside the budget), and the allocation between them.
    [`INSERT INTO commerce.refunds (case_id, receipt_id, amount_rwf, reason, state)
      SELECT o.case_id, o.receipt_id, o.amount_rwf, o.dedupe_key, 'REJECTED' FROM commerce.refund_obligations o WHERE o.dedupe_key LIKE 'index-seed:%'`],
    [`INSERT INTO commerce.refund_allocations (refund_id, obligation_id, intended_amount_rwf, released_at)
      SELECT r.id, o.id, o.amount_rwf, now()
        FROM commerce.refund_obligations o JOIN commerce.refunds r ON r.reason = o.dedupe_key WHERE o.dedupe_key LIKE 'index-seed:%'`],
    // 2,000 more lines of the slice's product (one new variant each, 5 units), then 10,000 returns of one unit each.
    [`INSERT INTO commerce.variants (product_id, sku, attributes, price_rwf)
      SELECT v.product_id, 'INDEX-SEED-' || g, '{}'::jsonb, 2000
        FROM (SELECT v.product_id FROM commerce.order_lines l JOIN commerce.variants v ON v.id = l.variant_id WHERE l.order_id = $1::uuid LIMIT 1) v,
             generate_series(1, ${ORDER_LINES}) g`, [orderId]],
    [`INSERT INTO commerce.order_lines (order_id, snapshot_revision, variant_id, sku, title, attributes, unit_price_rwf, quantity, line_total_rwf)
      SELECT $1::uuid, 1, v.id, v.sku, 'Index seed line', '{}'::jsonb, 2000, 5, 10000 FROM commerce.variants v WHERE v.sku LIKE 'INDEX-SEED-%'`, [orderId]],
    [`CREATE TEMP TABLE seed_lines AS
      SELECT id, (row_number() OVER (ORDER BY id) - 1)::int AS n FROM commerce.order_lines WHERE order_id = $1::uuid`, [orderId]],
    [`INSERT INTO commerce.return_records (order_id, receipt_id, reason, sealed_attested, disposition, collection_fee_rwf, refund_rwf, recorded_by_staff_id, idempotency_key)
      SELECT $1::uuid, $2::uuid, 'FAULTY', false, 'RETURN_TO_SELLER', 0, 0, $3::uuid, 'index-seed:' || g FROM generate_series(0, ${ROWS - 1}) g`,
      [orderId, receiptId, staff.staffId]],
    [`INSERT INTO commerce.return_lines (return_record_id, order_line_id, vendor_order_id, quantity, first_unit, last_unit, net_rwf, commission_rwf)
      SELECT r.id, l.id, $1::uuid, 1, k.n / ${ORDER_LINES} + 1, k.n / ${ORDER_LINES} + 1, 1800, 200
        FROM (SELECT id, (row_number() OVER (ORDER BY id) - 1)::int AS n FROM commerce.return_records WHERE idempotency_key LIKE 'index-seed:%') k
        JOIN commerce.return_records r ON r.id = k.id
        JOIN seed_lines l ON l.n = k.n % (SELECT count(*) FROM seed_lines)
       WHERE k.n < ${ROWS}`, [sliceId]],
    [`CREATE TEMP TABLE seed_sellers AS
      SELECT id, (row_number() OVER (ORDER BY id) - 1)::int AS n FROM commerce.sellers WHERE slug LIKE 'index-shop-%'`],
    // 10,000 ledger entries, 50 per shop, spread over the last 400 hours.
    [`INSERT INTO commerce.vendor_ledger_entries (seller_id, type, amount_rwf, available_at, dedupe_key, note)
      SELECT s.id, 'MANUAL_ADJUSTMENT', CASE WHEN g % 3 = 0 THEN -(g % 997 + 1) ELSE g % 997 + 1 END,
             now() - (g % 400) * interval '1 hour', 'adjustment:index-seed-' || g, 'index seed'
        FROM generate_series(0, ${ROWS - 1}) g JOIN seed_sellers s ON s.n = g % ${SELLERS}`],
    // 10,000 payouts, 50 per shop: the first 100 shops have one outstanding (DRAFT, PROCESSING or
    // NEEDS_REVIEW); the rest are final.
    [`INSERT INTO commerce.vendor_payouts (seller_id, state, amount_rwf, destination_version, destination_masked, destination_snapshot_encrypted, created_by_staff_id, created_at, updated_at)
      SELECT s.id,
             (CASE WHEN g < 100 THEN (ARRAY['DRAFT', 'PROCESSING', 'NEEDS_REVIEW'])[g % 3 + 1]
                   ELSE (ARRAY['PAID', 'PAID', 'PAID', 'PAID', 'PAID', 'PAID', 'PAID', 'FAILED', 'CANCELLED', 'PAID'])[g % 10 + 1] END)::commerce."PayoutState",
             1000 + g, 1, '0788 ••• 457', 'index-seed', $1::uuid, now() - g * interval '1 minute', now()
        FROM generate_series(0, ${ROWS - 1}) g JOIN seed_sellers s ON s.n = g % ${SELLERS}`, [staff.staffId]],
    [`ANALYZE commerce.vendor_ledger_entries, commerce.vendor_payouts, commerce.refund_obligations, commerce.refund_allocations, commerce.return_records, commerce.return_lines`],
  ]);
  const seedMs = Date.now() - started;

  const [ledgerSeller] = (await ownerScript([[`SELECT seller_id FROM commerce.vendor_ledger_entries WHERE note = 'index seed' ORDER BY seller_id LIMIT 1`]]))[0]!.rows;
  const [outstanding] = (await ownerScript([[`SELECT seller_id FROM commerce.vendor_payouts WHERE state = 'PROCESSING' ORDER BY seller_id LIMIT 1`]]))[0]!.rows;
  const [someCase] = (await ownerScript([[`SELECT id, receipt_id FROM commerce.refund_cases WHERE reason LIKE 'index seed %' ORDER BY id LIMIT 1`]]))[0]!.rows;
  const lines = (await ownerScript([[`SELECT l.id FROM commerce.order_lines l WHERE l.order_id = $1::uuid ORDER BY l.id LIMIT 3`, [orderId]]]))[0]!.rows;
  seeded = { orderId, sellerId: ledgerSeller.seller_id, outstandingSellerId: outstanding.seller_id, finance: staff, receiptId: someCase.receipt_id, caseId: someCase.id, orderLineIds: lines.map((l: { id: string }) => l.id) };
  console.info(`[indexes] seeded ${ROWS} rows per new table in ${seedMs} ms`);
}, 600_000);

afterAll(async () => {
  await resetDatabase();
});

/** The one captured statement matching `match`. */
function only(captured: CapturedQuery[], match: RegExp): CapturedQuery {
  const found = captured.filter((c) => match.test(c.query));
  expect(found, `one captured query matching ${match}:\n${captured.map((c) => c.query).join("\n")}`).toHaveLength(1);
  return found[0]!;
}

/** The plan reads `indexName` and scans no table sequentially. Prints the plan summary for the report. */
async function expectIndex(label: string, captured: CapturedQuery, indexName: string) {
  const plan = await explainPlan(captured);
  console.info(`[indexes] ${label}: ${plan.text}; ${plan.executionMs.toFixed(3)} ms; buffers hit ${plan.sharedHit}, read ${plan.sharedRead}`);
  expect(plan.nodes.filter((n) => n.type === "Seq Scan").map((n) => n.relation)).toEqual([]);
  expect(planReadsIndex(plan, indexName), `${label} reads ${indexName}: ${plan.text}`).toBe(true);
  return plan;
}

describe("M3a index plans over 10,000 rows per table", () => {
  it("every new table holds at least 10,000 rows", async () => {
    const [counts] = await ownerScript([[`SELECT
        (SELECT count(*) FROM commerce.vendor_ledger_entries)::int AS ledger,
        (SELECT count(*) FROM commerce.vendor_payouts)::int AS payouts,
        (SELECT count(*) FROM commerce.refund_obligations)::int AS obligations,
        (SELECT count(*) FROM commerce.refund_allocations)::int AS allocations,
        (SELECT count(*) FROM commerce.return_records)::int AS records,
        (SELECT count(*) FROM commerce.return_lines)::int AS lines`]]);
    for (const value of Object.values(counts!.rows[0] as Record<string, number>)) expect(value).toBeGreaterThanOrEqual(ROWS);
  });

  it("sellerBalances reads the seller's entries through (seller_id, available_at, id)", async () => {
    const { queries, error } = await captureSql(() => transaction((tx) => sellerBalances(tx, seeded.sellerId)));
    expect(error).toBeUndefined();
    await expectIndex("sellerBalances", only(queries, /vendor_ledger_entries/), "vendor_ledger_entries_seller_id_available_at_id_idx");
  });

  it("the outstanding-payout lookup reads the one-outstanding-per-seller index", async () => {
    // reservePayout itself: the shop has a PROCESSING payout, so it is refused (PAYOUT_OUTSTANDING)
    // right after the lookup and writes nothing.
    const { queries, error } = await captureSql(() => reservePayout(seeded.finance, { sellerId: seeded.outstandingSellerId }, key(), null));
    expect(error).toBeInstanceOf(PayoutRefusal);
    expect((error as PayoutRefusal).payoutCode).toBe("PAYOUT_OUTSTANDING");
    await expectIndex("outstanding payout", only(queries, /FROM commerce\.vendor_payouts WHERE seller_id/), "vendor_payouts_one_outstanding_per_seller");
  });

  it("the payout queue lists one state oldest first through (state, created_at, id)", async () => {
    // No listing ships in M3a (Staff -> Finance is M3b); this is the keyset page the index exists for.
    // PAID is the well-populated state, so LIMIT 50 stops an ordered scan of the index early.
    const [paid] = (await ownerScript([[`SELECT count(*)::int AS n FROM commerce.vendor_payouts WHERE state = 'PAID'`]]))[0]!.rows;
    console.info(`[indexes] payout listing: ${paid.n} PAID payouts in the table`);
    expect(paid.n).toBeGreaterThan(5_000);
    const { queries, error } = await captureSql(() =>
      db().vendorPayout.findMany({ where: { state: "PAID" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 50, select: { id: true, sellerId: true, amountRwf: true, createdAt: true } }),
    );
    expect(error).toBeUndefined();
    const plan = await expectIndex("payout listing", only(queries, /vendor_payouts/), "vendor_payouts_state_created_at_id_idx");
    // The ordered scan itself: a LIMIT straight over the index, no sort and no bitmap of every match.
    expect(plan.nodes.map((n) => n.type)).toEqual(["Limit", "Index Scan"]);
  });

  it("owedUnallocatedRwf reads obligations by receipt and allocations by obligation", async () => {
    const { queries, error } = await captureSql(() => transaction((tx) => owedUnallocatedRwf(tx, seeded.receiptId)));
    expect(error).toBeUndefined();
    await expectIndex("obligations by receipt", only(queries, /FROM "commerce"\."refund_obligations"/), "refund_obligations_receipt_id_id_idx");
    await expectIndex("allocations by obligation", only(queries, /FROM "commerce"\."refund_allocations" WHERE .*"obligation_id" IN/), "refund_allocations_obligation_id_refund_id_idx");
  });

  it("closeCaseIfDone reads a case's obligations through (case_id, id)", async () => {
    // The obligation read of closeCaseIfDone (src/modules/refunds/cases.ts); the seeded cases are
    // closed, so the call itself returns before it.
    const { queries, error } = await captureSql(() => db().refundObligation.findMany({ where: { caseId: seeded.caseId } }));
    expect(error).toBeUndefined();
    await expectIndex("obligations by case", only(queries, /refund_obligations/), "refund_obligations_case_id_id_idx");
  });

  it("acceptReturn reads earlier returns of its lines through (order_line_id, return_record_id)", async () => {
    // The earlier-returns read of acceptReturn (src/modules/returns/returns.ts), for a 3-line return.
    const { queries, error } = await captureSql(() =>
      db().returnLine.findMany({
        where: { orderLineId: { in: seeded.orderLineIds } },
        select: { orderLineId: true, quantity: true, returnRecord: { select: { disposition: true } } },
      }),
    );
    expect(error).toBeUndefined();
    await expectIndex("return lines by order line", only(queries, /FROM "commerce"\."return_lines"/), "return_lines_order_line_id_return_record_id_idx");
  });
});
