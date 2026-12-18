import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { kycStorage, mediaStorage, setAdaptersForTests } from "@/adapters/registry";
import type { MediaStorage } from "@/adapters/storage/types";
import * as productsRoute from "@/app/api/v1/vendor/products/route";
import * as productRoute from "@/app/api/v1/vendor/products/[productId]/route";
import * as stockRoute from "@/app/api/v1/vendor/products/[productId]/stock/route";
import * as draftsRoute from "@/app/api/v1/vendor/products/drafts/route";
import * as offersRoute from "@/app/api/v1/vendor/promotions/offers/route";
import * as endOfferRoute from "@/app/api/v1/vendor/promotions/offers/[offerId]/end/route";
import * as bundlesRoute from "@/app/api/v1/vendor/promotions/bundles/route";
import * as endBundleRoute from "@/app/api/v1/vendor/promotions/bundles/[bundleId]/end/route";
import * as stepUpRoute from "@/app/api/v1/vendor/step-up/route";
import * as mediaIntents from "@/app/api/v1/vendor/media/upload-intents/route";
import * as mediaContent from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import * as mediaFinalize from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import * as mediaRoute from "@/app/media/[...key]/route";
import * as moderationQueue from "@/app/api/v1/staff/moderation/route";
import * as moderationItem from "@/app/api/v1/staff/moderation/[productId]/route";
import * as moderationDecision from "@/app/api/v1/staff/moderation/[productId]/decision/route";
import * as staffIntents from "@/app/api/v1/staff/media/upload-intents/route";
import * as staffContent from "@/app/api/v1/staff/media/[uploadId]/content/route";
import * as staffFinalize from "@/app/api/v1/staff/media/[uploadId]/finalize/route";
import * as staffProduct from "@/app/api/v1/staff/products/[productId]/route";
import * as staffVendor from "@/app/api/v1/staff/vendors/[sellerId]/route";
import * as staffSettings from "@/app/api/v1/staff/settings/route";
import { kycPageBytes } from "@/modules/staff/vendors";
import { now } from "@/modules/shared/clock";
import { db } from "@/server/db";
import { resetDatabase, seedShop } from "./harness";
import {
  approvedVendor, call, kyc, png, signUp, staffIdentity, submitVendorProduct, uploadVendorPhoto, vendorStockProduct, type CallOptions,
} from "./vendor-helpers";

// Phase 2 M2c two-tenant IDOR suite (Task 9, Review Focus 3). Shop A and shop B are approved pilot
// sellers. Every new seller route is called through the real Next handler with shop B's session and
// shop A's ids in the path, the query and the body, for reads and writes. Each refusal must look
// exactly like a missing id (404), and nothing of shop A's may change. Fields a seller never sets
// are refused by the schema (422) before anything is read or written.

type Shop = Awaited<ReturnType<typeof approvedVendor>>;
type Fixtures = {
  shop: Shop;
  /** Submitted through the seller route: waiting for review, one private photo, 3 in stock. */
  pending: { productId: string; variantId: string; photoKey: string; version: number };
  /** Approved with vendor stock, for offers and bundles. */
  approved: { productId: string; variantId: string };
  second: { productId: string; variantId: string };
  /** A finished photo kept in the open composer draft, attached to no product yet. */
  loosePhoto: string;
  /** A photo upload whose bytes never arrived. */
  openUpload: string;
  draft: { id: string; version: number };
  offerId: string;
  bundleId: string;
};

let A: Fixtures;
let B: Fixtures;

const dates = () => ({ startsAt: now().toISOString(), endsAt: new Date(+now() + 86_400_000).toISOString() });
/** Finalization stores a product photo at products/<upload id>.webp. */
const uploadOf = (storageKey: string) => storageKey.slice("products/".length, -".webp".length);
const refusal = (response: { status: number; body: Record<string, unknown> | null }) =>
  ({ status: response.status, code: response.body?.code, message: response.body?.message });

async function openPhotoUpload(shop: Shop) {
  const intent = await call(mediaIntents.POST, "POST", "/vendor/media/upload-intents", {
    vendor: shop.session, body: { purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: 5000 },
  });
  expect(intent.status).toBe(200);
  return intent.body.uploadId as string;
}

async function fixtures(): Promise<Fixtures> {
  const shop = await approvedVendor();
  const productId = await submitVendorProduct(shop, [await uploadVendorPhoto(shop)], { title: "Synthetic pending cream" });
  const product = await db().product.findUniqueOrThrow({ where: { id: productId }, include: { variants: true, media: true } });
  const approved = await vendorStockProduct(shop, 5);
  const second = await vendorStockProduct(shop, 5);
  const loosePhoto = await uploadVendorPhoto(shop);
  const openUpload = await openPhotoUpload(shop);
  const saved = await call(draftsRoute.PUT, "PUT", "/vendor/products/drafts", {
    vendor: shop.session, body: { expectedVersion: null, payload: { title: "Synthetic draft", photoUploadIds: [loosePhoto] } },
  });
  expect(saved.status).toBe(200);
  const offer = await call(offersRoute.POST, "POST", "/vendor/promotions/offers", {
    vendor: shop.session, body: { productId: approved.productId, percentOff: 10, ...dates() },
  });
  expect(offer.status).toBe(201);
  const bundle = await call(bundlesRoute.POST, "POST", "/vendor/promotions/bundles", {
    vendor: shop.session, body: { name: "Synthetic pair", productIds: [approved.productId, second.productId], percentOff: 10, ...dates() },
  });
  expect(bundle.status).toBe(201);
  return {
    shop,
    pending: { productId, variantId: product.variants[0]!.id, photoKey: product.media[0]!.storageKey, version: product.version },
    approved, second, loosePhoto, openUpload,
    draft: saved.body as { id: string; version: number },
    offerId: offer.body.id as string, bundleId: bundle.body.id as string,
  };
}

