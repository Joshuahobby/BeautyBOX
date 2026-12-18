import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as products from "@/app/api/v1/vendor/products/route";
import * as detail from "@/app/api/v1/vendor/products/[productId]/route";
import { POST as intent } from "@/app/api/v1/vendor/media/upload-intents/route";
import { PUT as content } from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import { POST as finalize } from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import { mediaStorage, setAdaptersForTests } from "@/adapters/registry";
import type { MediaStorage } from "@/adapters/storage/types";
import { MODERATION_CHECKS } from "@/modules/catalog/moderation-checks";
import { runDueJobs } from "@/modules/jobs/worker";
import {
  enqueuePublicSyncBatch, MEDIA_BATCH_SIZE, MEDIA_PAGE_BUDGET_MS, setMediaPageBudgetForTests, type MediaSyncScope,
} from "@/modules/media/publication";
import type { StaffIdentity } from "@/modules/staff/identity";
import { decideModeration } from "@/modules/staff/moderation";
import { applyVendorDecision } from "@/modules/staff/vendors";
import { db, transaction } from "@/server/db";
import { key, resetDatabase, seedShop, type Shop } from "./harness";
import { addProductPhotos, approvedVendor, params, setMarketplaceForTests, vendorRequest, vendorStockProduct } from "./vendor-helpers";

// Paginated MEDIA_PUBLIC_SYNC_BATCH (Phase 2 M2c, Task 7): one job per change pages through a scope's
// third-party photos 100 at a time, instead of one job per photo. Also the carried items: removed
// (REJECTED) photos lose their public copy, a Trusted shop's edit brings public copies up to date, and
// moderation approval publishes only after the photos' public copies exist (DR-041). Synthetic data
// only; an in-memory storage fake stands in for the public bucket (no real storage, no network).

type Vendor = Awaited<ReturnType<typeof approvedVendor>>;

let shop: Shop;
let storage: ReturnType<typeof installFakeStorage>;
const ALL_CHECKS = Object.fromEntries(MODERATION_CHECKS.map((check) => [check.id, true]));

/** The public bucket in memory: which keys have a public copy, and how often each key was acted on. */
function installFakeStorage() {
  const real = mediaStorage();
  const state = {
    publicKeys: new Set<string>(),
    calls: new Map<string, number>(),
    down: false,
    /** Storage starts failing after this many more calls. */
    failAfter: Number.POSITIVE_INFINITY,
    onPublish: null as null | ((storageKey: string) => Promise<void>),
    /** Photos whose private source is missing: publishing them always fails, as in SupabaseMediaStorage. */
    missingSource: new Set<string>(),
    /** A slow bucket: each call waits this long. */
    delayMs: 0,
  };
  const touch = async (storageKey: string) => {
    if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (state.down || state.failAfter <= 0) throw new Error("storage unavailable");
    state.failAfter--;
    state.calls.set(storageKey, (state.calls.get(storageKey) ?? 0) + 1);
  };
  const fake: MediaStorage = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
    publish: async (storageKey: string) => {
      await touch(storageKey);
      if (state.missingSource.has(storageKey)) throw new Error("storage_publish_failed: Object not found");
      await state.onPublish?.(storageKey);
      state.publicKeys.add(storageKey);
    },
    unpublish: async (storageKey: string) => {
      await touch(storageKey);
      state.publicKeys.delete(storageKey);
    },
  });
  setAdaptersForTests({ media: fake });
  return state;
}

