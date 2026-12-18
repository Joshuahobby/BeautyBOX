import pg from "pg";
import { beforeEach, expect, it } from "vitest";

let sql: pg.Client;
beforeEach(async () => {
  sql = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await sql.connect();
  await sql.query("BEGIN");
  await sql.query("SET LOCAL ROLE beautybox_runtime");
  return async () => {
    await sql.query("ROLLBACK");
    await sql.end();
  };
});

async function insertId(statement: string, params: unknown[] = []) {
  const result = await sql.query<{ id: string }>(statement + " RETURNING id", params);
  return result.rows[0]!.id;
}

async function firstParty() {
  const { rows } = await sql.query<{ id: string }>(
    "SELECT id FROM commerce.sellers WHERE type = 'FIRST_PARTY' ORDER BY is_active DESC, created_at, id LIMIT 1",
  );
  return rows[0]?.id ?? insertId("INSERT INTO commerce.sellers (name, is_active) VALUES ('Main shop', true)");
}

function vendor() {
  return insertId("INSERT INTO commerce.sellers (name, type, is_active) VALUES ('Test shop', 'THIRD_PARTY', true)");
}

function product(seller: string, moderation?: "APPROVED" | "PENDING_REVIEW" | "NOT_REQUIRED") {
  return insertId(
    `WITH category AS (
       INSERT INTO commerce.categories (slug, title) VALUES (gen_random_uuid()::text, 'Test') RETURNING id
     )
     INSERT INTO commerce.products (seller_id, category_id, slug, brand, title, description, data_origin, moderation_state)
     VALUES ($1, (SELECT id FROM category), gen_random_uuid()::text, 'Test', 'Cream', 'Test', 'SYNTHETIC_DEMO',
             ${moderation ? "$2" : "DEFAULT"})`,
    moderation ? [seller, moderation] : [seller],
  );
}

function variant(productId: string) {
  return insertId(
    `INSERT INTO commerce.variants (product_id, sku, attributes, price_rwf)
     VALUES ($1, gen_random_uuid()::text, '{}', 1000)`, [productId],
  );
}

function location(seller: string) {
  return insertId(
    `INSERT INTO commerce.dispatch_locations
       (seller_id, label, address_text, lat, lng, parcel_rules, is_active, approval_state, data_origin)
     VALUES ($1, 'Shop', 'Test', -1.94, 30.06, '{}', false, 'APPROVED', 'SYNTHETIC_DEMO')`, [seller],
  );
}

function lot(variantId: string, locationId: string, managed = false, supplier: string | null = null) {
  return insertId(
    `INSERT INTO commerce.inventory_lots
       (variant_id, location_id, supplier_id, ownership, batch_reference, quantity_on_hand, review_state, data_origin
        ${managed ? ", is_vendor_managed" : ""})
     VALUES ($1, $2, $3, 'OWNED', 'test', 1, 'COUNTED', 'SYNTHETIC_DEMO' ${managed ? ", true" : ""})`,
    [variantId, locationId, supplier],
  );
}

function staffBundle() {
  return insertId(
    `INSERT INTO commerce.bundles (name, percent_off, starts_at, data_origin)
     VALUES ('Test pair', 10, now(), 'SYNTHETIC_DEMO')`,
  );
}

function addItem(bundle: string, item: string) {
  return sql.query("INSERT INTO commerce.bundle_items (bundle_id, product_id, position) VALUES ($1, $2, 0)", [bundle, item]);
}

it("refuses a bundle item from another seller", async () => {
  await firstParty();
  const item = await product(await vendor(), "APPROVED");
  await expect(addItem(await staffBundle(), item)).rejects.toMatchObject({ code: "23503" });
});

it("refuses an explicit item seller matching the product but not the bundle", async () => {
  await firstParty();
  const seller = await vendor();
  const item = await product(seller, "APPROVED");
  await expect(sql.query(
    "INSERT INTO commerce.bundle_items (bundle_id, product_id, seller_id, position) VALUES ($1, $2, $3, 0)",
    [await staffBundle(), item, seller],
  )).rejects.toMatchObject({ code: "23503" });
});

it("fills bundle seller for a staff bundle insert that omits it", async () => {
  const seller = await firstParty();
  const result = await sql.query("SELECT seller_id FROM commerce.bundles WHERE id = $1", [await staffBundle()]);
  expect(result.rows).toEqual([{ seller_id: seller }]);
});

it("refuses a third-party lot with a supplier", async () => {
  const seller = await vendor();
  const sku = await variant(await product(seller, "APPROVED"));
  const supplier = await insertId("INSERT INTO commerce.suppliers (name, data_origin) VALUES ('Test', 'SYNTHETIC_DEMO')");
  await expect(lot(sku, await location(seller), true, supplier)).rejects.toMatchObject({ code: "23514" });
});

it("refuses a third-party lot that is not vendor-managed on insert", async () => {
  const seller = await vendor();
  const sku = await variant(await product(seller, "APPROVED"));
  const place = await location(seller);
  await sql.query("SAVEPOINT unmanaged");
  await expect(lot(sku, place, false)).rejects.toMatchObject({ code: "23514" });
  await sql.query("ROLLBACK TO SAVEPOINT unmanaged");
  // Positive control: the same lot, vendor-managed, is accepted.
  await expect(lot(sku, place, true)).resolves.toEqual(expect.any(String));
});

