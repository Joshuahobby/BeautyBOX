import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as products from "@/app/api/v1/vendor/products/route";
import * as detail from "@/app/api/v1/vendor/products/[productId]/route";
import * as drafts from "@/app/api/v1/vendor/products/drafts/route";
import { POST as intent } from "@/app/api/v1/vendor/media/upload-intents/route";
import { PUT as content } from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import { POST as finalize } from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import { GET as media } from "@/app/media/[...key]/route";
import * as form from "@/lib/vendor-product-form";
import { db } from "@/server/db";
import { resetDatabase, seedShop } from "./harness";
import { approvedVendor, params, vendorRequest } from "./vendor-helpers";

let owner: Awaited<ReturnType<typeof approvedVendor>>;
let categoryId: string;
let photo: string;
const path = "/api/v1/vendor/products";
const request = (method: string, body?: unknown, key?: string) => vendorRequest(owner.session, method, path, body, key);
const input = () => ({ title: "Crème Éclat", brand: "Test", categoryId, description: "Test cream", photoUploadIds: [photo], priceRwf: 15000, stock: 3 });
const submit = (body: unknown, key?: string) => products.POST(request("POST", body, key), params({}));
const patch = (productId: string, body: unknown, key?: string) => detail.PATCH(request("PATCH", body, key), params({ productId }));
const save = (expectedVersion: number | null, payload: unknown) =>
  drafts.PUT(request("PUT", { expectedVersion, payload }), params({}));

async function upload() {
  const png = await sharp({ create: { width: 1800, height: 900, channels: 3, background: "pink" } }).png().toBuffer();
  const response = await intent(request("POST", { purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: png.length }), params({}));
  expect(response.status).toBe(200);
  const { uploadId } = await response.json() as { uploadId: string };
  expect((await content(request("PUT", png), params({ uploadId }))).status).toBe(200);
  const done = await finalize(request("POST", { alt: "Cream" }), params({ uploadId }));
  expect(await done.json()).toMatchObject({ state: "FINALIZED", width: 1200, height: 600, url: expect.stringContaining(uploadId) });
  return uploadId;
}

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  categoryId = (await db().category.findUniqueOrThrow({ where: { slug: "makeup" } })).id;
  owner = await approvedVendor();
  photo = await upload();
});
afterEach(() => vi.restoreAllMocks());

it("submits a product with variants, photos and stock as PENDING_REVIEW", async () => {
  const cover = await upload();
  const { priceRwf, stock, ...base } = input();
  const body = { ...base, photoUploadIds: [cover, photo], optionLabel: "Shade",
    variants: [{ name: "Pink", priceRwf, stock }, { name: "Red", priceRwf: 20000, stock: 0 }] };
  const key = randomUUID();
  const result = await submit(body, key);
  expect(result.status).toBe(201);
  const receipt = await result.json();
  expect(receipt.moderationState).toBe("PENDING_REVIEW");
  expect(await (await submit(body, key)).json()).toEqual(receipt);
  const p = await db().product.findUniqueOrThrow({ where: { id: receipt.productId }, include: {
    variants: { orderBy: { sortOrder: "asc" }, include: { lots: { include: { movements: true } } } }, media: { orderBy: { sortOrder: "asc" } },
  } });
  expect(p).toMatchObject({ sellerId: owner.sellerId, createdByMembershipId: owner.membershipId, moderationSubmittedAt: expect.any(Date),
    moderationState: "PENDING_REVIEW", publishState: "DRAFT", dataOrigin: "VERIFIED", slug: expect.stringMatching(/^creme-eclat-[a-z0-9]{4}$/) });
  expect(p.media.map(m => m.storageKey)).toEqual([cover, photo].map(id => "products/" + id + ".webp"));
  expect(p.variants).toHaveLength(2);
  for (const [i, variant] of p.variants.entries()) {
    const quantity = body.variants[i]!.stock;
    expect(variant.lots).toMatchObject([{ isVendorManaged: true, locationId: owner.locationId, supplierId: null, quantityOnHand: quantity,
      movements: [{ actorType: "VENDOR", actorId: owner.membershipId, type: "RECEIPT", reason: "Seller stock update", onHandDelta: quantity }] }]);
  }
  expect(await (await products.GET(request("GET"), params({}))).json()).toMatchObject({ items: [{ id: p.id }], commissionBps: 1000 });
  await db().seller.update({ where: { id: owner.sellerId }, data: { commissionBpsOverride: 0 } });
  expect(await (await products.GET(request("GET"), params({}))).json()).toMatchObject({ commissionBps: 0 });
  const other = await approvedVendor();
  expect((await detail.GET(vendorRequest(other.session, "GET", path), params({ productId: p.id }))).status).toBe(404);
  expect((await submit(input())).status).toBe(409);
});

it.each(["DRAFT", "PENDING_APPROVAL"] as const)("refuses a %s seller", async status => {
  await db().seller.update({ where: { id: owner.sellerId }, data: { status, isActive: false } });
  expect((await submit(input())).status).toBe(403);
  expect((await intent(request("POST", { purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: 100 }), params({}))).status).toBe(403);
});

it("refuses photos owned by another seller", async () => {
  owner = await approvedVendor();
  expect((await submit(input())).status).toBe(404);
  expect((await save(null, input())).status).toBe(404);
  expect(await db().product.count({ where: { sellerId: owner.sellerId } })).toBe(0);
});

it("refuses sellerId or moderationState in the body (422)", async () => {
  for (const field of ["sellerId", "moderationState", "trustedAutoPublish", "isVendorManaged", "supplierId"]) {
    expect((await submit({ ...input(), [field]: true })).status).toBe(422);
    expect((await save(null, { [field]: true })).status).toBe(422);
  }
  expect((await submit({ ...input(), photoUploadIds: [photo, photo] })).status).toBe(422);
});

