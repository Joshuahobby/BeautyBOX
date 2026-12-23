import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { acceptVendorOrder, ensureStopsForOrder, getDispatchBrief, splitOverrideFulfillment } from "@/modules/fulfillment/stops";
import { cancelVendorOrder } from "@/modules/orders/slice-commands";
import { getVendorOrder } from "@/modules/orders/vendor-views";
import { syncFirstPartySlices } from "@/modules/orders/vendor-orders";
import { now } from "@/modules/shared/clock";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import type { StaffIdentity } from "@/modules/staff/identity";
import { captureSql, explainPlan, planReadsIndex, seedThirdPartyOrder, staffIdentity, type CapturedQuery, type PlanSummary, type ThirdPartySellerSeed } from "./vendor-helpers";
import { key, ownerQuery, resetDatabase, seedShop } from "./harness";

// Phase 2 M3b-1, Task 9: EXPLAIN (ANALYZE, BUFFERS) at 10,000 orders for the indexes the marketplace
// engine reads: the acceptance SLA, the rider stops and the delivery quote legs. The rows are
// written by the owner in set-based statements with every trigger and constraint on. The queries
// are the application's own, captured from the real commands and explained with their own
// parameters. No planner setting is changed: enable_seqscan stays on.
//
// A read with no application caller, or one written out here instead of captured, says so.

const ORDERS = 10_000;
const SELLERS = 200;

const SHOP_A: ThirdPartySellerSeed = { subtotalRwf: 4_000n, lines: [{ quantity: 2, unitPriceRwf: 2_000n }], legDeliveryRwf: 1_500n };
const SHOP_B: ThirdPartySellerSeed = { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }], legDeliveryRwf: 2_000n };
const OWN: ThirdPartySellerSeed = { subtotalRwf: 3_000n, lines: [{ quantity: 3, unitPriceRwf: 1_000n }], legDeliveryRwf: 1_500n, firstParty: true };

type Bag = { orderId: string; a: string; b: string };
let ops: StaffIdentity;
/** Real two-shop orders, one per command under test: each command changes its own. */
let bags: Record<"accept" | "split" | "cancel" | "plan" | "brief" | "sync" | "later", Bag>;

/** Runs several statements in one owner session, so temporary tables last between them. */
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

/** ensureStopsForOrder, called the way the order commands call it. */
async function planStops(orderId: string) {
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await lockOrderAggregate(tx, orderId);
    const fulfillment = await ensurePrimaryFulfillment(tx, orderId);
    await ensureStopsForOrder(tx, orderId, fulfillment.id);
  });
}

const versionOf = async (orderId: string) => (await db().order.findUniqueOrThrow({ where: { id: orderId } })).version;

