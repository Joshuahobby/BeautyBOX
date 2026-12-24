import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { getCustomerOrderView } from "@/modules/orders/customer-views";
import { getStaffOrder, staffOrderQueue } from "@/modules/orders/staff-views";
import { lockFulfillmentsAndStops } from "@/modules/shared/locks";
import { counterLanes } from "@/modules/staff/overview";
import { hasNonTransactionalSql } from "../../scripts/lib/ops-target";
import { ownerQuery, resetDatabase, seedShop } from "./harness";
import { captureSql, seedThirdPartyOrder, staffIdentity } from "./vendor-helpers";

// Phase 2 M3b-1 Task 1: the marketplace engine schema, CONTRACT #2 (fulfillments_order_id_key is
// gone), the fulfillment-list readers and the stop locks. Each test states the rule it pins.

const MIGRATION = "prisma/migrations/20261222000000_phase2_m3b1_marketplace_engine/migration.sql";

type Row = Record<string, unknown>;
type SeededOrder = Awaited<ReturnType<typeof seedThirdPartyOrder>>;

let shop: Awaited<ReturnType<typeof seedShop>>;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
});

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
const checkError = (constraint: string) => ({ code: "23514", constraint });
const uniqueError = (constraint: string) => ({ code: "23505", constraint });

/** An order with one slice per third-party shop. */
const seedOrder = (shops = 1, state: "PAID" | "DELIVERED" = "PAID") =>
  seedThirdPartyOrder({ state, sellers: Array.from({ length: shops }, () => ({ subtotalRwf: 10_000n, lines: [{ quantity: 1, unitPriceRwf: 10_000n }] })) });

async function addFulfillment(orderId: string, sequence: number, over: { state?: string; rider?: string; deliveredAt?: string } = {}) {
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.fulfillments (order_id, sequence, state, rider_reference, delivered_at)
     VALUES ($1, $2, $3::commerce."DeliveryState", $4, $5::timestamptz) RETURNING id`,
    [orderId, sequence, over.state ?? "UNASSIGNED", over.rider ?? null, over.deliveredAt ?? null],
  );
  return rows[0].id as string;
}

async function addStop(ids: { orderId: string; fulfillmentId: string; vendorOrderId: string }, sequence = 1) {
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.fulfillment_stops (order_id, fulfillment_id, vendor_order_id, sequence) VALUES ($1, $2, $3, $4) RETURNING *`,
    [ids.orderId, ids.fulfillmentId, ids.vendorOrderId, sequence],
  );
  return rows[0] as Row & { id: string };
}

async function columns(table: string) {
  const { rows } = await ownerQuery(
    `SELECT column_name, udt_name, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'commerce' AND table_name = $1`,
    [table],
  );
  return new Map(rows.map((r) => [r.column_name as string, r as { udt_name: string; is_nullable: "YES" | "NO"; column_default: string | null }]));
}

async function indexes(table: string) {
  const { rows } = await ownerQuery(`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'commerce' AND tablename = $1`, [table]);
  return new Map(rows.map((r) => [r.indexname as string, r.indexdef as string]));
}

// ---------------------------------------------------------------- CONTRACT #2

describe("CONTRACT #2: one order, many fulfillments", () => {
  it("drops fulfillments_order_id_key and keeps one row per (order, sequence)", async () => {
    const names = await indexes("fulfillments");
    expect(names.has("fulfillments_order_id_key")).toBe(false);
    expect(names.get("fulfillments_order_id_sequence_key")).toMatch(/UNIQUE.*\(order_id, sequence\)/);

    const { orderId } = await seedOrder();
    const first = await addFulfillment(orderId, 1);
    await addFulfillment(orderId, 2);
    await expect(addFulfillment(orderId, 2)).rejects.toMatchObject(uniqueError("fulfillments_order_id_sequence_key"));

    const order = await db().order.findUniqueOrThrow({ where: { id: orderId }, include: { fulfillments: { orderBy: { sequence: "asc" } } } });
    expect(order.fulfillments.map((f) => f.sequence)).toEqual([1, 2]);
    expect(order.fulfillments[0]).toMatchObject({ id: first, heldAtHub: false, splitReason: null });
  });

  it("keeps the original single-column bundle item keys (M2c)", async () => {
    const { rows } = await ownerQuery(
      `SELECT conname FROM pg_constraint WHERE conrelid = 'commerce.bundle_items'::regclass AND conname = ANY($1) ORDER BY conname`,
      [["bundle_items_bundle_id_fkey", "bundle_items_product_id_fkey"]],
    );
    expect(rows.map((r) => r.conname)).toEqual(["bundle_items_bundle_id_fkey", "bundle_items_product_id_fkey"]);
  });

  it("the migration runs in one transaction and locks existing tables with NOWAIT", () => {
    const sql = readFileSync(MIGRATION, "utf8");
    expect(sql).not.toMatch(/CONCURRENTLY|VACUUM|\bCOMMIT\b/i);
    expect(hasNonTransactionalSql(sql)).toBe(false);
    expect(sql).toContain("IN ACCESS EXCLUSIVE MODE NOWAIT");
    expect(sql).toContain("IN SHARE ROW EXCLUSIVE MODE NOWAIT");
  });
});

