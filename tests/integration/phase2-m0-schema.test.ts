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

it("drops the global active and single-fulfillment indexes and keeps per-seller and per-sequence uniqueness", async () => {
  const { rows } = await ownerQuery(`
    SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'commerce'
      AND tablename IN ('sellers', 'dispatch_locations', 'fulfillments') AND indexdef LIKE 'CREATE UNIQUE INDEX%'`);
  const indexes = Object.fromEntries(rows.map((row) => [row.indexname, row.indexdef]));
  expect.soft(indexes).not.toHaveProperty("sellers_one_active");
  expect.soft(indexes).not.toHaveProperty("dispatch_locations_one_active");
  // CONTRACT #2 (M3b-1): an order may have more than one fulfillment.
  expect.soft(indexes).not.toHaveProperty("fulfillments_order_id_key");
  expect(indexes).toMatchObject({
    dispatch_locations_one_active_per_seller: expect.stringContaining("(seller_id) WHERE is_active"),
    fulfillments_order_id_sequence_key: expect.stringContaining("(order_id, sequence)"),
  });
});

it("allows two active sellers with one active dispatch location each", async () => {
  const { seller, location } = await seedShop();
  const vendor = await db().seller.create({
    data: { name: "Second seller", type: "THIRD_PARTY", isActive: true },
  });
  const addLocation = (sellerId: string, isActive: boolean) => db().dispatchLocation.create({
    data: { ...location, id: randomUUID(), sellerId, isActive, hours: undefined, parcelRules: {} },
  });
  await addLocation(vendor.id, true);
  expect(await db().dispatchLocation.count({ where: { isActive: true } })).toBe(2);
  for (const sellerId of [seller.id, vendor.id]) {
    await addLocation(sellerId, false);
    await expect(addLocation(sellerId, true)).rejects.toMatchObject({ code: "P2002" });
  }
});

it("starts onboarding at step one and bounds steps and resubmissions", async () => {
  const { seller } = await seedShop();
  expect(seller).toMatchObject({ onboardingStep: 1, resubmitCount: 0, lastSubmittedAt: null, draftDispatch: null });
  const update = (step: number, count: number) => ownerQuery(
    "UPDATE commerce.sellers SET onboarding_step = $1, resubmit_count = $2 WHERE id = $3",
    [step, count, seller.id],
  );
  await update(4, 1);
  for (const step of [0, 5]) {
    await expect(update(step, 0)).rejects.toMatchObject({ code: "23514", constraint: "sellers_onboarding_step" });
  }
  await expect(update(1, -1)).rejects.toMatchObject({ code: "23514", constraint: "sellers_resubmit_nonnegative" });
});

it("allows a missing seller slug or a 3 to 60 character lowercase slug with single hyphens", async () => {
  const { seller } = await seedShop();
  const setSlug = (slug: string | null) => ownerQuery("UPDATE commerce.sellers SET slug = $1 WHERE id = $2", [slug, seller.id]);
  for (const slug of [null, "a-1", "a".repeat(60)]) await setSlug(slug);
  for (const slug of ["ab", "a".repeat(61), "Shop", "-abc", "abc-", "a--b", "a_b"]) {
    await expect(setSlug(slug)).rejects.toMatchObject({ code: "23514", constraint: "sellers_slug_format" });
  }
});

it("requires a zero-padded 24-hour Kigali cutoff on new settings versions", async () => {
  const { settings } = await seedShop();
  const insert = (cutoff: string, version = 2) => asRuntime((tx) => tx.settingsVersion.create({
    data: {
      ...settings, id: randomUUID(), version, supportContact: settings.supportContact ?? undefined,
      sameDayCutoffKigali: cutoff,
    },
  }));
  for (const value of ["9:00", "24:00", "12:60", "09:00:00"]) {
    await expect(insert(value)).rejects.toMatchObject(postgresError("23514", "settings_same_day_cutoff_format"));
  }
  await insert("00:00");
  await insert("23:59", 3);
});

it("accepts an unknown KYC page count or one to ten reviewed pages", async () => {
  const { seller } = await seedShop();
  const doc = await db().sellerKycDocument.create({
    data: {
      sellerId: seller.id, docType: "PASSPORT", mimeType: "application/pdf",
      sizeBytes: 512, uploadedByAuthUserId: randomUUID(),
    },
  });
  expect(doc.artifactPages).toBeNull();
  const setPages = (pages: number) => ownerQuery(
    "UPDATE commerce.seller_kyc_documents SET artifact_pages = $1 WHERE id = $2", [pages, doc.id],
  );
  for (const pages of [1, 10]) await setPages(pages);
  for (const pages of [0, 11]) {
    await expect(setPages(pages)).rejects.toMatchObject({ code: "23514", constraint: "seller_kyc_documents_pages" });
  }
});

it("restricts vendor notifications to email and valid delivery states", async () => {
  const { seller } = await seedShop();
  const insert = (state: string, channel = "EMAIL") => ownerQuery(
    `INSERT INTO commerce.vendor_notifications
       (seller_id, event_type, dedupe_key, recipient_email, payload, state, channel)
     VALUES ($1, 'VENDOR_APPROVED', $2, 'vendor@example.test', '{}', $3, $4)`,
    [seller.id, randomUUID(), state, channel],
  );
  for (const state of ["QUEUED", "SENDING", "SENT", "FAILED", "UNKNOWN"]) await insert(state);
  await expect(insert("INVALID")).rejects.toMatchObject({ code: "23514", constraint: "vendor_notifications_state_check" });
  await expect(insert("QUEUED", "SMS")).rejects.toMatchObject({ code: "23514", constraint: "vendor_notifications_channel_check" });
});

it("supports vendor notification and KYC purge jobs", async () => {
  const { rows } = await ownerQuery('SELECT unnest(enum_range(NULL::commerce."JobType")) AS type');
  expect(rows.map((row) => row.type)).toEqual(expect.arrayContaining(["VENDOR_NOTIFICATION_SEND", "KYC_PURGE"]));
});

it("denies runtime TRUNCATE on all six seller and onboarding tables", async () => {
  const tables = ["sellers", "dispatch_locations", "seller_memberships", "seller_kyc_documents", "step_up_challenges", "vendor_notifications"];
  for (const table of tables) {
    await expect(asRuntime((tx) => tx.$executeRawUnsafe(`TRUNCATE commerce.${table}`)))
      .rejects.toMatchObject(postgresError("42501", table));
  }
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