beforeAll(async () => {
  await resetDatabase();
  await seedShop();
  ops = await staffIdentity("OPERATIONS");
  const bag = async (planned = true, sellers = [SHOP_A, SHOP_B]): Promise<Bag> => {
    const seeded = await seedThirdPartyOrder({ sellers, allocations: "COMMITTED" });
    if (planned) await planStops(seeded.orderId);
    return { orderId: seeded.orderId, a: seeded.vendorOrderIds[0]!, b: seeded.vendorOrderIds[1]! };
  };
  // The bulk orders copy this one's contact, route and location.
  const { orderId: base } = await bag();
  const started = Date.now();
  await ownerScript([
    // 200 more third-party shops, each with its own pickup location.
    [`INSERT INTO commerce.sellers (type, status, is_active, name, slug)
      SELECT 'THIRD_PARTY', 'APPROVED', true, 'Index shop ' || g, 'index-shop-' || g FROM generate_series(1, ${SELLERS}) g`],
    [`INSERT INTO commerce.dispatch_locations (seller_id, label, address_text, lat, lng, parcel_rules, is_active, approval_state, data_origin)
      SELECT s.id, 'Index pickup', 'Kigali', -1.95, 30.09, '{}'::jsonb, true, 'APPROVED', 'SYNTHETIC_DEMO' FROM commerce.sellers s WHERE s.slug LIKE 'index-shop-%'`],
    [`CREATE TEMP TABLE seed_shops AS
      SELECT s.id AS seller_id, l.id AS location_id, (row_number() OVER (ORDER BY s.id) - 1)::int AS n
        FROM commerce.sellers s JOIN commerce.dispatch_locations l ON l.seller_id = s.id WHERE s.slug LIKE 'index-shop-%'`],
    // One row per order to come: its ids, its age (one order every 13 minutes, about 90 days) and how
    // it ended. As in a shop that has been open for a while, nearly all of them are finished: 88%
    // delivered, 6% cancelled, 3% with a rider, 2% accepted. The newest 1% wait for their shops:
    // they were paid in the last 66 minutes, so a few are just past the 60-minute deadline.
    [`CREATE TEMP TABLE seed_orders AS
      SELECT g AS n, gen_random_uuid() AS order_id, gen_random_uuid() AS checkout_id, gen_random_uuid() AS quote_id, gen_random_uuid() AS trip_id,
             now() - CASE WHEN g < ${ORDERS / 100} THEN g * interval '40 seconds' ELSE g * interval '13 minutes' END AS at,
             CASE WHEN g < ${ORDERS / 100} THEN 'WAITING' WHEN g < ${(ORDERS * 3) / 100} THEN 'ACCEPTED' WHEN g < ${(ORDERS * 6) / 100} THEN 'OUT'
                  WHEN g % 47 < 3 THEN 'CANCELLED' ELSE 'DELIVERED' END AS ended,
             (SELECT string_agg(substr('23456789ABCDEFGHJKMNPQRSTVWXYZ', (g / (30 ^ p)::int) % 30 + 1, 1), '') FROM generate_series(0, 3) p) AS code
        FROM generate_series(0, ${ORDERS - 1}) g`],
    [`INSERT INTO commerce.checkouts (id, cart_id, guest_session_id, state, expires_at, created_at)
      SELECT s.checkout_id, c.cart_id, c.guest_session_id, 'CONVERTED', s.at + interval '1 day', s.at
        FROM seed_orders s, commerce.orders o JOIN commerce.checkouts c ON c.id = o.checkout_id WHERE o.id = $1::uuid`, [base]],
    // Two quotes per checkout: the one that was paid and an earlier one the shopper replaced.
    [`INSERT INTO commerce.delivery_quotes (id, checkout_id, checkout_revision, basket_fingerprint, origin_location_id, origin_version, origin_lat, origin_lng,
             destination_lat, destination_lng, distance_metres, amount_rwf, tariff_id, tariff_version, route_provider, state, valid_until, used_at, created_at)
      SELECT CASE WHEN k = 0 THEN s.quote_id ELSE gen_random_uuid() END, s.checkout_id, 2 - k, 'index-seed', q.origin_location_id, q.origin_version, q.origin_lat, q.origin_lng,
             q.destination_lat, q.destination_lng, q.distance_metres, q.amount_rwf, q.tariff_id, q.tariff_version, 'SYNTHETIC',
             (CASE WHEN k = 0 THEN 'USED' ELSE 'SUPERSEDED' END)::commerce."QuoteState", s.at + interval '30 minutes', CASE WHEN k = 0 THEN s.at END, s.at
        FROM seed_orders s CROSS JOIN generate_series(0, 1) k, commerce.orders o JOIN commerce.delivery_quotes q ON q.id = o.delivery_quote_id WHERE o.id = $1::uuid`, [base]],
    // Two pickup legs per quote, from two different shops.
    [`INSERT INTO commerce.delivery_quote_legs (quote_id, seller_id, origin_location_id, origin_version, origin_lat, origin_lng, distance_metres, leg_band_fee_rwf, created_at)
      SELECT q.id, p.seller_id, p.location_id, 1, -1.95, 30.09, 3000 + s.n % 5000, 1500 + 500 * k, s.at
        FROM seed_orders s JOIN commerce.delivery_quotes q ON q.checkout_id = s.checkout_id CROSS JOIN generate_series(0, 1) k
        JOIN seed_shops p ON p.n = (s.n + k * 97) % ${SELLERS}`],
    [`INSERT INTO commerce.orders (id, reference, seller_id, checkout_id, guest_session_id, state, payment_state, snapshot_revision, recipient_name, recipient_phone,
             destination_lat, destination_lng, origin_location_id, origin_version, origin_label, origin_lat, origin_lng, delivery_quote_id, tariff_version,
             products_rwf, delivery_rwf, total_rwf, data_origin, paid_at, cancelled_at, created_at, updated_at)
      SELECT s.order_id, 'BB-2222-' || s.code, o.seller_id, s.checkout_id, o.guest_session_id,
             (CASE s.ended WHEN 'WAITING' THEN 'PAID' WHEN 'ACCEPTED' THEN 'PREPARING' WHEN 'OUT' THEN 'DISPATCHED' ELSE s.ended END)::commerce."OrderState", 'PAID', 1,
             o.recipient_name, o.recipient_phone, o.destination_lat, o.destination_lng, o.origin_location_id, o.origin_version, o.origin_label, o.origin_lat, o.origin_lng,
             s.quote_id, o.tariff_version, 10000, 3000, 13000, 'SYNTHETIC_DEMO', s.at, CASE WHEN s.ended = 'CANCELLED' THEN s.at + interval '1 hour' END, s.at, s.at
        FROM seed_orders s, commerce.orders o WHERE o.id = $1::uuid`, [base]],
    // Two shop slices per order. Accepting a slice clears its deadline, so only the waiting ones (and
    // the cancelled ones, which keep theirs) have one.
    [`INSERT INTO commerce.vendor_orders (order_id, snapshot_revision, seller_id, seller_type, slice_index, reference, state, subtotal_rwf, line_count,
             sla_deadline_at, accepted_at, cancelled_at, delivered_confirmed_at, leg_delivery_rwf, created_at, updated_at)
      SELECT s.order_id, 1, p.seller_id, 'THIRD_PARTY', k + 1, 'BB-2222-' || s.code || '-R1-' || (k + 1),
             (CASE s.ended WHEN 'WAITING' THEN 'PAID_PENDING_ACCEPT' WHEN 'OUT' THEN 'IN_TRANSIT' WHEN 'CANCELLED' THEN 'CANCELLED_BEFORE_PICKUP' ELSE s.ended END)::commerce."VendorOrderState",
             CASE k WHEN 0 THEN 4000 ELSE 6000 END, 1,
             CASE WHEN s.ended IN ('WAITING', 'CANCELLED') THEN s.at + interval '60 minutes' END,
             CASE WHEN s.ended IN ('ACCEPTED', 'OUT', 'DELIVERED') THEN s.at + interval '10 minutes' END,
             CASE WHEN s.ended = 'CANCELLED' THEN s.at + interval '1 hour' END,
             CASE WHEN s.ended = 'DELIVERED' THEN s.at + interval '5 hours' END,
             1500 + 500 * k, s.at, s.at
        FROM seed_orders s CROSS JOIN generate_series(0, 1) k JOIN seed_shops p ON p.n = (s.n + k * 97) % ${SELLERS}`],
    // One trip per order.
    [`INSERT INTO commerce.fulfillments (id, order_id, sequence, state, rider_reference, collected_at, delivered_at, created_at, updated_at)
      SELECT s.trip_id, s.order_id, 1,
             (CASE s.ended WHEN 'OUT' THEN 'COLLECTED' WHEN 'DELIVERED' THEN 'DELIVERED' ELSE 'UNASSIGNED' END)::commerce."DeliveryState",
             CASE WHEN s.ended IN ('OUT', 'DELIVERED') THEN 'RIDER-' || s.n % 20 END,
             CASE WHEN s.ended IN ('OUT', 'DELIVERED') THEN s.at + interval '3 hours' END,
             CASE WHEN s.ended = 'DELIVERED' THEN s.at + interval '5 hours' END, s.at, s.at
        FROM seed_orders s`],
    // One stop per slice, in slice order on the trip.
    [`INSERT INTO commerce.fulfillment_stops (order_id, fulfillment_id, vendor_order_id, sequence, state, collected_at, created_at, updated_at)
      SELECT v.order_id, s.trip_id, v.id, v.slice_index,
             (CASE s.ended WHEN 'CANCELLED' THEN 'CANCELLED' WHEN 'OUT' THEN 'COLLECTED' WHEN 'DELIVERED' THEN 'COLLECTED' ELSE 'PENDING_PACK' END)::commerce."FulfillmentStopState",
             CASE WHEN s.ended IN ('OUT', 'DELIVERED') THEN s.at + interval '3 hours' END, s.at, s.at
        FROM seed_orders s JOIN commerce.vendor_orders v ON v.order_id = s.order_id`],
  ]);
  // The orders under test come last, as the orders being worked on are the newest rows of a real table.
  bags = { accept: await bag(), split: await bag(), cancel: await bag(), plan: await bag(false), brief: await bag(), sync: await bag(true, [OWN, SHOP_A]), later: await bag() };
  await ownerScript([
    [`ANALYZE commerce.orders, commerce.checkouts, commerce.delivery_quotes, commerce.delivery_quote_legs, commerce.vendor_orders, commerce.fulfillments, commerce.fulfillment_stops`],
  ]);
  console.info(`[indexes] seeded ${ORDERS} orders in ${Date.now() - started} ms`);
}, 600_000);