/** Everything a shop owns that a seller route can read or change. */
async function snapshot(sellerId: string) {
  const lots = { where: { variant: { product: { sellerId } } } };
  return {
    products: await db().product.findMany({
      where: { sellerId }, orderBy: { id: "asc" },
      include: { variants: { orderBy: { id: "asc" }, include: { lots: { orderBy: { id: "asc" } } } }, media: { orderBy: { id: "asc" } } },
    }),
    movements: await db().inventoryMovement.count({ where: { lot: lots.where } }),
    offers: await db().offer.findMany({ where: { product: { sellerId } }, orderBy: { id: "asc" } }),
    bundles: await db().bundle.findMany({ where: { sellerId }, orderBy: { id: "asc" }, include: { items: { orderBy: { position: "asc" } } } }),
    drafts: await db().vendorProductDraft.findMany({ where: { sellerId }, orderBy: { id: "asc" } }),
    uploads: await db().mediaUpload.findMany({ where: { sellerId }, orderBy: { id: "asc" } }),
    challenges: await db().stepUpChallenge.findMany({ where: { sellerId }, orderBy: { id: "asc" } }),
    notifications: await db().vendorNotification.count({ where: { sellerId } }),
  };
}

/** Shop B's attempt and the same attempt with an id that does not exist must be indistinguishable. */
async function expectMissing(label: string, attempt: () => ReturnType<typeof call>, control: () => ReturnType<typeof call>) {
  const [tried, absent] = [await attempt(), await control()];
  expect(tried.status, label).toBe(404);
  expect(refusal(tried), `${label} must not tell a real id from a missing one`).toEqual(refusal(absent));
  expect(tried.bytes.toString(), label).not.toMatch(/Synthetic pending cream|Synthetic draft|Synthetic pair/);
}

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
  A = await fixtures();
  B = await fixtures();
});
afterEach(() => setAdaptersForTests({}));

