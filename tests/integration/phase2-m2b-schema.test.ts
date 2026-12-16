import { randomUUID } from "node:crypto";
import pg from "pg";
import { beforeEach, describe, expect, it } from "vitest";
import { encryptField } from "@/server/crypto";

// Exercise real grants and PostgreSQL error codes. Even a successful write stays
// inside the test's transaction, including the simulated older settings writer.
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

async function vendor() {
  const sellerId = randomUUID();
  const membershipId = randomUUID();
  await sql.query(
    `INSERT INTO commerce.sellers (id, name, type, is_active)
     VALUES ($1, 'Example vendor', 'THIRD_PARTY', true)`, [sellerId],
  );
  await sql.query(
    `INSERT INTO commerce.seller_memberships (id, seller_id, auth_user_id, email, display_name)
     VALUES ($1, $2, gen_random_uuid(), 'owner@example.invalid', 'Owner')`, [membershipId, sellerId],
  );
  return { sellerId, membershipId };
}

const deviceHash = "aZ0-_" + "B".repeat(38);

async function enroll(sellerId: string, membershipId: string, hash = deviceHash) {
  const { rows } = await sql.query<{ id: string }>(
    `INSERT INTO commerce.vendor_push_enrollments (seller_id, membership_id, device_hash, subscription)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [sellerId, membershipId, hash, encryptField("synthetic subscription")],
  );
  return rows[0]!.id;
}

async function notify(sellerId: string) {
  const id = randomUUID();
  await sql.query(
    `INSERT INTO commerce.vendor_notifications (id, seller_id, event_type, dedupe_key, recipient_email, payload)
     VALUES ($1, $2, 'VENDOR_APPROVED', $3, 'owner@example.invalid', '{}')`, [id, sellerId, randomUUID()],
  );
  return id;
}

function deliver(sellerId: string, enrollmentId: string, notificationId: string, state = "SENT") {
  return sql.query(
    `INSERT INTO commerce.vendor_push_deliveries (seller_id, enrollment_id, notification_intent_id, state)
     VALUES ($1, $2, $3, $4)`, [sellerId, enrollmentId, notificationId, state],
  );
}

it("creates both push tables with the spec unique key", async () => {
  const { rows } = await sql.query(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'commerce'
       AND tablename IN ('vendor_push_enrollments', 'vendor_push_deliveries')`,
  );
  expect(rows.map((row) => row.indexdef)).toEqual(expect.arrayContaining([
    expect.stringMatching(/UNIQUE INDEX .* ON commerce.vendor_push_enrollments .*\(membership_id, device_hash\)/),
    expect.stringMatching(/UNIQUE INDEX .* ON commerce.vendor_push_deliveries .*\(enrollment_id, notification_intent_id\)/),
    expect.stringContaining("ON commerce.vendor_push_enrollments USING btree (seller_id, revoked_at)"),
  ]));
});

it("deduplicates a device within one membership and allows it on another", async () => {
  const a = await vendor();
  const b = await vendor();
  await enroll(a.sellerId, a.membershipId);
  await enroll(b.sellerId, b.membershipId);
  await expect(enroll(a.sellerId, a.membershipId)).rejects.toMatchObject({ code: "23505" });
});

it("refuses an enrolment whose membership belongs to another seller", async () => {
  const a = await vendor();
  const b = await vendor();
  await expect(enroll(a.sellerId, b.membershipId)).rejects.toMatchObject({ code: "23503" });
});

it("refuses moving an enrolled member or a delivered notification to another seller", async () => {
  const a = await vendor();
  const b = await vendor();
  const device = await enroll(a.sellerId, a.membershipId);
  const notification = await notify(a.sellerId);
  await deliver(a.sellerId, device, notification);
  await sql.query("SAVEPOINT move_member");
  await expect(sql.query(
    "UPDATE commerce.seller_memberships SET seller_id = $2 WHERE id = $1", [a.membershipId, b.sellerId],
  )).rejects.toMatchObject({ code: "23503" });
  await sql.query("ROLLBACK TO SAVEPOINT move_member");
  await expect(sql.query(
    "UPDATE commerce.vendor_notifications SET seller_id = $2 WHERE id = $1", [notification, b.sellerId],
  )).rejects.toMatchObject({ code: "23503" });
});

it.each(["a".repeat(42), "a".repeat(44), "a".repeat(42) + "+"])("refuses malformed device hash %s", async (hash) => {
  const { sellerId, membershipId } = await vendor();
  await expect(enroll(sellerId, membershipId, hash)).rejects.toMatchObject({
    code: "23514", constraint: "vendor_push_enrollments_device_hash_format",
  });
});