afterAll(async () => {
  await resetDatabase();
});

/** The statements `fn` sends. It must succeed: a refused command would hide the later reads. */
async function capture(fn: () => Promise<unknown>): Promise<CapturedQuery[]> {
  const { queries, error } = await captureSql(fn);
  expect(error).toBeUndefined();
  return queries;
}

/** The one captured statement matching `match`. */
function only(captured: CapturedQuery[], match: RegExp): CapturedQuery {
  const found = captured.filter((c) => match.test(c.query));
  expect(found, `one captured query matching ${match}:\n${captured.map((c) => c.query).join("\n")}`).toHaveLength(1);
  return found[0]!;
}

/** Explains the query and prints the plan summary for the report. */
async function planOf(label: string, captured: CapturedQuery): Promise<PlanSummary> {
  const plan = await explainPlan(captured);
  console.info(`[indexes] ${label}: ${plan.text}; ${plan.executionMs.toFixed(3)} ms; buffers hit ${plan.sharedHit}, read ${plan.sharedRead}`);
  return plan;
}

const seqScans = (plan: PlanSummary) => plan.nodes.filter((n) => n.type === "Seq Scan").map((n) => n.relation);

/** The plan reads `indexName` and scans no table sequentially. */
async function expectIndex(label: string, captured: CapturedQuery, indexName: string) {
  const plan = await planOf(label, captured);
  expect(seqScans(plan)).toEqual([]);
  expect(planReadsIndex(plan, indexName), `${label} reads ${indexName}: ${plan.text}`).toBe(true);
}