it("refuses a lot whose product and location belong to different sellers", async () => {
  const sku = await variant(await product(await firstParty()));
  await expect(lot(sku, await location(await vendor()))).rejects.toMatchObject({ code: "23514" });
});

it("refuses moving a vendor lot to a different shop", async () => {
  const seller = await vendor();
  const stock = await lot(await variant(await product(seller, "APPROVED")), await location(seller), true);
  const other = await location(await vendor());
  await expect(sql.query("UPDATE commerce.inventory_lots SET location_id = $2 WHERE id = $1", [stock, other]))
    .rejects.toMatchObject({ code: "23514" });
});

it("refuses NOT_REQUIRED moderation on a third-party product", async () => {
  await expect(product(await vendor(), "NOT_REQUIRED")).rejects.toMatchObject({ code: "23514" });
});

it("refuses publishing an unapproved third-party product", async () => {
  const item = await product(await vendor(), "PENDING_REVIEW");
  await expect(sql.query("UPDATE commerce.products SET publish_state = 'PUBLISHED' WHERE id = $1", [item]))
    .rejects.toMatchObject({ code: "23514" });
});

it("first-party products, lots and bundles behave as before", async () => {
  const seller = await firstParty();
  const item = await product(seller);
  await sql.query("UPDATE commerce.products SET publish_state = 'PUBLISHED' WHERE id = $1", [item]);
  await lot(await variant(item), await location(seller));
  expect((await addItem(await staffBundle(), item)).rowCount).toBe(1);
});

it("accepts approved vendor stock and a same-shop bundle but refuses clearing the managed flag", async () => {
  const seller = await vendor();
  const item = await product(seller, "APPROVED");
  await sql.query("UPDATE commerce.products SET publish_state = 'PUBLISHED' WHERE id = $1", [item]);
  const stock = await lot(await variant(item), await location(seller), true);
  const bundle = await insertId(
    `INSERT INTO commerce.bundles (seller_id, name, percent_off, starts_at, data_origin)
     VALUES ($1, 'Vendor pair', 10, now(), 'SYNTHETIC_DEMO')`, [seller],
  );
  await addItem(bundle, item);
  const result = await sql.query("SELECT seller_id FROM commerce.bundle_items WHERE bundle_id = $1", [bundle]);
  expect(result.rows).toEqual([{ seller_id: seller }]);
  await expect(sql.query("UPDATE commerce.inventory_lots SET is_vendor_managed = false WHERE id = $1", [stock]))
    .rejects.toMatchObject({ code: "23514" });
});

function membership(seller: string) {
  return insertId(
    `INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name)
     VALUES ($1, gen_random_uuid(), 'owner@example.invalid', 'Owner')`, [seller],
  );
}

function draft(seller: string, member: string, title: string) {
  return insertId(
    "INSERT INTO commerce.vendor_product_drafts (seller_id, membership_id, payload) VALUES ($1, $2, $3)",
    [seller, member, { title }],
  );
}

it("draft payload above 32 KB is refused", async () => {
  const seller = await vendor();
  await expect(draft(seller, await membership(seller), "a".repeat(32769))).rejects.toMatchObject({ code: "23514" });
});

it("draft payload just under 32 KB is accepted", async () => {
  const seller = await vendor();
  const member = await membership(seller);
  // Size the title so the stored payload is within 64 bytes of the limit, measured the way the CHECK does.
  const size = async (length: number) => (await sql.query<{ size: number }>(
    "SELECT pg_column_size(jsonb_build_object('title', repeat('a', $1::int))) AS size", [length])).rows[0]!.size;
  const length = 32768 - (await size(0)) - 32;
  expect(await size(length)).toBeGreaterThan(32768 - 64);
  expect(await size(length)).toBeLessThanOrEqual(32768);
  await expect(draft(seller, member, "a".repeat(length))).resolves.toEqual(expect.any(String));
});

it("allows saving a draft but refuses moving it to another seller", async () => {
  const seller = await vendor();
  const id = await draft(seller, await membership(seller), "Cream");
  const result = await sql.query(
    "UPDATE commerce.vendor_product_drafts SET version = version + 1 WHERE id = $1 RETURNING version", [id],
  );
  expect(result.rows).toEqual([{ version: 2 }]);
  await expect(sql.query("UPDATE commerce.vendor_product_drafts SET seller_id = $2 WHERE id = $1", [id, await vendor()]))
    .rejects.toMatchObject({ code: "23503" });
});

it("runtime role cannot delete drafts", async () => {
  await expect(sql.query("DELETE FROM commerce.vendor_product_drafts")).rejects.toMatchObject({ code: "42501" });
});

it("runtime role cannot truncate drafts", async () => {
  await expect(sql.query("TRUNCATE commerce.vendor_product_drafts")).rejects.toMatchObject({ code: "42501" });
});
