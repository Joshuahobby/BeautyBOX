import { randomUUID } from "node:crypto";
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

it("keeps the existing shop approved and marketplace features off with integer RWF settings", async () => {
  const { seller, settings } = await seedShop();
  expect(seller).toMatchObject({ type: "FIRST_PARTY", status: "APPROVED", isPaused: false, trustedAutoPublish: false });
  expect(settings).toMatchObject({
    marketplaceEnabled: false, vendorSignupEnabled: false, defaultCommissionBps: 1000,
    extraStopDeliveryRwf: 1000, maxVendorsPerOrder: 4, vendorAcceptSlaMinutes: 30,
    trustedPayoutHoldHours: 48, newVendorPayoutHoldHours: 168, minPayoutRwf: 5000,
    sameDayCutoffKigali: "16:30", shopClosingBufferMinutes: 60,
  });
});

it("requires exactly one staff or seller-scoped vendor actor on runtime media uploads", async () => {
  const { seller } = await seedShop();
  const staffId = randomUUID();
  const authId = randomUUID();
  const insert = (staff: string | null, auth: string | null, shop: string | null) =>
    asRuntime((tx) => tx.$executeRaw`
      INSERT INTO commerce.media_uploads
        (purpose, declared_mime_type, declared_bytes, staging_key, expires_at,
         created_by_staff_id, created_by_auth_user_id, seller_id)
      VALUES ('PRODUCT_PHOTO', 'image/png', 100, ${randomUUID()}, now() + interval '5 minutes',
              ${staff}::uuid, ${auth}::uuid, ${shop}::uuid)`);
  const invalid = postgresError("23514", "media_uploads_exclusive_actor");
  await expect(insert(staffId, authId, seller.id)).rejects.toMatchObject(invalid);
  await expect(insert(null, null, null)).rejects.toMatchObject(invalid);
  await expect(insert(staffId, null, seller.id)).rejects.toMatchObject(invalid);
  await expect(insert(staffId, authId, null)).rejects.toMatchObject(invalid);
  await expect(insert(null, null, seller.id)).rejects.toMatchObject(invalid);
  await expect(insert(null, authId, null)).rejects.toMatchObject(invalid);
  await expect(insert(staffId, null, null)).resolves.toBe(1);
  await expect(insert(null, authId, seller.id)).resolves.toBe(1);
});

it("allows runtime challenge creation but denies deletes on all four vendor tables", async () => {
  const { seller } = await seedShop();
  const challenge = await asRuntime((tx) => tx.stepUpChallenge.create({
    data: {
      actorAuthUserId: randomUUID(), sessionId: "test-session", credentialEpoch: 1,
      sellerId: seller.id, action: "test-action", codeMac: "test-mac", boundPayloadHash: "test-hash",
      expiresAt: new Date(Date.now() + 60_000),
    },
  }));
  expect(challenge).toMatchObject({ channel: "EMAIL", attempts: 0, consumedAt: null });
  for (const table of ["seller_memberships", "seller_kyc_documents", "step_up_challenges", "vendor_notifications"]) {
    await expect(asRuntime((tx) => tx.$executeRawUnsafe(`DELETE FROM commerce.${table} WHERE false`)))
      .rejects.toMatchObject(postgresError("42501", table));
  }
});

it("preserves Phase 1 uniqueness alongside per-seller locations and sequenced fulfillments", async () => {
  const { rows } = await ownerQuery(`
    SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'commerce'
      AND tablename IN ('sellers', 'dispatch_locations', 'fulfillments') AND indexdef LIKE 'CREATE UNIQUE INDEX%'`);
  expect(Object.fromEntries(rows.map((row) => [row.indexname, row.indexdef]))).toMatchObject({
    sellers_one_active: expect.stringContaining("WHERE is_active"),
    dispatch_locations_one_active: expect.stringContaining("WHERE is_active"),
    dispatch_locations_one_active_per_seller: expect.stringContaining("(seller_id) WHERE is_active"),
    fulfillments_order_id_key: expect.stringContaining("(order_id)"),
    fulfillments_order_id_sequence_key: expect.stringContaining("(order_id, sequence)"),
  });
});

it("backfills the original shop and a legacy order from their existing seller IDs", async () => {
  const { seller, cleanser } = await seedShop();
  const session = await newCustomer();
  await addToCart(session, cleanser.id, 1);
  await pay(session, await readyCheckout(session));
  const order = await db().order.findFirstOrThrow();
  // The harness migrates before seeding. Replay the migration's own data updates on populated tables.
  const migration = readFileSync("prisma/migrations/20261215000000_phase2_m0_foundation/migration.sql", "utf8");
  const backfill = migration.match(/-- Begin backfill([\s\S]*?)-- End backfill/);
  expect(backfill).toBeTruthy();
  await ownerQuery(backfill![1]!);
  expect(await db().seller.findUniqueOrThrow({ where: { id: seller.id } })).toMatchObject({ slug: "beautybox" });
  expect(await db().order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ primarySellerId: seller.id });
});