it("refuses a second delivery for the same enrolment and notification", async () => {
  const { sellerId, membershipId } = await vendor();
  const device = await enroll(sellerId, membershipId);
  const otherDevice = await enroll(sellerId, membershipId, "C".repeat(43));
  const notification = await notify(sellerId);
  await deliver(sellerId, device, notification);
  await deliver(sellerId, otherDevice, notification, "GONE");
  await deliver(sellerId, device, await notify(sellerId), "FAILED");
  await expect(deliver(sellerId, device, notification, "FAILED")).rejects.toMatchObject({ code: "23505" });
});

it.each(["enrolment", "notification"])("refuses a delivery with another seller's %s", async (foreign) => {
  const a = await vendor();
  const b = await vendor();
  const device = await enroll(a.sellerId, a.membershipId);
  const notification = await notify(b.sellerId);
  const sellerId = foreign === "enrolment" ? b.sellerId : a.sellerId;
  await expect(deliver(sellerId, device, notification)).rejects.toMatchObject({ code: "23503" });
});

it("refuses unknown delivery states", async () => {
  const { sellerId, membershipId } = await vendor();
  const device = await enroll(sellerId, membershipId);
  await expect(deliver(sellerId, device, await notify(sellerId), "QUEUED")).rejects.toMatchObject({
    code: "23514", constraint: "vendor_push_deliveries_state",
  });
});

it("lets the runtime record a gone endpoint and revoke its enrolment", async () => {
  const { sellerId, membershipId } = await vendor();
  const device = await enroll(sellerId, membershipId);
  await deliver(sellerId, device, await notify(sellerId), "FAILED");
  const delivery = await sql.query(
    `UPDATE commerce.vendor_push_deliveries SET state = 'GONE', http_status = 410
     WHERE enrollment_id = $1 RETURNING state, http_status`, [device],
  );
  expect(delivery.rows).toEqual([{ state: "GONE", http_status: 410 }]);
  const enrollment = await sql.query(
    `UPDATE commerce.vendor_push_enrollments SET revoked_at = now()
     WHERE id = $1 AND revoked_at IS NULL RETURNING revoked_at`, [device],
  );
  expect(enrollment.rows).toEqual([{ revoked_at: expect.any(Date) }]);
});

it("vendor_push_enabled defaults to false on a new settings version", async () => {
  const { rows } = await sql.query(
    `INSERT INTO commerce.settings_versions
       (version, checkout_enabled, live_payments_enabled, notifications_enabled, quote_ttl_seconds,
        reservation_ttl_seconds, active_tariff_id, active_location_id, data_origin, reason)
     SELECT COALESCE(MAX(version), 0) + 1, false, false, false, 300, 300,
            gen_random_uuid(), gen_random_uuid(), 'SYNTHETIC_DEMO', 'Older build'
     FROM commerce.settings_versions RETURNING vendor_push_enabled`,
  );
  expect(rows).toEqual([{ vendor_push_enabled: false }]);
});

it("defaults an omitted sign-up method to PASSWORD and permits only PASSWORD, GOOGLE or null", async () => {
  const { membershipId } = await vendor();
  const existing = await sql.query("SELECT signup_method FROM commerce.seller_memberships WHERE id = $1", [membershipId]);
  expect(existing.rows).toEqual([{ signup_method: "PASSWORD" }]);
  const setMethod = (method: string | null) => sql.query(
    "UPDATE commerce.seller_memberships SET signup_method = $2 WHERE id = $1 RETURNING signup_method", [membershipId, method],
  );
  for (const method of [null, "GOOGLE", "PASSWORD"]) {
    expect((await setMethod(method)).rows).toEqual([{ signup_method: method }]);
  }
  await expect(setMethod("OTP")).rejects.toMatchObject({ code: "23514", constraint: "seller_memberships_signup_method" });
});

describe("runtime role cannot delete or truncate", () => {
  it.each([
    ["DELETE FROM", "vendor_push_enrollments"],
    ["TRUNCATE", "vendor_push_enrollments"],
    ["DELETE FROM", "vendor_push_deliveries"],
    ["TRUNCATE", "vendor_push_deliveries"],
  ])("%s commerce.%s", async (operation, table) => {
    await expect(sql.query(`${operation} commerce.${table}`)).rejects.toMatchObject({ code: "42501" });
  });
});
