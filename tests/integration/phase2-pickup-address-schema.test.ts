import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { hasNonTransactionalSql } from "../../scripts/lib/ops-target";
import { ownerQuery, resetDatabase, seedShop } from "./harness";
import { approvedVendor } from "./vendor-helpers";

// The schema of a request to move a shop's pickup address (DR-213), migration 20261230100000_phase2_pickup_address_change.
// Everything runs against the real test database. Each test states the rule it pins.

const MIGRATION = "prisma/migrations/20261230100000_phase2_pickup_address_change/migration.sql";
const TABLE = "dispatch_location_changes";

const refusedBy = (constraint: string, code = "23514") => ({ code, constraint });

async function insert(row: Record<string, unknown>): Promise<string> {
  const columns = Object.keys(row);
  const { rows } = await ownerQuery(
    `INSERT INTO commerce.${TABLE} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
    columns.map((column) => row[column]),
  );
  return rows[0].id as string;
}
const set = (id: string, assignments: string) => ownerQuery(`UPDATE commerce.${TABLE} SET ${assignments} WHERE id = $1`, [id]);

let shop: Awaited<ReturnType<typeof approvedVendor>>;
let staffId: string;
const request = (over: Record<string, unknown> = {}) => ({
  seller_id: shop.sellerId, location_id: shop.locationId, base_version: 1, label: "New place", address_text: "Kimironko market, row C",
  lat: -1.9488, lng: 30.1256, requested_by_membership_id: shop.membershipId, ...over,
});

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  shop = await approvedVendor();
  staffId = (await db().staffMember.create({ data: { authUserId: randomUUID(), email: "ops@example.test", displayName: "Ops", role: "OPERATIONS" } })).id;
});

describe("migration 20261230100000_phase2_pickup_address_change", () => {
  const sql = readFileSync(MIGRATION, "utf8");

  it("runs in one transaction, takes its locks up front with NOWAIT and only adds", () => {
    expect(hasNonTransactionalSql(sql)).toBe(false);
    expect(sql).not.toMatch(/CONCURRENTLY|VACUUM|\bCOMMIT\b|\bBEGIN;/i);
    const locks = [...sql.matchAll(/^LOCK TABLE ([^;]+);/gm)];
    expect(locks).toHaveLength(1);
    expect(locks[0]![1]).toMatch(/ MODE NOWAIT$/);
    expect(sql.search(/^\s*(?:ALTER|CREATE|DROP|GRANT|DO)\b/m)).toBeGreaterThan(locks[0]!.index!);
    // Every table the new one points at is locked first.
    const locked = new Set([...locks[0]![1]!.matchAll(/commerce\.(\w+)/g)].map((match) => match[1]));
    const referenced = [...sql.matchAll(/REFERENCES commerce\.(\w+)/g)].map((match) => match[1]!);
    expect(referenced.filter((table) => !locked.has(table))).toEqual([]);
    // Nothing is taken away or changed in an existing table.
    expect(sql).not.toMatch(/^\s*DROP\b|DROP (?:TABLE|COLUMN|TYPE|INDEX|CONSTRAINT)|RENAME|ALTER COLUMN|SET NOT NULL|ADD VALUE/im);
    expect(sql).not.toMatch(/ALTER TABLE commerce\.(?!dispatch_location_changes)/);
  });

  it("gives the runtime role SELECT, INSERT and UPDATE on the table and nothing more (DR-009)", async () => {
    const { rows } = await ownerQuery(
      `SELECT p AS privilege, has_table_privilege('beautybox_runtime', 'commerce.${TABLE}', p) AS granted
         FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.privilege, r.granted]))).toEqual({ SELECT: true, INSERT: true, UPDATE: true, DELETE: false, TRUNCATE: false });
  });
});

describe("the rules of a request", () => {
  it("starts PENDING at version 1, and allows only one open request per shop", async () => {
    const id = await insert(request());
    const { rows } = await ownerQuery(`SELECT state, version FROM commerce.${TABLE} WHERE id = $1`, [id]);
    expect(rows[0]).toEqual({ state: "PENDING", version: 1 });
    await expect(insert(request({ label: "Another" }))).rejects.toMatchObject(refusedBy("dispatch_location_changes_one_pending", "23505"));
    await set(id, "state = 'CANCELLED'");
    await expect(insert(request({ label: "Another" }))).resolves.toBeTruthy();
  });

  it("allows one open request in each of two shops", async () => {
    const other = await approvedVendor();
    await insert(request());
    await expect(insert(request({ seller_id: other.sellerId, location_id: other.locationId, requested_by_membership_id: other.membershipId }))).resolves.toBeTruthy();
  });

  it("limits the state, the text and the coordinates", async () => {
    await expect(insert(request({ state: "DONE" }))).rejects.toMatchObject(refusedBy("dispatch_location_changes_state_check"));
    await expect(insert(request({ label: "x" }))).rejects.toMatchObject(refusedBy("dispatch_location_changes_label_check"));
    await expect(insert(request({ address_text: "abcd" }))).rejects.toMatchObject(refusedBy("dispatch_location_changes_address_check"));
    await expect(insert(request({ lat: 91 }))).rejects.toMatchObject(refusedBy("dispatch_location_changes_coordinates"));
    await expect(insert(request({ base_version: 0 }))).rejects.toMatchObject(refusedBy("dispatch_location_changes_version_check"));
  });

  it("records who decided an approved or rejected request, and why a rejected one was", async () => {
    const id = await insert(request());
    await expect(set(id, "state = 'APPROVED'")).rejects.toMatchObject(refusedBy("dispatch_location_changes_decided_check"));
    await expect(set(id, `state = 'REJECTED', decided_by_staff_id = '${staffId}', decided_at = now()`)).rejects.toMatchObject(refusedBy("dispatch_location_changes_rejection_note_check"));
    await expect(set(id, `state = 'REJECTED', decided_by_staff_id = '${staffId}', decided_at = now(), decision_note = 'No'`)).resolves.toBeTruthy();
    // A decision cannot be recorded on a request nobody decided.
    const open = await insert(request({ label: "Open one" }));
    await expect(set(open, `decided_by_staff_id = '${staffId}'`)).rejects.toMatchObject(refusedBy("dispatch_location_changes_decided_check"));
  });

  it("keeps a request inside its own shop: the location and the member must belong to it", async () => {
    const other = await approvedVendor();
    const wrong = { code: "23514", message: expect.stringMatching(/must name its own shop/) };
    await expect(insert(request({ location_id: other.locationId }))).rejects.toMatchObject(wrong);
    await expect(insert(request({ requested_by_membership_id: other.membershipId }))).rejects.toMatchObject(wrong);
  });
});