it("retries a clashing automatic link", async () => {
  const link = vi.spyOn(form, "productLinkFrom").mockReturnValueOnce("test-cleanser");
  expect((await submit(input())).status).toBe(201);
  expect(link).toHaveBeenCalledTimes(2);
});

it("retries a clashing code without leaving an extra product", async () => {
  const code = vi.spyOn(form, "productCodeFrom").mockReturnValueOnce("T-CLEANSER");
  expect((await submit(input())).status).toBe(201);
  expect(code).toHaveBeenCalledTimes(2);
  expect(await db().product.count({ where: { sellerId: owner.sellerId } })).toBe(1);
});

async function publish() {
  const { productId } = await (await submit(input())).json();
  return db().product.update({ where: { id: productId }, data: { moderationState: "APPROVED", publishState: "PUBLISHED", publishedAt: new Date() }, include: { variants: true } });
}

it("a text edit on an approved product returns it to review and unpublishes it", async () => {
  const p = await publish();
  const key = randomUUID();
  const body = { expectedVersion: p.version, title: "New name" };
  for (let i = 0; i < 2; i++) expect(await (await patch(p.id, body, key)).json()).toEqual({ moderationState: "PENDING_REVIEW", reReview: true });
  expect(await db().product.findUnique({ where: { id: p.id } })).toMatchObject({ title: body.title, publishState: "DRAFT", publishedAt: null, moderationState: "PENDING_REVIEW" });
  expect(await db().outboxJob.findMany({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH" } })).toMatchObject([
    { payload: { scope: { kind: "PRODUCT", productId: p.id }, afterMediaId: null } },
  ]);
  expect((await patch(p.id, body)).status).toBe(409);
});

it("a price edit stays live", async () => {
  const p = await publish();
  const id = p.variants[0]!.id;
  const foreign = await db().variant.findUniqueOrThrow({ where: { sku: "T-CLEANSER" } });
  expect((await patch(p.id, { expectedVersion: p.version, variants: [{ id: foreign.id, priceRwf: 1 }] })).status).toBe(404);
  expect((await db().variant.findUniqueOrThrow({ where: { id: foreign.id } })).priceRwf).toBe(foreign.priceRwf);
  expect(await (await patch(p.id, { expectedVersion: p.version, variants: [{ id, priceRwf: 9000 }] })).json()).toEqual({ moderationState: "APPROVED", reReview: false });
  expect(await db().variant.findUnique({ where: { id } })).toMatchObject({ priceRwf: 9000n, priceVersion: 2 });
  expect(await (await detail.GET(request("GET"), params({ productId: p.id }))).json()).toMatchObject({ publishState: "PUBLISHED", variants: [{ priceRwf: 9000 }] });
  expect(await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH" } })).toBe(0);
});

it("the owner can preview an unpublished photo and an anonymous request cannot", async () => {
  const key = ["products", photo + ".webp"];
  const read = (session: string | null) => media(vendorRequest(session, "GET", "/media/" + key.join("/")), params({ key }));
  const preview = await read(owner.session);
  expect(preview.status).toBe(200);
  expect(preview.headers.get("cache-control")).toBe("private, no-store");
  expect(await sharp(Buffer.from(await preview.arrayBuffer())).metadata()).toMatchObject({ format: "webp", width: 1200 });
  expect((await submit(input())).status).toBe(201);
  expect((await read(owner.session)).status).toBe(200);
  expect((await read(null)).status).toBe(404);
  expect((await read((await approvedVendor()).session)).status).toBe(404);
});

it("a saved draft survives and a stale version is 409", async () => {
  const attempts = await Promise.all([save(null, input()), save(null, input())]);
  expect(attempts.map(r => r.status).sort()).toEqual([200, 409]);
  const draft = await (await drafts.GET(request("GET"), params({}))).json();
  expect(draft).toMatchObject({ payload: input(), version: 1 });
  expect((await save(1, input())).status).toBe(200);
  expect((await save(1, input())).status).toBe(409);
  expect((await submit({ ...input(), draftId: draft.id, expectedVersion: 1 })).status).toBe(409);
  expect((await submit({ ...input(), draftId: draft.id, expectedVersion: 2 })).status).toBe(201);
  expect(await (await drafts.GET(request("GET"), params({}))).json()).toBeNull();
  const next = await save(null, { title: "Another product" });
  expect((await next.json()).version).toBeGreaterThan(2);
  expect((await save(1, { title: "Old tab" })).status).toBe(409);
});

it("accepts a draft above 16 KiB and refuses a payload over the database limit", async () => {
  const saved = await save(null, { description: "é".repeat(10000) });
  expect(saved.status).toBe(200);
  expect((await save(1, { description: "日".repeat(12000) })).status).toBe(422);
  expect((await save(1, { title: "bad\u0000text" })).status).toBe(422);
});

it("rolls back the draft and product together when opening stock cannot be recorded", async () => {
  const draft = await (await save(null, input())).json();
  const key = randomUUID();
  const body = { ...input(), draftId: draft.id, expectedVersion: draft.version };
  const where = { id: owner.locationId };
  await db().dispatchLocation.update({ where, data: { isActive: false } });
  expect((await submit(body, key)).status).toBe(409);
  expect(await db().product.count({ where: { sellerId: owner.sellerId } })).toBe(0);
  expect(await db().vendorProductDraft.findUnique({ where: { id: draft.id } })).toMatchObject({ submittedAt: null });
  await db().dispatchLocation.update({ where, data: { isActive: true } });
  expect((await submit(body, key)).status).toBe(201);
});