describe("shop B against shop A's ids", () => {
  it("by path: reads and writes of A's product, stock, offer, bundle and photo uploads are 404 and change nothing", async () => {
    const b = B.shop.session;
    const before = await snapshot(A.shop.sellerId);
    const missing = randomUUID();
    const product = (productId: string) => ({ params: { productId } });
    const edit = { expectedVersion: A.pending.version, title: "Taken over" };

    await expectMissing("read product",
      () => call(productRoute.GET, "GET", `/vendor/products/${A.pending.productId}`, { vendor: b, ...product(A.pending.productId) }),
      () => call(productRoute.GET, "GET", `/vendor/products/${missing}`, { vendor: b, ...product(missing) }));
    await expectMissing("edit product",
      () => call(productRoute.PATCH, "PATCH", `/vendor/products/${A.pending.productId}`, { vendor: b, ...product(A.pending.productId), body: edit }),
      () => call(productRoute.PATCH, "PATCH", `/vendor/products/${missing}`, { vendor: b, ...product(missing), body: edit }));
    await expectMissing("change stock",
      () => call(stockRoute.POST, "POST", `/vendor/products/${A.approved.productId}/stock`, {
        vendor: b, ...product(A.approved.productId), body: { variantId: A.approved.variantId, expectedVersion: 1, delta: 5 } }),
      () => call(stockRoute.POST, "POST", `/vendor/products/${missing}/stock`, {
        vendor: b, ...product(missing), body: { variantId: randomUUID(), expectedVersion: 1, delta: 5 } }));
    // Shop A's product and option named in the path, with shop A's own variant: still not B's.
    await expectMissing("lower stock",
      () => call(stockRoute.POST, "POST", `/vendor/products/${A.pending.productId}/stock`, {
        vendor: b, ...product(A.pending.productId), body: { variantId: A.pending.variantId, expectedVersion: 1, delta: -3 } }),
      () => call(stockRoute.POST, "POST", `/vendor/products/${missing}/stock`, {
        vendor: b, ...product(missing), body: { variantId: randomUUID(), expectedVersion: 1, delta: -3 } }));
    await expectMissing("end offer",
      () => call(endOfferRoute.POST, "POST", `/vendor/promotions/offers/${A.offerId}/end`, { vendor: b, params: { offerId: A.offerId }, body: {} }),
      () => call(endOfferRoute.POST, "POST", `/vendor/promotions/offers/${missing}/end`, { vendor: b, params: { offerId: missing }, body: {} }));
    await expectMissing("end bundle",
      () => call(endBundleRoute.POST, "POST", `/vendor/promotions/bundles/${A.bundleId}/end`, { vendor: b, params: { bundleId: A.bundleId }, body: {} }),
      () => call(endBundleRoute.POST, "POST", `/vendor/promotions/bundles/${missing}/end`, { vendor: b, params: { bundleId: missing }, body: {} }));
    const attacker = await png("red");
    for (const uploadId of [A.openUpload, A.loosePhoto]) {
      await expectMissing(`photo bytes ${uploadId}`,
        () => call(mediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, { vendor: b, params: { uploadId }, raw: attacker, contentType: "image/png" }),
        () => call(mediaContent.PUT, "PUT", `/vendor/media/${missing}/content`, { vendor: b, params: { uploadId: missing }, raw: attacker, contentType: "image/png" }));
      await expectMissing(`photo finalize ${uploadId}`,
        () => call(mediaFinalize.POST, "POST", `/vendor/media/${uploadId}/finalize`, { vendor: b, params: { uploadId }, body: { alt: "Mine now" } }),
        () => call(mediaFinalize.POST, "POST", `/vendor/media/${missing}/finalize`, { vendor: b, params: { uploadId: missing }, body: { alt: "Mine now" } }));
    }
    expect(await snapshot(A.shop.sellerId)).toEqual(before);

    // Positive control: the same calls with shop A's own session succeed.
    const a = A.shop.session;
    expect((await call(productRoute.GET, "GET", `/vendor/products/${A.pending.productId}`, { vendor: a, ...product(A.pending.productId) })).status).toBe(200);
    const lot = await db().inventoryLot.findFirstOrThrow({ where: { variantId: A.approved.variantId } });
    expect((await call(stockRoute.POST, "POST", `/vendor/products/${A.approved.productId}/stock`, {
      vendor: a, ...product(A.approved.productId), body: { variantId: A.approved.variantId, expectedVersion: lot.version, delta: 1 } })).status).toBe(200);
    expect((await call(endOfferRoute.POST, "POST", `/vendor/promotions/offers/${A.offerId}/end`, { vendor: a, params: { offerId: A.offerId }, body: {} })).status).toBe(200);
  });

  it("by body: A's photos, options, products and draft inside B's own requests are 404 and change nothing", async () => {
    const b = B.shop.session;
    const beforeA = await snapshot(A.shop.sellerId);
    const beforeB = await snapshot(B.shop.sellerId);
    const own = { params: { productId: B.pending.productId } };
    const categoryId = (await db().category.findUniqueOrThrow({ where: { slug: "makeup" } })).id;
    const listing = { title: "Synthetic copy", brand: "Test", categoryId, description: "Copied.", priceRwf: 1000, stock: 1 };
    const missing = randomUUID();
    // Each attempt is paired with the same request naming an id that does not exist: B must not be able to
    // tell A's real ids from missing ones.
    const attempts: [string, (id: string) => ReturnType<typeof call>, string][] = [
      ["create with A's photo", (id) => call(productsRoute.POST, "POST", "/vendor/products", { vendor: b, body: { ...listing, photoUploadIds: [id] } }), A.loosePhoto],
      ["create with A's attached photo", (id) => call(productsRoute.POST, "POST", "/vendor/products", { vendor: b, body: { ...listing, photoUploadIds: [id] } }), uploadOf(A.pending.photoKey)],
      ["submit A's draft", (id) => call(productsRoute.POST, "POST", "/vendor/products", {
        vendor: b, body: { ...listing, photoUploadIds: [B.loosePhoto], draftId: id, expectedVersion: A.draft.version } }), A.draft.id],
      ["edit with A's photo", (id) => call(productRoute.PATCH, "PATCH", `/vendor/products/${B.pending.productId}`, {
        vendor: b, ...own, body: { expectedVersion: B.pending.version, photoUploadIds: [id] } }), A.loosePhoto],
      ["reprice A's option", (id) => call(productRoute.PATCH, "PATCH", `/vendor/products/${B.pending.productId}`, {
        vendor: b, ...own, body: { expectedVersion: B.pending.version, variants: [{ id, priceRwf: 1 }] } }), A.pending.variantId],
      ["stock on A's option", (id) => call(stockRoute.POST, "POST", `/vendor/products/${B.approved.productId}/stock`, {
        vendor: b, params: { productId: B.approved.productId }, body: { variantId: id, expectedVersion: 1, delta: 5 } }), A.approved.variantId],
      ["draft with A's photo", (id) => call(draftsRoute.PUT, "PUT", "/vendor/products/drafts", {
        vendor: b, body: { expectedVersion: B.draft.version, payload: { title: "Copied", photoUploadIds: [id] } } }), A.loosePhoto],
      ["offer on A's product", (id) => call(offersRoute.POST, "POST", "/vendor/promotions/offers", {
        vendor: b, body: { productId: id, percentOff: 10, ...dates() } }), A.second.productId],
      ["bundle with A's product", (id) => call(bundlesRoute.POST, "POST", "/vendor/promotions/bundles", {
        vendor: b, body: { name: "Mixed", productIds: [B.approved.productId, id], percentOff: 10, ...dates() } }), A.second.productId],
      ["bundle of A's products", (id) => call(bundlesRoute.POST, "POST", "/vendor/promotions/bundles", {
        vendor: b, body: { name: "Theirs", productIds: [A.approved.productId, id], percentOff: 10, ...dates() } }), A.second.productId],
    ];
    for (const [label, attempt, theirs] of attempts) {
      await expectMissing(label, () => attempt(theirs), () => attempt(missing));
      expect((await attempt(theirs)).body.code, label).toBe("NOT_FOUND");
    }
    expect(await snapshot(A.shop.sellerId)).toEqual(beforeA);
    expect(await snapshot(B.shop.sellerId)).toEqual(beforeB);

    // Positive control: B's own photo, option and products in the same requests are accepted.
    const offer = await call(offersRoute.POST, "POST", "/vendor/promotions/offers", { vendor: b, body: { productId: B.second.productId, percentOff: 10, ...dates() } });
    expect(offer.status).toBe(201);
    const created = await call(productsRoute.POST, "POST", "/vendor/products", { vendor: b, body: { ...listing, photoUploadIds: [B.loosePhoto] } });
    expect(created.status).toBe(201);
  });

  it("by query: A's ids and A's shop in the query never open A's records", async () => {
    const b = B.shop.session;
    const before = await snapshot(A.shop.sellerId);
    const missing = randomUUID();
    await expectMissing("list from A's product",
      () => call(productsRoute.GET, "GET", `/vendor/products?cursor=${A.pending.productId}`, { vendor: b }),
      () => call(productsRoute.GET, "GET", `/vendor/products?cursor=${missing}`, { vendor: b }));
    await expectMissing("read A's draft",
      () => call(draftsRoute.GET, "GET", `/vendor/products/drafts?draftId=${A.draft.id}`, { vendor: b }),
      () => call(draftsRoute.GET, "GET", `/vendor/products/drafts?draftId=${missing}`, { vendor: b }));

    // Naming shop A as the seller is ignored: B sees only B's products and draft.
    const spoof = `sellerId=${A.shop.sellerId}&seller_id=${A.shop.sellerId}`;
    const list = await call(productsRoute.GET, "GET", `/vendor/products?${spoof}`, { vendor: b, headers: { "x-seller-id": A.shop.sellerId } });
    expect(list.status).toBe(200);
    const listed = JSON.stringify(list.body);
    for (const id of [B.pending.productId, B.approved.productId]) expect(listed).toContain(id);
    for (const id of [A.pending.productId, A.approved.productId, A.second.productId]) expect(listed).not.toContain(id);
    const draft = await call(draftsRoute.GET, "GET", `/vendor/products/drafts?${spoof}`, { vendor: b });
    expect(draft.body).toMatchObject({ id: B.draft.id });
    const read = await call(productRoute.GET, "GET", `/vendor/products/${B.pending.productId}?${spoof}`, { vendor: b, params: { productId: B.pending.productId } });
    expect(read.status).toBe(200);
    expect(read.body.id).toBe(B.pending.productId);

    // A screen still open for shop A, now signed in as shop B: refused, and nothing of A's is shown.
    for (const [label, handler, path, params] of [
      ["list", productsRoute.GET, "/vendor/products", {}],
      ["product", productRoute.GET, `/vendor/products/${A.pending.productId}`, { productId: A.pending.productId }],
      ["draft", draftsRoute.GET, "/vendor/products/drafts", {}],
    ] as const) {
      const stale = await call(handler, "GET", `${path}?expectedSellerId=${A.shop.sellerId}`, { vendor: b, params });
      expect(stale.status, label).toBe(409);
      expect(stale.body.code, label).toBe("ACCOUNT_CHANGED");
      expect(stale.bytes.toString(), label).not.toMatch(/Synthetic pending cream|Synthetic draft/);
    }
    const stalePhoto = await call(mediaContent.PUT, "PUT", `/vendor/media/${B.openUpload}/content?expectedSellerId=${A.shop.sellerId}`, {
      vendor: b, params: { uploadId: B.openUpload }, raw: await png(), contentType: "image/png",
    });
    expect(stalePhoto.body.code).toBe("ACCOUNT_CHANGED");
    expect(await snapshot(A.shop.sellerId)).toEqual(before);
  });

  it("shop B cannot read A's unpublished photo through /media, while A and staff can", async () => {
    const parts = A.pending.photoKey.split("/");
    const media = (opts: CallOptions = {}) => call(mediaRoute.GET, "GET", `/media/${A.pending.photoKey}`, { ...opts, params: { key: parts } });
    const absent = `products/${randomUUID()}.webp`;
    const control = await call(mediaRoute.GET, "GET", `/media/${absent}`, { vendor: B.shop.session, params: { key: absent.split("/") } });
    expect(control.status).toBe(404);
    const asB = await media({ vendor: B.shop.session });
    expect(asB.status).toBe(404);
    expect(refusal(asB)).toEqual(refusal(control));
    expect(asB.headers.get("content-type")).not.toBe("image/webp");
    expect((await media()).status).toBe(404);
    const asA = await media({ vendor: A.shop.session });
    expect(asA.status).toBe(200);
    expect(asA.headers.get("cache-control")).toBe("private, no-store");
    const staff = await staffIdentity("OPERATIONS");
    expect((await media({ staff: `${staff.authUserId}:aal2` })).status).toBe(200);
  });
});