async function staffIdentity(role: "ADMIN" | "OPERATIONS"): Promise<StaffIdentity> {
  const authUserId = randomUUID();
  const m = await db().staffMember.create({
    data: { authUserId, email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`, displayName: `Test ${role}`, role },
  });
  return { staffId: m.id, authUserId, role: m.role, displayName: m.displayName, email: m.email, roleVersion: m.roleVersion };
}

const batchJobs = () => db().outboxJob.findMany({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH" }, orderBy: { createdAt: "asc" } });
const photoJobs = () => db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC" } });
const productRow = (id: string) => db().product.findUniqueOrThrow({ where: { id }, include: { media: { orderBy: { sortOrder: "asc" } } } });

/** Runs the worker until nothing is due (at most `rounds` times). Returns how many batch-job runs that took. */
async function runUntilIdle(rounds = 30) {
  for (let i = 0; i < rounds; i++) {
    const result = await runDueJobs({ batchSize: 50, maxRuntimeMs: 30_000 });
    if (result.claimed === 0) break;
  }
  return (await batchJobs()).reduce((sum, job) => sum + job.attempts, 0);
}

/** Exactly one job run: one page of a batch. */
const runOneJob = () => runDueJobs({ batchSize: 1, maxRuntimeMs: 30_000 });

const enqueue = (scope: MediaSyncScope) => transaction((tx) => enqueuePublicSyncBatch(tx, scope, "TEST"));

async function suspend(sellerId: string) {
  const seller = await db().seller.findUniqueOrThrow({ where: { id: sellerId } });
  await applyVendorDecision(await staffIdentity("ADMIN"), sellerId, { expectedVersion: seller.version, decision: "SUSPEND", reason: "Counterfeit complaint." }, key(), null);
}

/** A seller's approved, published product with `count` approved photos that all have a public copy. */
async function publicPhotos(vendor: Vendor, count: number) {
  const { productId } = await vendorStockProduct(vendor, 3);
  const photos = await addProductPhotos(productId, count);
  for (const p of photos) storage.publicKeys.add(p.storageKey);
  return { productId, photos };
}

async function upload(vendor: Vendor) {
  const png = await sharp({ create: { width: 900, height: 900, channels: 3, background: "pink" } }).png().toBuffer();
  const req = (method: string, body?: unknown) => vendorRequest(vendor.session, method, "/api/v1/vendor/media", body);
  const started = await intent(req("POST", { purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: png.length }), params({}));
  const { uploadId } = (await started.json()) as { uploadId: string };
  expect((await content(req("PUT", png), params({ uploadId }))).status).toBe(200);
  expect((await finalize(req("POST", { alt: "Cream" }), params({ uploadId }))).status).toBe(200);
  return uploadId;
}

async function submitProduct(vendor: Vendor, photoUploadIds: string[]) {
  const categoryId = (await db().category.findUniqueOrThrow({ where: { slug: "makeup" } })).id;
  const body = { title: "Crème Éclat", brand: "Test", categoryId, description: "A gentle test cream.", photoUploadIds, priceRwf: 15000, stock: 3 };
  const response = await products.POST(vendorRequest(vendor.session, "POST", "/api/v1/vendor/products", body), params({}));
  expect(response.status).toBe(201);
  return ((await response.json()) as { productId: string }).productId;
}

const vendorPatch = async (vendor: Vendor, productId: string, body: unknown) => {
  const response = await detail.PATCH(vendorRequest(vendor.session, "PATCH", `/api/v1/vendor/products/${productId}`, body), params({ productId }));
  expect(response.status).toBe(200);
  return response.json();
};

async function approve(productId: string) {
  const version = (await productRow(productId)).version;
  return decideModeration(await staffIdentity("OPERATIONS"), productId, { expectedVersion: version, decision: "APPROVE", checks: ALL_CHECKS }, key(), null);
}

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  storage = installFakeStorage();
});
afterEach(() => {
  setAdaptersForTests({});
  setMediaPageBudgetForTests(null);
});

describe("paginated public photo sync", () => {
  it("suspending a seller with 1,000 approved photos enqueues one batch job, not 1,000", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    await publicPhotos(vendor, 1000);
    await suspend(vendor.sellerId);
    expect(await batchJobs()).toMatchObject([{ entityId: vendor.sellerId, payload: { scope: { kind: "SELLER", sellerId: vendor.sellerId }, afterMediaId: null } }]);
    expect(await photoJobs()).toBe(0);
    // Only the first 50 are withdrawn inside the request; the batch job does the rest.
    expect(storage.publicKeys.size).toBe(950);
  });

  it("the batch removes every public copy in at most 10 job runs", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    await publicPhotos(vendor, 1000);
    await suspend(vendor.sellerId);
    const runs = await runUntilIdle();
    expect(storage.publicKeys.size).toBe(0);
    expect(runs).toBeLessThanOrEqual(10);
    const jobs = await batchJobs();
    expect(jobs.every((job) => job.state === "SUCCEEDED")).toBe(true);
    expect(jobs).toHaveLength(1000 / MEDIA_BATCH_SIZE);
  });

  it("a storage outage retries the same page and loses nothing", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    const { photos } = await publicPhotos(vendor, 250);
    await db().seller.update({ where: { id: vendor.sellerId }, data: { status: "SUSPENDED", isPaused: true } });
    await enqueue({ kind: "SELLER", sellerId: vendor.sellerId });
    // The first page finishes; storage fails part-way through the second.
    storage.failAfter = MEDIA_BATCH_SIZE + 30;
    await runOneJob();
    await runOneJob();
    const [first, second] = await batchJobs();
    expect(first).toMatchObject({ state: "SUCCEEDED" });
    expect(second).toMatchObject({ state: "RETRY_DUE", lastErrorCode: "STORAGE_UNAVAILABLE", payload: { afterMediaId: photos[MEDIA_BATCH_SIZE - 1]!.id } });
    expect(storage.publicKeys.size).toBeGreaterThan(0);

    storage.failAfter = Number.POSITIVE_INFINITY;
    await db().outboxJob.updateMany({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", state: "RETRY_DUE" }, data: { dueAt: new Date(Date.now() - 1000) } });
    await runUntilIdle();
    expect(storage.publicKeys.size).toBe(0);
    const jobs = await batchJobs();
    expect(jobs).toHaveLength(3);
    expect(jobs.every((job) => job.state === "SUCCEEDED")).toBe(true);
    expect(jobs[1]!.id).toBe(second!.id); // the same page, retried
    for (const p of photos) expect(storage.calls.get(p.storageKey), p.id).toBeGreaterThanOrEqual(1);
  });

  it("pages never skip or repeat a photo when photos are added during the run", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    const { productId, photos } = await publicPhotos(vendor, 250);
    await db().seller.update({ where: { id: vendor.sellerId }, data: { status: "SUSPENDED", isPaused: true } });
    await enqueue({ kind: "SELLER", sellerId: vendor.sellerId });
    await runOneJob();
    const cursor = photos[MEDIA_BATCH_SIZE - 1]!.id;
    expect([...storage.calls.keys()].sort()).toEqual(photos.slice(0, MEDIA_BATCH_SIZE).map((p) => p.storageKey).sort());

    // New photos land on both sides of the cursor while the run is in progress.
    const added = await addProductPhotos(productId, 60);
    await runUntilIdle();
    for (const p of photos) expect(storage.calls.get(p.storageKey), p.id).toBe(1);
    for (const p of added) expect(storage.calls.get(p.storageKey) ?? 0, p.id).toBe(p.id > cursor ? 1 : 0);
    expect(added.some((p) => p.id < cursor) && added.some((p) => p.id > cursor)).toBe(true);
    expect(storage.publicKeys.size).toBe(0);
  });

  it("first-party photos are never touched by a SELLER batch for a third-party seller", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    const { photos } = await publicPhotos(vendor, 3);
    const firstPartyProduct = (await db().variant.findUniqueOrThrow({ where: { id: shop.cleanser.id } })).productId;
    const [firstParty] = await addProductPhotos(firstPartyProduct, 1);
    storage.publicKeys.add(firstParty!.storageKey);
    await db().seller.update({ where: { id: vendor.sellerId }, data: { status: "SUSPENDED", isPaused: true } });
    await enqueue({ kind: "SELLER", sellerId: vendor.sellerId });
    // The marketplace switch touches third-party photos only, too.
    await enqueue({ kind: "MARKETPLACE" });
    await runUntilIdle();
    expect(storage.calls.has(firstParty!.storageKey)).toBe(false);
    expect(storage.publicKeys.has(firstParty!.storageKey)).toBe(true);
    // Positive control: the third-party photos in the same run were withdrawn.
    for (const p of photos) expect(storage.calls.get(p.storageKey), p.id).toBe(2);
    expect(storage.publicKeys.size).toBe(1);
  });

  it("the marketplace switch makes every eligible third-party photo public in pages", async () => {
    const vendor = await approvedVendor();
    const { photos } = await publicPhotos(vendor, 120);
    storage.publicKeys.clear();
    await setMarketplaceForTests(true);
    await enqueue({ kind: "MARKETPLACE" });
    expect(await runUntilIdle()).toBe(2);
    for (const p of photos) expect(storage.publicKeys.has(p.storageKey), p.id).toBe(true);
  });
});

describe("bounded pages (fix round 1)", () => {
  it("a page stops at its time budget and the next page carries on, with no photo skipped or repeated", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    const { photos } = await publicPhotos(vendor, 60);
    await db().seller.update({ where: { id: vendor.sellerId }, data: { status: "SUSPENDED", isPaused: true } });
    await enqueue({ kind: "SELLER", sellerId: vendor.sellerId });
    setMediaPageBudgetForTests(300);
    storage.delayMs = 30;
    await runOneJob();
    const done = photos.filter((p) => storage.calls.has(p.storageKey));
    expect(done.length).toBeGreaterThan(0);
    expect(done.length).toBeLessThan(photos.length);
    // In id order, and the next page starts after the last photo this one finished.
    expect(done).toEqual(photos.slice(0, done.length));
    const [first, next] = await batchJobs();
    expect(first).toMatchObject({ state: "SUCCEEDED" });
    expect(next).toMatchObject({ state: "READY", payload: { afterMediaId: done.at(-1)!.id } });
    storage.delayMs = 0;
    await runUntilIdle();
    for (const p of photos) expect(storage.calls.get(p.storageKey), p.id).toBe(1);
    expect(storage.publicKeys.size).toBe(0);
  });

  it("runs too short for a page (the payment routes' after-response runs) never claim a batch page", async () => {
    const vendor = await approvedVendor();
    await publicPhotos(vendor, 3);
    await enqueue({ kind: "SELLER", sellerId: vendor.sellerId });
    // The pawaPay callback and checkout payment routes run 5 jobs within 10 seconds.
    expect(await runDueJobs({ batchSize: 5, maxRuntimeMs: 10_000 })).toMatchObject({ claimed: 0 });
    expect(await batchJobs()).toMatchObject([{ state: "READY", attempts: 0 }]);
    expect(MEDIA_PAGE_BUDGET_MS).toBeLessThanOrEqual(10_000);
    // The scheduler's run (40 seconds) and the local worker (15 seconds) do.
    expect(await runDueJobs({ batchSize: 20, maxRuntimeMs: 15_000 })).toMatchObject({ claimed: 1, completed: 1 });
  });

  it("one photo with a missing source does not stop the rest of a SELLER batch, and gets its own job", async () => {
    const vendor = await approvedVendor();
    const { photos } = await publicPhotos(vendor, 30);
    storage.publicKeys.clear();
    const broken = photos[12]!;
    storage.missingSource.add(broken.storageKey);
    await setMarketplaceForTests(true);
    await enqueue({ kind: "SELLER", sellerId: vendor.sellerId });
    await runOneJob();
    expect(await batchJobs()).toMatchObject([{ state: "SUCCEEDED" }]);
    for (const p of photos) expect(storage.publicKeys.has(p.storageKey), p.id).toBe(p.id !== broken.id);
    expect(await db().outboxJob.findMany({ where: { type: "MEDIA_PUBLIC_SYNC" }, select: { entityId: true, payload: true } }))
      .toEqual([{ entityId: broken.id, payload: { storageKey: broken.storageKey } }]);
  });
});

describe("carried from earlier tasks", () => {
  it("a removed photo's public copy is gone after the PRODUCT batch runs", async () => {
    // Seeded straight in, so nothing but the batch can withdraw them (no sync right after a commit, no per-photo job).
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    const { productId, photos: shown } = await publicPhotos(vendor, 2);
    const removed = await addProductPhotos(productId, 3, "REJECTED");
    for (const p of removed) storage.publicKeys.add(p.storageKey);
    await enqueue({ kind: "PRODUCT", productId });
    await runUntilIdle();
    expect(await photoJobs()).toBe(0);
    for (const p of removed) expect(storage.publicKeys.has(p.storageKey), p.id).toBe(false);
    // Positive control: the product's approved photos keep their copies.
    for (const p of shown) expect(storage.publicKeys.has(p.storageKey), p.id).toBe(true);
  });

  it("a seller's photo removal on an approved product withdraws the removed copy", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    const kept = await upload(vendor);
    const removed = await upload(vendor);
    const productId = await submitProduct(vendor, [kept, removed]);
    await approve(productId);
    const before = await productRow(productId);
    expect(before).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED" });
    const [keptKey, removedKey] = before.media.map((m) => m.storageKey);
    expect(storage.publicKeys.has(removedKey!)).toBe(true);

    await vendorPatch(vendor, productId, { expectedVersion: before.version, photoUploadIds: [kept] });
    expect((await db().productMedia.findUniqueOrThrow({ where: { storageKey: removedKey! } })).reviewState).toBe("REJECTED");
    await runUntilIdle();
    expect(storage.publicKeys.has(removedKey!)).toBe(false);
    // Positive control: the edit sent the product back to review, so the kept photo is withdrawn too.
    expect(storage.publicKeys.has(keptKey!)).toBe(false);
  });

  it("a trusted shop's edit to an approved product queues the product batch and brings its public copies up to date", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    await db().seller.update({ where: { id: vendor.sellerId }, data: { trustedAutoPublish: true } });
    const old = await upload(vendor);
    const productId = await submitProduct(vendor, [old]);
    const before = await productRow(productId);
    expect(before).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED" });
    const oldKey = before.media[0]!.storageKey;
    expect(storage.publicKeys.has(oldKey)).toBe(true);
    const queued = (await batchJobs()).length;

    const added = await upload(vendor);
    expect(await vendorPatch(vendor, productId, { expectedVersion: before.version, photoUploadIds: [added] })).toEqual({ moderationState: "APPROVED", reReview: false });
    const after = await productRow(productId);
    expect(after).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED" });
    const addedKey = after.media.find((m) => m.reviewState === "APPROVED")!.storageKey;
    expect(await batchJobs()).toHaveLength(queued + 1);
    expect((await batchJobs()).at(-1)).toMatchObject({ entityId: productId, payload: { scope: { kind: "PRODUCT", productId } } });
    // Applied right after the commit, before the job runs.
    expect(storage.publicKeys.has(addedKey)).toBe(true);
    expect(storage.publicKeys.has(oldKey)).toBe(false);
    await runUntilIdle();
    expect(storage.publicKeys.has(addedKey)).toBe(true);
    expect(storage.publicKeys.has(oldKey)).toBe(false);
  });
});

describe("approval publishes after the photos are public (DR-041)", () => {
  /** Records, at each publish call, whether the photo's product was already published. */
  function watchPublishOrder() {
    const seen: string[] = [];
    storage.onPublish = async (storageKey) => {
      const media = await db().productMedia.findUnique({ where: { storageKey }, select: { product: { select: { publishState: true } } } });
      if (media) seen.push(media.product.publishState);
    };
    return seen;
  }

  it("a staff approval makes the photos public before the product is published", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    const productId = await submitProduct(vendor, [await upload(vendor)]);
    const seen = watchPublishOrder();
    const view = await approve(productId);
    expect(view.product).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED" });
    expect(seen[0]).toBe("DRAFT");
    expect(storage.publicKeys.has((await productRow(productId)).media[0]!.storageKey)).toBe(true);
  });

  it("a trusted shop's submission makes the photos public before the product is published", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    await db().seller.update({ where: { id: vendor.sellerId }, data: { trustedAutoPublish: true } });
    const photo = await upload(vendor);
    const seen = watchPublishOrder();
    const productId = await submitProduct(vendor, [photo]);
    expect(await productRow(productId)).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED" });
    expect(seen[0]).toBe("DRAFT");
  });

  it("with storage down, an approved product stays a draft until its photos are public, then the batch publishes it", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    const productId = await submitProduct(vendor, [await upload(vendor)]);
    storage.down = true;
    const view = await approve(productId);
    expect(view.product).toMatchObject({ moderationState: "APPROVED", publishState: "DRAFT" });
    const photoKey = (await productRow(productId)).media[0]!.storageKey;
    expect(storage.publicKeys.has(photoKey)).toBe(false);

    storage.down = false;
    await db().outboxJob.updateMany({ where: { state: "RETRY_DUE" }, data: { dueAt: new Date(Date.now() - 1000) } });
    await runUntilIdle();
    expect(storage.publicKeys.has(photoKey)).toBe(true);
    expect(await productRow(productId)).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED", publishedAt: expect.any(Date) });
    expect(await db().auditEvent.count({ where: { entityId: productId, action: "PRODUCT_PUBLISHED", actorType: "SYSTEM" } })).toBe(1);
  });

  it("the batch does not publish a product whose approval was overtaken by a later change", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    const productId = await submitProduct(vendor, [await upload(vendor)]);
    storage.down = true;
    await approve(productId);
    const approved = await productRow(productId);
    // Staff send it back before storage recovers.
    await decideModeration(await staffIdentity("OPERATIONS"), productId, { expectedVersion: approved.version, decision: "REJECT", checks: {}, note: "Show the label." }, key(), null);
    storage.down = false;
    await db().outboxJob.updateMany({ where: { state: "RETRY_DUE" }, data: { dueAt: new Date(Date.now() - 1000) } });
    await runUntilIdle();
    expect(await productRow(productId)).toMatchObject({ moderationState: "REJECTED", publishState: "DRAFT" });
    expect(storage.publicKeys.has(approved.media[0]!.storageKey)).toBe(false);
  });

  it("the batch does not publish an approved draft that can no longer be published (stock gone)", async () => {
    await setMarketplaceForTests(true);
    const vendor = await approvedVendor();
    const productId = await submitProduct(vendor, [await upload(vendor)]);
    storage.down = true;
    expect((await approve(productId)).product).toMatchObject({ moderationState: "APPROVED", publishState: "DRAFT" });
    // The stock runs out while storage is down: this does not change the product's version.
    const version = (await productRow(productId)).version;
    await db().inventoryLot.updateMany({ where: { variant: { productId } }, data: { quantityOnHand: 0 } });
    storage.down = false;
    await db().outboxJob.updateMany({ where: { state: "RETRY_DUE" }, data: { dueAt: new Date(Date.now() - 1000) } });
    await runUntilIdle();
    expect(await productRow(productId)).toMatchObject({ moderationState: "APPROVED", publishState: "DRAFT", version });
    expect(await db().auditEvent.count({ where: { entityId: productId, action: "PRODUCT_PUBLISHED" } })).toBe(0);
    expect(await batchJobs()).toMatchObject([{ state: "SUCCEEDED" }]);
  });
});