const accept = async ({ orderId, a }: Bag) =>
  acceptVendorOrder(ops, { orderId, vendorOrderId: a, expectedOrderVersion: await versionOf(orderId) }, key(), null);
const split = async ({ orderId, b }: Bag) =>
  splitOverrideFulfillment(ops, { orderId, expectedOrderVersion: await versionOf(orderId), vendorOrderIds: [b], reason: "Index plan check" }, key(), null);
const cancel = async ({ orderId, a }: Bag) =>
  cancelVendorOrder({ type: "STAFF", id: ops.staffId }, { orderId, vendorOrderId: a, expectedVersion: await versionOf(orderId), reason: "Index plan check" }, key(), null);

describe("the data set", () => {
  it("has at least 10,000 rows per table, few of them open, and the planner's default settings", async () => {
    const { rows: [counts] } = await ownerQuery(`
      SELECT (SELECT count(*)::int FROM commerce.orders) AS orders,
             (SELECT count(*)::int FROM commerce.fulfillments) AS fulfillments,
             (SELECT count(*)::int FROM commerce.fulfillment_stops) AS stops,
             (SELECT count(*)::int FROM commerce.delivery_quotes) AS quotes,
             (SELECT count(*)::int FROM commerce.delivery_quote_legs) AS legs,
             (SELECT count(*)::int FROM commerce.vendor_orders) AS slices,
             (SELECT count(*)::int FROM commerce.vendor_orders WHERE state IN ('PAID_PENDING_ACCEPT', 'ACCEPTED')) AS open_slices,
             (SELECT count(*)::int FROM commerce.vendor_orders WHERE state IN ('PAID_PENDING_ACCEPT', 'ACCEPTED') AND sla_deadline_at <= now()) AS overdue`);
    console.info(`[indexes] rows: ${JSON.stringify(counts)}`);
    for (const table of ["orders", "fulfillments", "stops", "quotes", "legs", "slices"]) expect(counts[table], table).toBeGreaterThanOrEqual(ORDERS);
    expect(counts.open_slices).toBeLessThan(counts.slices * 0.05);
    expect(counts.overdue).toBeGreaterThan(0);

    const { rows: changed } = await ownerQuery(`SELECT name FROM pg_settings WHERE name LIKE 'enable\\_%' AND setting <> boot_val`);
    expect(changed).toEqual([]);
  });
});