describe("fields a seller never sets", () => {
  const FORBIDDEN: Record<string, unknown>[] = [
    { sellerId: randomUUID() }, { moderationState: "APPROVED" }, { trustedAutoPublish: true },
    { isVendorManaged: false }, { supplierId: randomUUID() }, { createdByMembershipId: randomUUID() },
  ];

  it("are refused with 422 on every seller write, before anything is written", async () => {
    const b = B.shop.session;
    const categoryId = (await db().category.findUniqueOrThrow({ where: { slug: "makeup" } })).id;
    const lot = await db().inventoryLot.findFirstOrThrow({ where: { variantId: B.approved.variantId } });
    const listing = { title: "Synthetic", brand: "Test", categoryId, description: "Test.", priceRwf: 1000, stock: 1, photoUploadIds: [B.loosePhoto] };
    const offer = { productId: B.second.productId, percentOff: 10, ...dates() };
    const bundle = { name: "Synthetic", productIds: [B.approved.productId, B.second.productId], percentOff: 10, ...dates() };
    // Not the offer's product: a code is never issued for an offer that would overlap one (T6).
    const steep = { productId: B.approved.productId, percentOff: 50, previewConfirmed: true, ...dates() };
    const writes: [string, unknown, string, string, CallOptions["params"], (extra: Record<string, unknown>) => unknown][] = [
      ["create product", productsRoute.POST, "POST", "/vendor/products", {}, (extra) => ({ ...listing, ...extra })],
      ["create product option", productsRoute.POST, "POST", "/vendor/products", {}, (extra) => ({
        ...listing, priceRwf: undefined, stock: undefined, optionLabel: "Shade", variants: [{ name: "Pearl", priceRwf: 1000, stock: 1, ...extra }] })],
      ["edit product", productRoute.PATCH, "PATCH", `/vendor/products/${B.pending.productId}`, { productId: B.pending.productId },
        (extra) => ({ expectedVersion: B.pending.version, title: "Edited", ...extra })],
      ["edit option", productRoute.PATCH, "PATCH", `/vendor/products/${B.pending.productId}`, { productId: B.pending.productId },
        (extra) => ({ expectedVersion: B.pending.version, variants: [{ id: B.pending.variantId, priceRwf: 2000, ...extra }] })],
      ["stock", stockRoute.POST, "POST", `/vendor/products/${B.approved.productId}/stock`, { productId: B.approved.productId },
        (extra) => ({ variantId: B.approved.variantId, expectedVersion: lot.version, delta: 1, ...extra })],
      ["draft", draftsRoute.PUT, "PUT", "/vendor/products/drafts", {}, (extra) => ({ expectedVersion: B.draft.version, payload: { title: "Edited" }, ...extra })],
      ["draft payload", draftsRoute.PUT, "PUT", "/vendor/products/drafts", {}, (extra) => ({ expectedVersion: B.draft.version, payload: { title: "Edited", ...extra } })],
      ["offer", offersRoute.POST, "POST", "/vendor/promotions/offers", {}, (extra) => ({ ...offer, ...extra })],
      ["bundle", bundlesRoute.POST, "POST", "/vendor/promotions/bundles", {}, (extra) => ({ ...bundle, ...extra })],
      ["end offer", endOfferRoute.POST, "POST", `/vendor/promotions/offers/${B.offerId}/end`, { offerId: B.offerId }, (extra) => extra],
      ["end bundle", endBundleRoute.POST, "POST", `/vendor/promotions/bundles/${B.bundleId}/end`, { bundleId: B.bundleId }, (extra) => extra],
      ["steep discount code", stepUpRoute.POST, "POST", "/vendor/step-up", {}, (extra) => ({ action: "VENDOR_STEEP_DISCOUNT", payload: steep, ...extra })],
      ["steep discount payload", stepUpRoute.POST, "POST", "/vendor/step-up", {}, (extra) => ({ action: "VENDOR_STEEP_DISCOUNT", payload: { ...steep, ...extra } })],
      ["photo intent", mediaIntents.POST, "POST", "/vendor/media/upload-intents", {}, (extra) => ({ purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: 100, ...extra })],
      ["photo finalize", mediaFinalize.POST, "POST", `/vendor/media/${B.openUpload}/finalize`, { uploadId: B.openUpload }, (extra) => ({ alt: "Photo", ...extra })],
    ];
    const before = [await snapshot(A.shop.sellerId), await snapshot(B.shop.sellerId), await db().idempotencyRecord.count(), await db().auditEvent.count()];
    for (const [label, handler, method, path, params, body] of writes) {
      for (const extra of FORBIDDEN) {
        const response = await call(handler, method, path, { vendor: b, params, body: body(extra) });
        expect(response.status, `${label} ${JSON.stringify(extra)}`).toBe(422);
        expect(response.body.code, `${label} ${JSON.stringify(extra)}`).toBe("VALIDATION_ERROR");
      }
    }
    expect([await snapshot(A.shop.sellerId), await snapshot(B.shop.sellerId), await db().idempotencyRecord.count(), await db().auditEvent.count()]).toEqual(before);

    // Positive control: every body without the extra field gets past the schema, so each 422 above was the
    // forbidden field. Later calls may meet a rule the earlier ones changed (a new version, the wait between
    // codes), never a schema error.
    expect((await call(mediaContent.PUT, "PUT", `/vendor/media/${B.openUpload}/content`, {
      vendor: b, params: { uploadId: B.openUpload }, raw: await png("pink"), contentType: "image/png" })).status).toBe(200);
    const accepted: Record<string, number> = {};
    for (const [label, handler, method, path, params, body] of writes) {
      const response = await call(handler, method, path, { vendor: b, params, body: body({}) });
      expect(response.body?.code, `${label} clean body`).not.toBe("VALIDATION_ERROR");
      accepted[label] = response.status;
    }
    for (const label of ["create product", "stock", "draft", "offer", "end offer", "end bundle", "steep discount code", "photo intent", "photo finalize"]) {
      expect(accepted[label], label).toBeLessThan(300);
    }
  });
});

