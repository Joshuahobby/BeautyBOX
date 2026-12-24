import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { hasNonTransactionalSql } from "../../scripts/lib/ops-target";
import { newCustomer, ownerQuery, pay, addToCart, readyCheckout, resetDatabase, seedShop, type Shop } from "./harness";

// Phase 2 M4a Task 1: the shopper-account schema (migration 20261225000000_phase2_m4a_accounts, DR-199).
// Everything runs against the real test database. Each test states the rule it pins.

const MIGRATION = "prisma/migrations/20261225000000_phase2_m4a_accounts/migration.sql";
const DELETABLE = ["customer_addresses", "customer_codes", "customer_favorites", "customer_sessions"];
const KEPT = ["customer_profiles", "identity_deletion_reservations", "order_claims"];

const refusedBy = (constraint: string, code = "23514") => ({ code, constraint });
const uniqueOn = (constraint: string) => refusedBy(constraint, "23505");

let shop: Shop;
beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
});

async function insert(table: string, row: Record<string, unknown>): Promise<string> {
  const columns = Object.keys(row);
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.${table} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`,
    columns.map((column) => row[column]),
  );
  return rows[0].id as string;
}
const profile = (over: Record<string, unknown> = {}) => insert("customer_profiles", { email: `shopper-${randomUUID().slice(0, 8)}@example.test`, ...over });
const address = (customerId: string, over: Record<string, unknown> = {}) => insert("customer_addresses", {
  customer_id: customerId, label: "Home", recipient_name: "Test Recipient", recipient_phone: "+250788555111", lat: -1.95, lng: 30.06, ...over,
});
const codeRow = (over: Record<string, unknown> = {}) => ({
  purpose: "SIGN_IN", email: "code@example.test", browser_hash: "b".repeat(43), code_mac: "m".repeat(43),
  expires_at: new Date(Date.now() + 600_000), ...over,
});
async function placedOrder() {
  const guest = await newCustomer();
  await addToCart(guest, shop.cleanser.id, 1);
  await pay(guest, await readyCheckout(guest));
  return (await db().order.findFirstOrThrow({ orderBy: { createdAt: "desc" } })).id;
}

describe("migration 20261225000000_phase2_m4a_accounts", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("runs in one transaction, takes its locks up front with NOWAIT and only adds", () => {
    expect(hasNonTransactionalSql(sql)).toBe(false);
    expect(sql).not.toMatch(/CONCURRENTLY|VACUUM|\bCOMMIT\b|\bBEGIN;/i);
    const settings = sql.indexOf("LOCK TABLE commerce.settings_versions IN ACCESS EXCLUSIVE MODE NOWAIT;");
    const targets = sql.indexOf("LOCK TABLE commerce.orders, commerce.products IN SHARE ROW EXCLUSIVE MODE NOWAIT;");
    expect(settings).toBeGreaterThan(-1);
    expect(targets).toBeGreaterThan(settings);
    expect(sql.search(/^\s*(?:ALTER|CREATE|DROP|GRANT|DO)\b/m)).toBeGreaterThan(targets);
    expect(sql).not.toMatch(/^\s*DROP\b|DROP (?:TABLE|COLUMN|TYPE|INDEX|CONSTRAINT)|RENAME|ALTER COLUMN|SET NOT NULL|ADD VALUE/im);
  });

  it("gives the runtime role SELECT, INSERT and UPDATE on every new table, and DELETE only where rows are meant to go (DR-009)", async () => {
    const { rows } = await ownerQuery(
      `SELECT t AS name, p AS privilege, has_table_privilege('beautybox_runtime', 'commerce.' || t, p) AS granted
         FROM unnest($1::text[]) AS t CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p`,
      [[...DELETABLE, ...KEPT]],
    );
    const granted = (table: string) => Object.fromEntries(rows.filter((r) => r.name === table).map((r) => [r.privilege, r.granted]));
    for (const table of DELETABLE) expect(granted(table), table).toEqual({ SELECT: true, INSERT: true, UPDATE: true, DELETE: true, TRUNCATE: false });
    for (const table of KEPT) expect(granted(table), table).toEqual({ SELECT: true, INSERT: true, UPDATE: true, DELETE: false, TRUNCATE: false });
  });

  it("adds shopper_accounts_enabled as false on existing rows, and lets an older build keep writing settings (DR-037)", async () => {
    const { rows } = await ownerQuery(
      `SELECT udt_name, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'commerce' AND table_name = 'settings_versions' AND column_name = 'shopper_accounts_enabled'`,
    );
    expect(rows).toEqual([{ udt_name: "bool", is_nullable: "NO", column_default: "false" }]);
    await ownerQuery(`INSERT INTO commerce.settings_versions
      (version, checkout_enabled, live_payments_enabled, notifications_enabled, quote_ttl_seconds, reservation_ttl_seconds,
       payment_method_allowlist, active_tariff_id, active_location_id, policies_approved, data_origin, reason)
      SELECT version + 1, checkout_enabled, live_payments_enabled, notifications_enabled, quote_ttl_seconds, reservation_ttl_seconds,
       payment_method_allowlist, active_tariff_id, active_location_id, policies_approved, data_origin, 'older build'
      FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`);
    const all = await db().settingsVersion.findMany({ orderBy: { version: "asc" } });
    expect(all.at(-1)!.reason).toBe("older build");
    expect(all.map((row) => row.shopperAccountsEnabled)).toEqual(all.map(() => false));
  });
});

describe("customer_profiles", () => {
  it("keeps one active account per lower-case address and per Google account", async () => {
    await profile({ email: "one@example.test", google_subject: "g-1" });
    await expect(profile({ email: "one@example.test" })).rejects.toMatchObject(uniqueOn("customer_profiles_active_email_key"));
    await expect(profile({ google_subject: "g-1" })).rejects.toMatchObject(uniqueOn("customer_profiles_google_subject_key"));
    await expect(profile({ email: "Upper@example.test" })).rejects.toMatchObject(refusedBy("customer_profiles_email_check"));
  });

  it("refuses a deleted row that still names the person, and an active row without an address", async () => {
    const id = await profile({ email: "gone@example.test", display_name: "Amina", google_subject: "g-2", supabase_user_id: randomUUID() });
    const clear = (columns: string[]) =>
      ownerQuery(`UPDATE commerce.customer_profiles SET deleted_at = now()${columns.map((c) => `, ${c} = NULL`).join("")} WHERE id = $1`, [id]);
    const personal = ["email", "display_name", "google_subject", "supabase_user_id"];
    await expect(clear([])).rejects.toMatchObject(refusedBy("customer_profiles_deleted_check"));
    for (const kept of personal) {
      await expect(clear(personal.filter((column) => column !== kept)), kept).rejects.toMatchObject(refusedBy("customer_profiles_deleted_check"));
    }
    await clear(personal);
    // The address is free again.
    await profile({ email: "gone@example.test" });
    await expect(profile({ email: null })).rejects.toMatchObject(refusedBy("customer_profiles_deleted_check"));
  });
});

describe("sessions, codes, addresses and favourites", () => {
  it("accepts only known sign-in methods and code purposes, and at most five attempts", async () => {
    const customer = await profile();
    const session = { customer_id: customer, token_hash: "t".repeat(43), method: "EMAIL_CODE", expires_at: new Date(Date.now() + 1000_000) };
    await insert("customer_sessions", session);
    await expect(insert("customer_sessions", session)).rejects.toMatchObject(uniqueOn("customer_sessions_token_hash_key"));
    await expect(insert("customer_sessions", { ...session, token_hash: "u".repeat(43), method: "PASSWORD" })).rejects.toMatchObject(refusedBy("customer_sessions_method_check"));
    for (const purpose of ["SIGN_IN", "CLAIM_ORDER", "DELETE_ACCOUNT", "CONNECT_GOOGLE"]) await insert("customer_codes", codeRow({ purpose }));
    await expect(insert("customer_codes", codeRow({ purpose: "OTHER" }))).rejects.toMatchObject(refusedBy("customer_codes_purpose_check"));
    await expect(insert("customer_codes", codeRow({ attempts: 6 }))).rejects.toMatchObject(refusedBy("customer_codes_attempts_check"));
  });

  it("allows one default address per customer and a favourite once", async () => {
    const [one, two] = [await profile(), await profile()];
    await address(one, { is_default: true });
    await address(one);
    await address(two, { is_default: true });
    await expect(address(one, { is_default: true })).rejects.toMatchObject(uniqueOn("customer_addresses_one_default_key"));
    const { productId } = await db().variant.findUniqueOrThrow({ where: { id: shop.cleanser.id }, select: { productId: true } });
    await insert("customer_favorites", { customer_id: one, product_id: productId });
    await insert("customer_favorites", { customer_id: two, product_id: productId });
    await expect(insert("customer_favorites", { customer_id: one, product_id: productId })).rejects.toMatchObject(uniqueOn("customer_favorites_pkey"));
  });
});

describe("order_claims", () => {
  it("holds one active claim per order, and lets the order be claimed again once it ended", async () => {
    const [orderId, one, two] = [await placedOrder(), await profile(), await profile()];
    const claim = await insert("order_claims", { order_id: orderId, customer_id: one, proof: "GUEST_SESSION" });
    await expect(insert("order_claims", { order_id: orderId, customer_id: two, proof: "EMAIL_CODE" })).rejects.toMatchObject(uniqueOn("order_claims_one_active_per_order_key"));
    await expect(insert("order_claims", { order_id: orderId, customer_id: two, proof: "PHONE" })).rejects.toMatchObject(refusedBy("order_claims_proof_check"));
    await expect(ownerQuery("UPDATE commerce.order_claims SET revoked_at = now() WHERE id = $1", [claim])).rejects.toMatchObject(refusedBy("order_claims_revoked_check"));
    await ownerQuery("UPDATE commerce.order_claims SET revoked_at = now(), revoked_reason = 'ACCESS_REISSUED' WHERE id = $1", [claim]);
    await insert("order_claims", { order_id: orderId, customer_id: two, proof: "ORDER_SESSION" });
  });

  it("has an index for the active claim, for the history and for the latest claim of an order", async () => {
    const { rows } = await ownerQuery(`SELECT indexname, substring(indexdef FROM 'USING btree (.*)') AS keys FROM pg_indexes
      WHERE schemaname = 'commerce' AND tablename = 'order_claims' ORDER BY indexname`);
    expect(rows).toEqual([
      { indexname: "order_claims_customer_active_idx", keys: "(customer_id, created_at DESC, id) WHERE (revoked_at IS NULL)" },
      { indexname: "order_claims_one_active_per_order_key", keys: "(order_id) WHERE (revoked_at IS NULL)" },
      { indexname: "order_claims_order_id_revoked_at_idx", keys: "(order_id, revoked_at)" },
      { indexname: "order_claims_pkey", keys: "(id)" },
    ]);
  });
});

describe("customer_sessions", () => {
  it("has a partial index for clearing ended sessions", async () => {
    const { rows } = await ownerQuery(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'commerce' AND indexname = 'customer_sessions_revoked_at_idx'`);
    expect(rows[0]?.indexdef).toMatch(/\(revoked_at\) WHERE \(revoked_at IS NOT NULL\)/);
  });
});

describe("identity_deletion_reservations", () => {
  it("reserves a sign-in identity once, and a closed one may keep only the keyed hash", async () => {
    const supabaseUserId = randomUUID();
    const row = { supabase_user_id: supabaseUserId, email_hash: "h".repeat(43) };
    const id = await insert("identity_deletion_reservations", row);
    await expect(insert("identity_deletion_reservations", row)).rejects.toMatchObject(uniqueOn("identity_deletion_reservations_supabase_user_id_key"));
    await expect(insert("identity_deletion_reservations", { ...row, supabase_user_id: randomUUID(), state: "LATER" })).rejects.toMatchObject(refusedBy("identity_deletion_reservations_state_check"));
    await expect(ownerQuery("UPDATE commerce.identity_deletion_reservations SET supabase_user_id = NULL WHERE id = $1", [id])).rejects.toMatchObject(refusedBy("identity_deletion_reservations_pending_check"));
    for (const state of ["DONE", "KEPT_MEMBERSHIP"]) {
      await ownerQuery("UPDATE commerce.identity_deletion_reservations SET supabase_user_id = NULL, state = $2 WHERE id = $1", [id, state]);
    }
  });
});