describe("vendor_orders_sla_open_idx", () => {
  it("is the only SLA index: M3b-1 reuses the M2a index and adds no duplicate", async () => {
    const { rows } = await ownerQuery(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'commerce' AND tablename = 'vendor_orders' AND indexdef LIKE '%sla_deadline_at%'`,
    );
    expect(rows.map((r: { indexname: string }) => r.indexname)).toEqual(["vendor_orders_sla_open_idx"]);
    expect(rows[0].indexdef).toContain("(sla_deadline_at, id) WHERE (state = ANY");
  });

  it("serves the open slices past their deadline, oldest first", async () => {
    // No application query reads this index yet: each slice has its own VENDOR_ORDER_SLA_CHECK job,
    // which reads the slice by id. This is the overdue list the index was made for.
    const captured = await capture(() => db().$queryRaw`
      SELECT id, order_id, sla_deadline_at FROM commerce.vendor_orders
       WHERE state IN ('PAID_PENDING_ACCEPT', 'ACCEPTED') AND sla_deadline_at <= ${now()}
       ORDER BY sla_deadline_at, id LIMIT 50`);
    await expectIndex("open slices past the SLA deadline (no application caller)", only(captured, /sla_deadline_at <=/), "vendor_orders_sla_open_idx");
  });
});

describe("fulfillment_stops", () => {
  it("(fulfillment_id, sequence) serves the stops of a trip: brief, last stop number and split result", async () => {
    const index = "fulfillment_stops_fulfillment_id_sequence_key";
    const brief = await capture(() => getDispatchBrief(ops, bags.brief.orderId));
    await expectIndex("getDispatchBrief stops in order", only(brief, /FROM "commerce"\."fulfillment_stops" LEFT JOIN/), index);
    const planned = await capture(() => planStops(bags.plan.orderId));
    await expectIndex("ensureStopsForOrder last sequence", only(planned, /MAX\("sequence"\)/), index);
    const moved = await capture(() => split(bags.split));
    await expectIndex("splitOverrideFulfillment stops of the new trip", only(moved, /"fulfillment_stops" WHERE "commerce"\."fulfillment_stops"\."fulfillment_id" = \$1 ORDER BY/), index);
  });

  it("(order_id, id) serves lockFulfillmentsAndStops", async () => {
    const captured = await capture(() => accept(bags.accept).then(() => split(bags.accept)));
    await expectIndex("lockFulfillmentsAndStops", only(captured, /fulfillment_stops WHERE order_id = \$1::uuid ORDER BY id FOR UPDATE/), "fulfillment_stops_order_id_id_idx");
  });

  it("the one-active-stop index serves a slice's active stop when the state is a literal", async () => {
    // Written out here: Prisma parameterizes state filters, so the application's active-stop reads below hit fulfillment_stops_order_id_id_idx instead.
    const captured = await capture(() => db().$queryRaw`
      SELECT id FROM commerce.fulfillment_stops WHERE vendor_order_id = ${bags.brief.a}::uuid AND state <> 'CANCELLED'`);
    await expectIndex("active stop of a slice, literal state (not the application's query)", only(captured, /state <> 'CANCELLED'/), "fulfillment_stops_one_active_per_vendor_order");
  });

  it("(order_id, id) serves vendor-views.ts stopOf (getVendorOrder)", async () => {
    const slice = await db().vendorOrder.findUniqueOrThrow({ where: { id: bags.brief.a }, select: { sellerId: true } });
    const captured = await capture(() => getVendorOrder({ sellerId: slice.sellerId }, bags.brief.a));
    await expectIndex("vendor-views.ts stopOf", only(captured, /^SELECT .*FROM "commerce"\."fulfillment_stops"/), "fulfillment_stops_order_id_id_idx");
  });
});

describe("active-stop reads use fulfillment_stops_order_id_id_idx (no sequential scans)", () => {
  // Prisma sends `state: { not: "CANCELLED" }` as `state <> CAST($n::text AS "FulfillmentStopState")`,
  // which cannot match the partial index `WHERE state <> 'CANCELLED'`. Every active-stop query now
  // includes `orderId`, so PostgreSQL reads the order's stops through `fulfillment_stops_order_id_id_idx`.
  const cases = {
    "stops.ts activeStop (accept, ready, pickup code, override)": () =>
      capture(() => accept(bags.brief)).then((c) => only(c, /^SELECT .*FROM "commerce"\."fulfillment_stops" WHERE \(.*"vendor_order_id" = /)),
    "stops.ts ensureStopsForOrder slices without a stop": () => capture(() => planStops(bags.plan.orderId)).then((c) => only(c, /NOT EXISTS/)),
    "slice-commands.ts cancelled slice closes its stop": () => capture(() => cancel(bags.cancel)).then((c) => only(c, /^UPDATE "commerce"\."fulfillment_stops"/)),
    "vendor-orders.ts syncFirstPartySlices on a dispatched order": async () => {
      await db().order.update({ where: { id: bags.sync.orderId }, data: { state: "DISPATCHED" } });
      const captured = await capture(() => transaction((tx) => syncFirstPartySlices(tx, bags.sync.orderId)));
      return only(captured, /FROM "commerce"\."fulfillment_stops"/);
    },
    // Final fix wave: a slice of a dispatched order is cancellable only while its own stop still waits.
    "slice-commands.ts awaitsLaterTrip on a dispatched order": async () => {
      await db().order.update({ where: { id: bags.later.orderId }, data: { state: "DISPATCHED" } });
      const captured = await capture(() => cancel(bags.later));
      return only(captured, /^SELECT .*FROM "commerce"\."fulfillment_stops" WHERE \(.*"vendor_order_id" = /);
    },
  };
  const plans = new Map<string, PlanSummary>();

  it("captures and explains the five queries", async () => {
    for (const [label, query] of Object.entries(cases)) {
      const captured = await query();
      expect(captured.query).toMatch(/"state" <> CAST\(\$\d+::text AS "commerce"\."FulfillmentStopState"\)/);
      console.info(`[indexes] ${label} SQL: ${captured.query}`);
      plans.set(label, await planOf(label, captured));
    }
    expect(plans.size).toBe(5);
  }, 120_000);

  it.each(Object.keys(cases))("%s uses fulfillment_stops_order_id_id_idx with no sequential scan", (label) => {
    const plan = plans.get(label)!;
    expect(seqScans(plan)).toEqual([]);
    expect(planReadsIndex(plan, "fulfillment_stops_order_id_id_idx")).toBe(true);
  });
});

describe("delivery_quote_legs_quote_id_seller_id_key", () => {
  it("serves the legs of a quote: the dispatch brief, the payment check and the re-quote", async () => {
    const index = "delivery_quote_legs_quote_id_seller_id_key";
    const brief = await capture(() => getDispatchBrief(ops, bags.brief.orderId));
    await expectIndex("getDispatchBrief legs of its shops", only(brief, /FROM "commerce"\."delivery_quote_legs"/), index);
    // The same Prisma queries as start-payment.ts and commands.ts (re-quote), without their checkout set-up.
    const { deliveryQuoteId: quoteId } = await db().order.findUniqueOrThrow({ where: { id: bags.brief.orderId } });
    const paid = await capture(() => db().deliveryQuoteLeg.findMany({ where: { quoteId } }));
    await expectIndex("start-payment legs of the quote (same query)", only(paid, /delivery_quote_legs/), index);
    const requoted = await capture(() => db().deliveryQuoteLeg.findMany({ where: { quoteId }, orderBy: { sellerId: "asc" } }));
    await expectIndex("re-quote legs in seller order (same query)", only(requoted, /delivery_quote_legs/), index);
  });
});