describe("steep discounts and finished promotions", () => {
  it("does not send a steep-discount code for another shop's product, offer or bundle", async () => {
    const b = B.shop.session;
    const before = [await snapshot(A.shop.sellerId), await snapshot(B.shop.sellerId), await db().vendorNotification.count()];
    const steep = { percentOff: 50, previewConfirmed: true, ...dates() };
    for (const [label, payload] of [
      ["A's product", { ...steep, productId: A.second.productId }],
      ["missing product", { ...steep, productId: randomUUID() }],
      ["bundle with A's product", { ...steep, name: "Mixed", productIds: [B.second.productId, A.second.productId] }],
    ] as const) {
      const response = await call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: b, body: { action: "VENDOR_STEEP_DISCOUNT", payload } });
      expect(response.status, label).toBe(404);
      expect(response.body.code, label).toBe("NOT_FOUND");
    }
    expect([await snapshot(A.shop.sellerId), await snapshot(B.shop.sellerId), await db().vendorNotification.count()]).toEqual(before);

    // Positive control: B's own product gets a code bound to B.
    const own = await call(stepUpRoute.POST, "POST", "/vendor/step-up", {
      vendor: b, body: { action: "VENDOR_STEEP_DISCOUNT", payload: { ...steep, productId: B.second.productId } },
    });
    expect(own.status).toBe(200);
    expect(await db().stepUpChallenge.findUniqueOrThrow({ where: { id: own.body.challengeId } })).toMatchObject({ sellerId: B.shop.sellerId });
  });

  it("ending an offer or bundle that has already ended is 409 with a new key, and a replay of the same key is 200", async () => {
    const a = A.shop.session;
    for (const [label, handler, path, params, find] of [
      ["offer", endOfferRoute.POST, `/vendor/promotions/offers/${A.offerId}/end`, { offerId: A.offerId }, () => db().offer.findUniqueOrThrow({ where: { id: A.offerId } })],
      ["bundle", endBundleRoute.POST, `/vendor/promotions/bundles/${A.bundleId}/end`, { bundleId: A.bundleId }, () => db().bundle.findUniqueOrThrow({ where: { id: A.bundleId } })],
    ] as const) {
      const key = `test-${randomUUID()}`;
      expect((await call(handler, "POST", path, { vendor: a, params, body: {}, key })).status, label).toBe(200);
      const ended = await find();
      expect(ended.endedAt, label).toBeInstanceOf(Date);
      expect((await call(handler, "POST", path, { vendor: a, params, body: {}, key })).status, `${label} replay`).toBe(200);
      const again = await call(handler, "POST", path, { vendor: a, params, body: {} });
      expect(again.status, `${label} new key`).toBe(409);
      expect(again.body.code, label).toBe("ACTION_NOT_ALLOWED");
      expect(await find(), label).toEqual(ended);
      // Shop B ending A's finished promotion still cannot tell it exists.
      const rival = await call(handler, "POST", path, { vendor: B.shop.session, params, body: {} });
      expect(rival.status, `${label} rival`).toBe(404);
    }
  });
});