// ---------------------------------------------------------------- new columns

describe("columns on existing tables", () => {
  it("every new column is nullable or has a constant default (DR-037)", async () => {
    const nullable: Record<string, string[]> = {
      delivery_quotes: ["primary_band_fee_rwf", "extra_stop_fee_rwf", "extra_stop_rate_rwf"],
      orders: [
        "primary_delivery_rwf", "extra_stop_delivery_rwf", "extra_stop_rate_rwf_snapshot", "estimated_delivery_window",
        "shopper_choice_state", "shopper_choice_deadline_at", "shopper_choice_responded_at",
      ],
      vendor_orders: ["sla_nudge_sent_at", "sla_alert_sent_at", "ready_for_pickup_at", "picked_up_at", "earnings_skipped_at"],
      fulfillments: ["split_reason"],
    };
    for (const [table, names] of Object.entries(nullable)) {
      const live = await columns(table);
      for (const name of names) {
        const column = live.get(name);
        expect(column, `${table}.${name}`).toBeDefined();
        expect(column!.is_nullable, `${table}.${name}`).toBe("YES");
      }
    }
    const defaulted: Record<string, Record<string, string>> = {
      sellers: { visible_to_shoppers: "false" },
      settings_versions: { max_inter_vendor_spread_km: "12", max_bag_total_units: "20", max_bag_bulky_items: "2" },
      orders: { is_delivery_overridden: "false", complaint_payout_hold_active: "false" },
      fulfillments: { held_at_hub: "false" },
    };
    for (const [table, expected] of Object.entries(defaulted)) {
      const live = await columns(table);
      for (const [name, constant] of Object.entries(expected)) {
        const column = live.get(name);
        expect(column, `${table}.${name}`).toBeDefined();
        expect(column!.column_default, `${table}.${name}`).toBe(constant);
      }
    }
  });

  it("checks nullable delivery fee parts under SQL three-valued logic", async () => {
    const { orderId } = await seedOrder();
    const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    const quoteId = order.deliveryQuoteId;
    const orderCols = ["primary_delivery_rwf", "extra_stop_delivery_rwf", "extra_stop_rate_rwf_snapshot"] as const;
    const quoteCols = ["primary_band_fee_rwf", "extra_stop_fee_rwf", "extra_stop_rate_rwf"] as const;

    for (const [table, id, cols, constraint] of [
      ["orders", orderId, orderCols, "orders_delivery_parts_nonnegative"],
      ["delivery_quotes", quoteId, quoteCols, "delivery_quotes_parts_nonnegative"],
    ] as const) {
      const set = (values: (number | null)[]) =>
        ownerQuery(
          `UPDATE commerce.${table} SET ${cols.map((c, i) => `${c} = $${i + 2}::bigint`).join(", ")} WHERE id = $1::uuid`,
          [id, ...values],
        );
      await set([null, null, null]);
      await set([0, 0, 0]);
      await set([1500, 1000, 1000]);
      for (let i = 0; i < cols.length; i++) {
        const values: (number | null)[] = [null, null, null];
        values[i] = -1;
        await expect(set(values)).rejects.toMatchObject(checkError(constraint));
      }
    }
  });

  it("a shop is hidden from shoppers until it is made visible", async () => {
    const seller = await db().seller.create({ data: { name: "Amina Beauty", type: "THIRD_PARTY", isActive: true } });
    expect(seller.visibleToShoppers).toBe(false);
    expect((await db().seller.findUniqueOrThrow({ where: { id: shop.seller.id } })).visibleToShoppers).toBe(false);
  });

  it("settings carry the spread and bag caps within their limits", async () => {
    expect(shop.settings).toMatchObject({ maxInterVendorSpreadKm: 12, maxBagTotalUnits: 20, maxBagBulkyItems: 2 });
    let version = shop.settings.version;
    const insert = (over: Partial<Record<"maxInterVendorSpreadKm" | "maxBagTotalUnits" | "maxBagBulkyItems", number>>) =>
      db().settingsVersion.create({
        data: { ...shop.settings, id: randomUUID(), version: ++version, supportContact: shop.settings.supportContact ?? undefined, ...over },
      });
    for (const [field, constraint, low, high] of [
      ["maxInterVendorSpreadKm", "settings_max_inter_vendor_spread_km_range", 1, 50],
      ["maxBagTotalUnits", "settings_max_bag_total_units_range", 1, 200],
      ["maxBagBulkyItems", "settings_max_bag_bulky_items_range", 0, 20],
    ] as const) {
      await insert({ [field]: low });
      await insert({ [field]: high });
      await expect(insert({ [field]: low - 1 })).rejects.toMatchObject(pgError("23514", constraint));
      await expect(insert({ [field]: high + 1 })).rejects.toMatchObject(pgError("23514", constraint));
    }
  });

  it("an order starts without an override, complaint hold or shopper choice", async () => {
    const { orderId } = await seedOrder();
    expect(await db().order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({
      primaryDeliveryRwf: null, extraStopDeliveryRwf: null, extraStopRateRwfSnapshot: null, isDeliveryOverridden: false, estimatedDeliveryWindow: null,
      complaintPayoutHoldActive: false, shopperChoiceState: null, shopperChoiceDeadlineAt: null, shopperChoiceRespondedAt: null,
    });
    const choices = await ownerQuery(`SELECT unnest(enum_range(NULL::commerce."ShopperChoiceState"))::text AS v`);
    expect(choices.rows.map((r) => r.v)).toEqual(["PENDING", "DELIVER_REMAINING", "CANCEL_REST", "AUTO_CANCELLED"]);
  });

  it("reuses M2a vendor_orders_sla_open_idx without creating a duplicate", async () => {
    const byName = await indexes("vendor_orders");
    const sla = byName.get("vendor_orders_sla_open_idx") ?? "";
    expect(sla).toContain("(sla_deadline_at, id) WHERE (state = ANY (ARRAY['PAID_PENDING_ACCEPT'");
    expect(sla).toContain("'ACCEPTED'");
    expect(byName.has("vendor_orders_sla_deadline_active_idx")).toBe(false);
  });
});

// ---------------------------------------------------------------- delivery_quote_legs

describe("delivery_quote_legs", () => {
  async function quoteAndSeller() {
    const { orderId, sellerIds } = await seedOrder();
    const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    const sellerId = sellerIds[0]!;
    const sellerLocation = await db().dispatchLocation.findFirstOrThrow({ where: { sellerId } });
    return { quoteId: order.deliveryQuoteId, sellerId, sellerLocationId: sellerLocation.id };
  }
  const INSERT = `INSERT INTO commerce.delivery_quote_legs
      (quote_id, seller_id, origin_location_id, origin_version, origin_lat, origin_lng, distance_metres, leg_band_fee_rwf)
    VALUES ($1::uuid, $2::uuid, $3::uuid, 1, -1.95, 30.06, 4200, $4::bigint) RETURNING id`;

  it("keeps one leg per seller on a quote, with a fee of 0 or more", async () => {
    const { quoteId, sellerId, sellerLocationId } = await quoteAndSeller();
    await ownerQuery(INSERT, [quoteId, sellerId, sellerLocationId, 2000]);
    await expect(ownerQuery(INSERT, [quoteId, sellerId, sellerLocationId, 2000])).rejects.toMatchObject(uniqueError("delivery_quote_legs_quote_id_seller_id_key"));
    await expect(ownerQuery(INSERT, [quoteId, shop.seller.id, shop.location.id, -1])).rejects.toMatchObject(checkError("delivery_quote_legs_fee_nonnegative"));
    await ownerQuery(INSERT, [quoteId, shop.seller.id, shop.location.id, 1500]);
    const quote = await db().deliveryQuote.findUniqueOrThrow({ where: { id: quoteId }, include: { legs: true } });
    expect(quote).toMatchObject({ primaryBandFeeRwf: null, extraStopFeeRwf: null, extraStopRateRwf: null });
    expect(quote.legs.map((l) => l.legBandFeeRwf).sort()).toEqual([1500n, 2000n]);
  });

  it("refuses a quote leg whose origin location belongs to another seller", async () => {
    const { quoteId, sellerId, sellerLocationId } = await quoteAndSeller();
    await expect(ownerQuery(INSERT, [quoteId, sellerId, shop.location.id, 2000])).rejects.toMatchObject({
      code: "23514",
      message: expect.stringContaining("origin location must belong to its seller"),
    });
    const { rows } = await ownerQuery(INSERT, [quoteId, sellerId, sellerLocationId, 2000]);
    await expect(
      ownerQuery(`UPDATE commerce.delivery_quote_legs SET origin_location_id = $2::uuid WHERE id = $1::uuid`, [rows[0].id, shop.location.id]),
    ).rejects.toMatchObject({
      code: "23514",
      message: expect.stringContaining("origin location must belong to its seller"),
    });
  });

  it("lets the runtime role add and change legs, never delete them", async () => {
    const { quoteId, sellerId, sellerLocationId } = await quoteAndSeller();
    const [leg] = await asRuntime(INSERT, [quoteId, sellerId, sellerLocationId, 2000]);
    await asRuntime(`UPDATE commerce.delivery_quote_legs SET distance_metres = 4300 WHERE id = $1::uuid`, [leg!.id]);
    await expect(asRuntime(`DELETE FROM commerce.delivery_quote_legs WHERE id = $1::uuid`, [leg!.id])).rejects.toMatchObject(pgError("42501", "delivery_quote_legs"));
  });
});

// ---------------------------------------------------------------- fulfillment_stops

describe("fulfillment_stops", () => {
  async function orderWithTrip(shops = 1) {
    const order = await seedOrder(shops);
    return { ...order, fulfillmentId: await addFulfillment(order.orderId, 1) };
  }
  const stopIds = (o: SeededOrder & { fulfillmentId: string }, slice = 0) => ({ orderId: o.orderId, fulfillmentId: o.fulfillmentId, vendorOrderId: o.vendorOrderIds[slice]! });

  it("starts waiting for the shop to pack, with no code and no attempts", async () => {
    const stop = await addStop(stopIds(await orderWithTrip()));
    expect(stop).toMatchObject({
      state: "PENDING_PACK", pickup_code_hash: null, pickup_code_encrypted: null, pickup_code_attempts: 0, pickup_code_locked_at: null,
      ready_at: null, collected_at: null, collected_by_actor_type: null, collected_by_actor_id: null, override_reason: null, version: 1,
    });
    const states = await ownerQuery(`SELECT unnest(enum_range(NULL::commerce."FulfillmentStopState"))::text AS v`);
    expect(states.rows.map((r) => r.v)).toEqual(["PENDING_PACK", "READY_FOR_PICKUP", "COLLECTED", "CANCELLED"]);
  });

  it("refuses a trip or slice from another order, on insert and on update", async () => {
    const own = await orderWithTrip();
    const other = await orderWithTrip();
    const message = /must belong to the same order/;
    await expect(addStop({ ...stopIds(own), fulfillmentId: other.fulfillmentId })).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(message) });
    await expect(addStop({ ...stopIds(own), vendorOrderId: other.vendorOrderIds[0]! })).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(message) });
    await expect(addStop({ ...stopIds(own), orderId: other.orderId })).rejects.toMatchObject({ code: "23514", message: expect.stringMatching(message) });

    // A split moves a stop to another trip, so the guard also covers updates.
    const stop = await addStop(stopIds(own));
    for (const [column, value] of [["fulfillment_id", other.fulfillmentId], ["vendor_order_id", other.vendorOrderIds[0]], ["order_id", other.orderId]] as const) {
      await expect(ownerQuery(`UPDATE commerce.fulfillment_stops SET ${column} = $1 WHERE id = $2`, [value, stop.id]), column)
        .rejects.toMatchObject({ code: "23514", message: expect.stringMatching(message) });
    }
    const second = await addFulfillment(own.orderId, 2);
    await ownerQuery(`UPDATE commerce.fulfillment_stops SET fulfillment_id = $1 WHERE id = $2`, [second, stop.id]);
  });

  it("leaves a missing trip or slice to the foreign keys", async () => {
    const own = await orderWithTrip();
    for (const over of [{ fulfillmentId: randomUUID() }, { vendorOrderId: randomUUID() }]) {
      await expect(addStop({ ...stopIds(own), ...over })).rejects.toMatchObject({ code: "23503" });
    }
  });

  it("allows one active stop per slice, and a new one after a cancellation", async () => {
    const own = await orderWithTrip();
    const first = await addStop(stopIds(own));
    await expect(addStop(stopIds(own), 2)).rejects.toMatchObject(uniqueError("fulfillment_stops_one_active_per_vendor_order"));
    await ownerQuery(`UPDATE commerce.fulfillment_stops SET state = 'CANCELLED' WHERE id = $1`, [first.id]);
    await addStop(stopIds(own), 2);
  });

  it("numbers the stops of a trip once each, from 1", async () => {
    const own = await orderWithTrip(2);
    await addStop(stopIds(own, 0), 1);
    await expect(addStop(stopIds(own, 1), 1)).rejects.toMatchObject(uniqueError("fulfillment_stops_fulfillment_id_sequence_key"));
    await expect(addStop(stopIds(own, 1), 0)).rejects.toMatchObject(checkError("fulfillment_stops_sequence_positive"));
    await addStop(stopIds(own, 1), 2);
  });

  it("counts 0 to 5 pickup code attempts", async () => {
    const stop = await addStop(stopIds(await orderWithTrip()));
    const set = (attempts: number) => ownerQuery(`UPDATE commerce.fulfillment_stops SET pickup_code_attempts = $1 WHERE id = $2`, [attempts, stop.id]);
    await set(5);
    await expect(set(6)).rejects.toMatchObject(checkError("fulfillment_stops_pickup_code_attempts_range"));
    await expect(set(-1)).rejects.toMatchObject(checkError("fulfillment_stops_pickup_code_attempts_range"));
  });
});

describe("runtime grants and trigger function", () => {
  it("grants SELECT, INSERT and UPDATE, never DELETE or TRUNCATE (DR-009)", async () => {
    for (const table of ["delivery_quote_legs", "fulfillment_stops"]) {
      const { rows } = await ownerQuery(
        `SELECT has_table_privilege('beautybox_runtime', $1, 'SELECT') AS s, has_table_privilege('beautybox_runtime', $1, 'INSERT') AS i,
                has_table_privilege('beautybox_runtime', $1, 'UPDATE') AS u, has_table_privilege('beautybox_runtime', $1, 'DELETE') AS d,
                has_table_privilege('beautybox_runtime', $1, 'TRUNCATE') AS t`,
        [`commerce.${table}`],
      );
      expect({ table, ...rows[0] }).toEqual({ table, s: true, i: true, u: true, d: false, t: false });
    }
  });

  it("restricts deletes and key updates on every new foreign key", async () => {
    const { rows } = await ownerQuery(
      `SELECT conname, confdeltype, confupdtype FROM pg_constraint
        WHERE contype = 'f' AND conrelid IN ('commerce.delivery_quote_legs'::regclass, 'commerce.fulfillment_stops'::regclass)`,
    );
    expect(rows).toHaveLength(6);
    for (const row of rows) expect(row, row.conname).toMatchObject({ confdeltype: "r", confupdtype: "r" });
  });

  it("the tenant guard runs with an empty search_path", async () => {
    const { rows } = await ownerQuery(`SELECT proconfig FROM pg_proc WHERE oid = 'commerce.fulfillment_stops_tenant_guard'::regproc`);
    expect(rows[0].proconfig).toEqual(["search_path=\"\""]);
  });
});