describe("staff and seller identities stay apart", () => {
  it("refuses a staff upload on a third-party product", async () => {
    const admin = await staffIdentity("ADMIN");
    const staff = `${admin.authUserId}:aal2`;
    const bytes = await png("navy");
    const intent = await call(staffIntents.POST, "POST", "/staff/media/upload-intents", { staff, body: { purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: bytes.length } });
    expect(intent.status).toBe(200);
    const uploadId = intent.body.uploadId as string;
    expect((await call(staffContent.PUT, "PUT", `/staff/media/${uploadId}/content`, { staff, params: { uploadId }, raw: bytes, contentType: "image/png" })).status).toBe(200);
    const finalized = await call(staffFinalize.POST, "POST", `/staff/media/${uploadId}/finalize`, { staff, params: { uploadId }, body: { alt: "Staff photo" } });
    expect(finalized.status).toBe(200);
    const storageKey = finalized.body.storageKey as string;

    // The seller's own submitted product (its option codes are the server's, so only the photo is in question).
    const product = await db().product.findUniqueOrThrow({ where: { id: A.pending.productId }, include: { variants: true, media: true } });
    const before = await snapshot(A.shop.sellerId);
    const draft = {
      title: product.title, slug: product.slug, brand: product.brand, categoryId: product.categoryId, description: product.description,
      variants: product.variants.map((v) => ({ id: v.id, sku: v.sku, attributes: v.attributes, priceRwf: Number(v.priceRwf), isActive: v.isActive })),
      media: [{ storageKey, alt: "Staff photo", variantId: null, sortOrder: 0 }],
      contentReviewed: true, imageRightsConfirmed: true, isSynthetic: product.dataOrigin !== "VERIFIED",
    };
    const refused = await call(staffProduct.PUT, "PUT", `/staff/products/${product.id}`, {
      staff, params: { productId: product.id }, body: { expectedVersion: product.version, draft },
    });
    expect(refused.status).toBe(422);
    expect(refused.body.fieldErrors.map((error: { field: string }) => error.field)).toContain("media.0.storageKey");
    expect(await snapshot(A.shop.sellerId)).toEqual(before);
    expect(await db().productMedia.count({ where: { storageKey } })).toBe(0);

    // Positive control: the same staff photo is accepted on a BeautyBOX product, so the refusal above is about
    // the third-party product and not about the photo.
    const own = await db().product.findFirstOrThrow({
      where: { seller: { type: "FIRST_PARTY" } }, orderBy: { slug: "asc" }, include: { variants: true },
    });
    const accepted = await call(staffProduct.PUT, "PUT", `/staff/products/${own.id}`, {
      staff, params: { productId: own.id }, body: { expectedVersion: own.version, draft: {
        title: own.title, slug: own.slug, brand: own.brand, categoryId: own.categoryId, description: own.description,
        variants: own.variants.map((v) => ({ id: v.id, sku: v.sku, attributes: v.attributes, priceRwf: Number(v.priceRwf), isActive: v.isActive })),
        media: [{ storageKey, alt: "Staff photo", variantId: null, sortOrder: 0 }],
        contentReviewed: true, imageRightsConfirmed: true, isSynthetic: own.dataOrigin !== "VERIFIED",
      } },
    });
    expect(accepted.status).toBe(200);
    expect(await db().productMedia.findMany({ where: { storageKey }, select: { productId: true } })).toEqual([{ productId: own.id }]);
  });

  it("a staff session opens no seller catalogue route, and a seller session opens no moderation route", async () => {
    const admin = await staffIdentity("ADMIN");
    const productId = A.pending.productId;
    const uploadId = A.openUpload;
    const vendorRoutes: [string, unknown, string, string, Partial<CallOptions>][] = [
      ["list products", productsRoute.GET, "GET", "/vendor/products", {}],
      ["create product", productsRoute.POST, "POST", "/vendor/products", { body: {} }],
      ["read product", productRoute.GET, "GET", `/vendor/products/${productId}`, { params: { productId } }],
      ["edit product", productRoute.PATCH, "PATCH", `/vendor/products/${productId}`, { params: { productId }, body: { expectedVersion: 1, title: "Staff" } }],
      ["stock", stockRoute.POST, "POST", `/vendor/products/${productId}/stock`, { params: { productId }, body: { variantId: A.pending.variantId, expectedVersion: 1, delta: 1 } }],
      ["read draft", draftsRoute.GET, "GET", "/vendor/products/drafts", {}],
      ["save draft", draftsRoute.PUT, "PUT", "/vendor/products/drafts", { body: { expectedVersion: null, payload: {} } }],
      ["offer", offersRoute.POST, "POST", "/vendor/promotions/offers", { body: { productId: A.second.productId, percentOff: 10, ...dates() } }],
      ["end offer", endOfferRoute.POST, "POST", `/vendor/promotions/offers/${A.offerId}/end`, { params: { offerId: A.offerId }, body: {} }],
      ["bundle", bundlesRoute.POST, "POST", "/vendor/promotions/bundles", { body: {} }],
      ["end bundle", endBundleRoute.POST, "POST", `/vendor/promotions/bundles/${A.bundleId}/end`, { params: { bundleId: A.bundleId }, body: {} }],
      ["steep code", stepUpRoute.POST, "POST", "/vendor/step-up", { body: { action: "VENDOR_STEEP_DISCOUNT", payload: { productId: A.second.productId, percentOff: 50, previewConfirmed: true, ...dates() } } }],
      ["photo intent", mediaIntents.POST, "POST", "/vendor/media/upload-intents", { body: { purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: 100 } }],
      ["photo bytes", mediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, { params: { uploadId }, raw: Buffer.from("x"), contentType: "image/png" }],
      ["photo finalize", mediaFinalize.POST, "POST", `/vendor/media/${uploadId}/finalize`, { params: { uploadId }, body: { alt: "x" } }],
    ];
    const before = await snapshot(A.shop.sellerId);
    for (const [label, handler, method, path, opts] of vendorRoutes) {
      for (const [who, identity] of [
        ["staff identity as seller", { vendor: `${admin.authUserId}:aal2` }],
        ["staff session only", { staff: `${admin.authUserId}:aal2` }],
        ["staff identity in the seller cookie", { headers: { cookie: `bb_test_vendor=${admin.authUserId}:aal2` } }],
      ] as const) {
        const response = await call(handler, method, path, { ...opts, ...identity });
        expect([401, 403], `${who} on ${label}`).toContain(response.status);
        expect(response.bytes.toString(), `${who} on ${label}`).not.toMatch(/Synthetic pending cream|Synthetic draft/);
      }
    }
    expect(await snapshot(A.shop.sellerId)).toEqual(before);

    const decision = { expectedVersion: A.pending.version, decision: "APPROVE", checks: {} };
    const staffRoutes: [string, unknown, string, string, Partial<CallOptions>][] = [
      ["queue", moderationQueue.GET, "GET", "/staff/moderation", {}],
      ["item", moderationItem.GET, "GET", `/staff/moderation/${productId}`, { params: { productId } }],
      ["decision", moderationDecision.POST, "POST", `/staff/moderation/${productId}/decision`, { params: { productId }, body: decision }],
    ];
    const audits = new Set((await db().auditEvent.findMany({ select: { id: true } })).map((event) => event.id));
    for (const [label, handler, method, path, opts] of staffRoutes) {
      for (const shop of [A.shop, B.shop]) {
        const asStaff = await call(handler, method, path, { ...opts, staff: shop.session });
        expect([401, 403], `seller on ${label}`).toContain(asStaff.status);
        expect(asStaff.bytes.toString()).not.toContain("Synthetic pending cream");
        const cookie = await call(handler, method, path, { ...opts, headers: { cookie: `bb_test_vendor=${shop.session}` } });
        expect([401, 403], `seller cookie on ${label}`).toContain(cookie.status);
      }
    }
    expect(await snapshot(A.shop.sellerId)).toEqual(before);
    // Only the staff gate's denial records; no moderation decision was written.
    expect((await db().auditEvent.findMany()).filter((event) => !audits.has(event.id)).map((event) => event.action))
      .toEqual(Array(staffRoutes.length * 2).fill("NON_STAFF_DENIED"));

    // Positive control: the administrator does open the queue and the item.
    expect((await call(moderationItem.GET, "GET", `/staff/moderation/${productId}`, { staff: `${admin.authUserId}:aal2`, params: { productId } })).status).toBe(200);
  });
});