// ---------------------------------------------------------------- locks

describe("lockFulfillmentsAndStops", () => {
  it("locks the order's trips, then its stops, in id order and nothing of another order", async () => {
    const own = await seedOrder(2);
    const other = await seedOrder();
    const ownTrips = [await addFulfillment(own.orderId, 1), await addFulfillment(own.orderId, 2)];
    const otherTrip = await addFulfillment(other.orderId, 1);
    const ownStops = [
      (await addStop({ orderId: own.orderId, fulfillmentId: ownTrips[0]!, vendorOrderId: own.vendorOrderIds[0]! })).id,
      (await addStop({ orderId: own.orderId, fulfillmentId: ownTrips[1]!, vendorOrderId: own.vendorOrderIds[1]! })).id,
    ];
    const otherStop = (await addStop({ orderId: other.orderId, fulfillmentId: otherTrip, vendorOrderId: other.vendorOrderIds[0]! })).id;

    /** Rows another connection can still lock right now. */
    const free = async (table: string) =>
      (await ownerQuery(`SELECT id FROM commerce.${table} ORDER BY id FOR UPDATE SKIP LOCKED`)).rows.map((r) => r.id as string);

    const { queries, error } = await captureSql(() =>
      db().$transaction(async (tx) => {
        await lockFulfillmentsAndStops(tx, own.orderId);
        expect(await free("fulfillments")).toEqual([otherTrip]);
        expect(await free("fulfillment_stops")).toEqual([otherStop]);
      }),
    );
    expect(error).toBeUndefined();
    const locks = queries.map((q) => q.query).filter((q) => q.includes("FOR UPDATE"));
    expect(locks).toEqual([
      expect.stringMatching(/commerce\.fulfillments WHERE order_id = .* ORDER BY id FOR UPDATE/),
      expect.stringMatching(/commerce\.fulfillment_stops WHERE order_id = .* ORDER BY id FOR UPDATE/),
    ]);
    expect(await free("fulfillment_stops")).toEqual([...ownStops, otherStop].sort());
  });

  it("does nothing on an order without a trip", async () => {
    const { orderId } = await seedOrder();
    await db().$transaction((tx) => lockFulfillmentsAndStops(tx, orderId));
  });
});

// ---------------------------------------------------------------- readers

describe("order readers keep showing the primary trip", () => {
  it("customer and staff views ignore a second trip, whichever was written first", async () => {
    const ops = await staffIdentity("OPERATIONS");
    const { orderId } = await seedOrder(2);
    await addFulfillment(orderId, 2, { state: "FAILED_ATTEMPT", rider: "RIDER-TWO" });
    const guestSession = await db().guestSession.findFirstOrThrow({ where: { orders: { some: { id: orderId } } } });
    const viewer = { guestSession, orderSessionTokens: [], customer: null };

    // Only a second trip: no primary summary, never the second trip's.
    expect((await getCustomerOrderView(orderId, viewer)).fulfillment).toBeNull();
    expect(await getStaffOrder(ops, orderId)).toMatchObject({ deliveryState: null, riderReference: null });

    await addFulfillment(orderId, 1, { state: "ASSIGNED", rider: "RIDER-ONE" });
    expect((await getCustomerOrderView(orderId, viewer)).fulfillment).toEqual({
      state: "ASSIGNED", deliveredAt: null, promisedWindowStart: null, promisedWindowEnd: null,
    });
    expect(await getStaffOrder(ops, orderId)).toMatchObject({ deliveryState: "ASSIGNED", riderReference: "RIDER-ONE" });
    expect((await staffOrderQueue({})).items.find((o) => o.id === orderId)!.deliveryState).toBe("ASSIGNED");
  });

  it("today's deliveries follow the primary trip: newest first, then order id, up to the limit", async () => {
    const at = new Date("2026-12-22T10:00:00.000Z");
    const today = (time: string) => `2026-12-22T${time}:00.000Z`;
    const deliver = async (deliveredAt: string, secondTripAt?: string) => {
      const { orderId } = await seedOrder(1, "DELIVERED");
      await ownerQuery(`UPDATE commerce.fulfillments SET delivered_at = $1 WHERE order_id = $2 AND sequence = 1`, [deliveredAt, orderId]);
      if (secondTripAt) await addFulfillment(orderId, 2, { state: "DELIVERED", deliveredAt: secondTripAt });
      return orderId;
    };
    const oldest = await deliver(today("08:00"), today("09:55")); // a later second trip does not move it up
    const tied = [await deliver(today("09:00")), await deliver(today("09:00"))].sort();
    const newest = await deliver(today("09:30"));
    await deliver("2026-12-20T09:00:00.000Z", today("09:50")); // primary delivered two days earlier: not today

    const lane = async (perLane: number) => (await counterLanes(at, perLane)).find((l) => l.key === "DELIVERED")!;
    const all = await lane(10);
    expect(all).toMatchObject({ count: 4, demoCount: 4 });
    expect(all.tickets.map((t) => t.id)).toEqual([newest, ...tied, oldest]);
    expect(all.tickets.at(-1)!.deliveredAt).toEqual(new Date(today("08:00")));
    const two = await lane(2);
    expect(two.count).toBe(4);
    expect(two.tickets.map((t) => t.id)).toEqual([newest, tied[0]]);
  });
});