describe("deferred M1 findings", () => {
  async function openSignup() {
    const admin = `${(await staffIdentity("ADMIN")).authUserId}:aal2`;
    const current = (await call(staffSettings.GET, "GET", "/staff/settings", { staff: admin })).body;
    const { version, publicationBlocks: _blocks, ...editable } = current;
    const saved = await call(staffSettings.PUT, "PUT", "/staff/settings", {
      staff: admin, body: { expectedVersion: version, settings: { ...editable, vendorSignupEnabled: true }, reason: "Open sign-up" },
    });
    expect(saved.status).toBe(200);
  }

  it("SUPPORT does not receive kycHolderName, while every role still sees holderNameMismatch (N4)", async () => {
    const sellerId = A.shop.sellerId;
    await db().seller.update({ where: { id: sellerId }, data: { kycHolderName: "Amina Uwase", payoutAccountHolderName: "Grace Mukamana" } });
    for (const [role, sees] of [["ADMIN", true], ["OPERATIONS", true], ["FINANCE", true], ["SUPPORT", false]] as const) {
      const staff = `${(await staffIdentity(role)).authUserId}:aal2`;
      const detail = await call(staffVendor.GET, "GET", `/staff/vendors/${sellerId}`, { staff, params: { sellerId } });
      expect(detail.status, role).toBe(200);
      expect(detail.body.holderNameMismatch, role).toBe(true);
      expect(detail.body.kycHolderName, role).toBe(sees ? "Amina Uwase" : null);
      if (!sees) expect(detail.bytes.toString(), role).not.toContain("Amina Uwase");
    }
  });

  it("branding content upload is 404 outside local storage (the bytes go to the signed URL instead)", async () => {
    const vendor = (await signUpWithSignupOpen());
    const intent = await call(mediaIntents.POST, "POST", "/vendor/media/upload-intents", {
      vendor: vendor.aal1, body: { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: 5000 },
    });
    expect(intent.status).toBe(200);
    const uploadId = intent.body.uploadId as string;
    const local = mediaStorage();
    const putStaging = vi.fn(local.putStaging.bind(local));
    const hosted: MediaStorage = Object.assign(Object.create(Object.getPrototypeOf(local)), local, { provider: "SUPABASE", putStaging });
    setAdaptersForTests({ media: hosted });
    const bytes = await png("gold");
    const refused = await call(mediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, { vendor: vendor.aal1, params: { uploadId }, raw: bytes, contentType: "image/png" });
    expect(refused.status).toBe(404);
    expect(putStaging).not.toHaveBeenCalled();
    expect(await db().mediaUpload.findUniqueOrThrow({ where: { id: uploadId } })).toMatchObject({ state: "INTENT" });
    // Positive control: with local storage the same upload is received.
    setAdaptersForTests({ media: local });
    expect((await call(mediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, { vendor: vendor.aal1, params: { uploadId }, raw: bytes, contentType: "image/png" })).status).toBe(200);
  });

  it("records the size of the reviewed pages when a document is promoted, for the staff size label (N3)", async () => {
    const vendor = await signUpWithSignupOpen();
    const docId = await kyc(vendor, "PASSPORT", await png("navy"), true);
    const doc = await db().sellerKycDocument.findUniqueOrThrow({ where: { id: docId } });
    const page = await kycStorage().readReviewed(`${doc.reviewedStorageKey}/p1.png`);
    const admin = await staffIdentity("ADMIN");
    expect(await kycPageBytes(admin, vendor.sellerId, [docId])).toEqual({ [docId]: page!.length });
    // A document promoted before sizes were recorded has none, and other shops' documents are never read.
    expect(await kycPageBytes(admin, vendor.sellerId, [randomUUID()])).toEqual({});
    expect(await kycPageBytes(admin, A.shop.sellerId, [docId])).toEqual({});
    await expect(kycPageBytes(await staffIdentity("SUPPORT"), vendor.sellerId, [docId])).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  async function signUpWithSignupOpen() {
    setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }), turnstile: { verify: async ({ token }: { token: string }) => token === "test-pass" } });
    await openSignup();
    return signUp(`Vendor ${randomUUID().slice(0, 6)}`);
  }
});
