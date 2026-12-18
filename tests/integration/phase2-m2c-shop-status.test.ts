import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import * as listRoute from "@/app/api/v1/vendor/products/route";
import * as detail from "@/app/api/v1/vendor/products/[productId]/route";
import * as stockRoute from "@/app/api/v1/vendor/products/[productId]/stock/route";
import * as queueRoute from "@/app/api/v1/staff/moderation/route";
import * as itemRoute from "@/app/api/v1/staff/moderation/[productId]/route";
import * as staffOffersRoute from "@/app/api/v1/staff/offers/route";
import * as staffBundlesRoute from "@/app/api/v1/staff/bundles/route";
import * as vendorOffersRoute from "@/app/api/v1/vendor/promotions/offers/route";
import * as vendorBundlesRoute from "@/app/api/v1/vendor/promotions/bundles/route";
import { moderatedProductIds, setPublication } from "@/modules/catalog/admin";
import { offerableProducts, offerableProductsForStaff } from "@/modules/catalog/offers";
import { VENDOR_EMAIL_TEMPLATES } from "@/modules/vendors/notifications";
import { db } from "@/server/db";
import { drainJobs, key, resetDatabase, seedShop, type Shop } from "./harness";
import {
  approvedVendor, approveProduct, installFakeStorage, params, staffIdentity, submitVendorProduct, uploadVendorPhoto, vendorRequest,
} from "./vendor-helpers";

// Phase 2 M2c final fix wave, rulings R16 to R18: an approved product that is not in the shop yet is
// shown as such to the seller and to staff, goes live on its own once the seller adds stock, and is
// never put back after staff take it out; staff see approved seller products in Moderation; the staff
// Offers and Bundles pickers list only BeautyBOX's own products. Synthetic data only.

type Vendor = Awaited<ReturnType<typeof approvedVendor>>;
type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

let shop: Shop;
let seller: Vendor;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  seller = await approvedVendor();
});

const productRow = (id: string) => db().product.findUniqueOrThrow({ where: { id } });
const vendorProduct = async (productId: string) =>
  (await (await detail.GET(vendorRequest(seller.session, "GET", `/api/v1/vendor/products/${productId}`), params({ productId }))).json()) as Record<string, unknown>;
const vendorList = async () =>
  (await (await listRoute.GET(vendorRequest(seller.session, "GET", "/api/v1/vendor/products"), params({}))).json()) as { items: Record<string, unknown>[] };

async function addStock(productId: string, delta: number) {
  const view = (await vendorProduct(productId)) as { variants: { id: string; lotVersion: number | null }[] };
  const variant = view.variants[0]!;
  const response = await stockRoute.POST(vendorRequest(seller.session, "POST", `/api/v1/vendor/products/${productId}/stock`,
    { variantId: variant.id, expectedVersion: variant.lotVersion ?? 1, delta }), params({ productId }));
  expect(response.status).toBe(200);
}

/** A product listed with no stock (the composer allows 0) and approved by staff. */
async function approvedWithoutStock() {
  const productId = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
  await db().inventoryLot.updateMany({ where: { variant: { productId } }, data: { quantityOnHand: 0 } });
  await approveProduct(productId);
  return productId;
}

async function staffCall(handler: unknown, path: string, role: "ADMIN" | "OPERATIONS" = "OPERATIONS", routeParams: Record<string, string> = {}) {
  const identity = await staffIdentity(role);
  const origin = process.env.APP_ORIGIN!;
  const response = await (handler as Handler)(
    new NextRequest(`${origin}/api/v1${path}`, { method: "GET", headers: { origin, "x-test-staff": `${identity.authUserId}:aal2` } }),
    { params: Promise.resolve(routeParams) },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

describe("R16: approved, not in the shop yet", () => {
  it("shows the seller why an approved product is not in the shop, and publishes it once stock is added", async () => {
    const productId = await approvedWithoutStock();
    expect(await productRow(productId)).toMatchObject({ moderationState: "APPROVED", publishState: "DRAFT", publishedAt: null });
    expect(await vendorProduct(productId)).toMatchObject({ moderationState: "APPROVED", waitingFor: "STOCK" });
    expect((await vendorList()).items).toMatchObject([{ id: productId, waitingFor: "STOCK" }]);

    await addStock(productId, 2);
    const row = await productRow(productId);
    expect(row).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED", publishedAt: expect.any(Date) });
    expect(await vendorProduct(productId)).toMatchObject({ waitingFor: null });
    expect(await db().auditEvent.findFirst({ where: { entityId: productId, action: "PRODUCT_PUBLISHED" } })).toMatchObject({ actorType: "SYSTEM" });
    // The stock change also queued the durable batch that publishes it after a storage outage.
    expect(await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: productId, payload: { path: ["publishVersion"], equals: row.version } } })).toBe(1);
  });

  it("publishes later from the batch job when storage is down during the stock change", async () => {
    const productId = await approvedWithoutStock();
    const storage = installFakeStorage();
    storage.down = true;
    await addStock(productId, 1);
    expect(await productRow(productId)).toMatchObject({ publishState: "DRAFT" });
    // Every check passes now: only the public photo copies are missing.
    expect(await vendorProduct(productId)).toMatchObject({ waitingFor: "PHOTOS" });
    storage.down = false;
    await drainJobs();
    expect(await productRow(productId)).toMatchObject({ publishState: "PUBLISHED" });
  });

  it("never puts back a product that staff took out of the shop", async () => {
    const productId = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
    await approveProduct(productId);
    const live = await productRow(productId);
    expect(live).toMatchObject({ publishState: "PUBLISHED" });
    await setPublication(await staffIdentity("OPERATIONS"), productId, { expectedVersion: live.version, state: "DRAFT", reason: "Customer report." }, key(), null);
    expect(await productRow(productId)).toMatchObject({ publishState: "DRAFT", publishedAt: expect.any(Date) });

    await addStock(productId, 1);
    await drainJobs();
    expect(await productRow(productId)).toMatchObject({ publishState: "DRAFT" });
    // The seller is not told the product is waiting: staff took it out.
    expect(await vendorProduct(productId)).toMatchObject({ waitingFor: null });
  });

  it("never publishes a product that is still waiting for review", async () => {
    const productId = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
    await addStock(productId, 4);
    await drainJobs();
    expect(await productRow(productId)).toMatchObject({ moderationState: "PENDING_REVIEW", publishState: "DRAFT" });
    expect(await vendorProduct(productId)).toMatchObject({ waitingFor: null });
  });

  it("the approval e-mail does not promise the product is in the shop", () => {
    const [, body] = VENDOR_EMAIL_TEMPLATES.VENDOR_PRODUCT_APPROVED;
    expect(body).toBe("BeautyBOX approved your product. Sign in to your seller account to see whether it is in the shop yet.");
  });
});

describe("R17: approved seller products in Staff → Moderation", () => {
  it("lists approved products with their shop status, leaves out archived ones, and offers the pause decision", async () => {
    const live = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "Live cream" });
    await approveProduct(live);
    const waiting = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "Waiting cream" });
    await db().inventoryLot.updateMany({ where: { variant: { productId: waiting } }, data: { quantityOnHand: 0 } });
    await approveProduct(waiting);
    const taken = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "Taken out" });
    await approveProduct(taken);
    const ops = await staffIdentity("OPERATIONS");
    await setPublication(ops, taken, { expectedVersion: (await productRow(taken)).version, state: "DRAFT", reason: "Check." }, key(), null);
    const archived = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "Archived cream" });
    await approveProduct(archived);
    await setPublication(ops, archived, { expectedVersion: (await productRow(archived)).version, state: "ARCHIVED", reason: "Old." }, key(), null);
    // A pending product is not on the Approved tab.
    await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "Pending cream" });

    const page = await staffCall(queueRoute.GET, "/staff/moderation?state=APPROVED");
    expect(page.status).toBe(200);
    const byTitle = Object.fromEntries(page.body.items.map((item: { title: string }) => [item.title, item]));
    expect(Object.keys(byTitle).sort()).toEqual(["Live cream", "Taken out", "Waiting cream"]);
    expect(byTitle["Live cream"]).toMatchObject({ moderationState: "APPROVED", shopStatus: "LIVE", waitingFor: null });
    expect(byTitle["Waiting cream"]).toMatchObject({ shopStatus: "WAITING", waitingFor: "STOCK" });
    expect(byTitle["Taken out"]).toMatchObject({ shopStatus: "UNPUBLISHED", waitingFor: null });

    const item = await staffCall(itemRoute.GET, `/staff/moderation/${live}`, "OPERATIONS", { productId: live });
    expect(item.body).toMatchObject({ shopStatus: "LIVE", waitingFor: null, decisions: ["REJECT", "SUSPEND"] });
    // The other tabs leave out archived products too, and carry no shop status.
    const pending = await staffCall(queueRoute.GET, "/staff/moderation");
    expect(pending.body.items).toMatchObject([{ title: "Pending cream", shopStatus: null, waitingFor: null }]);
  });

  it("a Trusted shop's edit keeps a product staff took out of the shop out of it", async () => {
    await db().seller.update({ where: { id: seller.sellerId }, data: { trustedAutoPublish: true } });
    const productId = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
    const live = await productRow(productId);
    expect(live).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED" });
    await setPublication(await staffIdentity("OPERATIONS"), productId, { expectedVersion: live.version, state: "DRAFT", reason: "Customer report." }, key(), null);
    const before = await productRow(productId);
    const edit = await detail.PATCH(vendorRequest(seller.session, "PATCH", `/api/v1/vendor/products/${productId}`,
      { expectedVersion: before.version, title: "Renamed cream" }), params({ productId }));
    expect(await edit.json()).toEqual({ moderationState: "APPROVED", reReview: false });
    await drainJobs();
    expect(await productRow(productId)).toMatchObject({ title: "Renamed cream", moderationState: "APPROVED", publishState: "DRAFT" });
    // Positive control: a new submission from the same Trusted shop still goes live.
    const fresh = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "New cream" });
    expect(await productRow(fresh)).toMatchObject({ publishState: "PUBLISHED" });
  });

  it("tells Staff → Catalog which products are seller products", async () => {
    const productId = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
    const firstParty = (await db().variant.findUniqueOrThrow({ where: { id: shop.cleanser.id } })).productId;
    expect([...(await moderatedProductIds([productId, firstParty]))]).toEqual([productId]);
    expect((await moderatedProductIds([])).size).toBe(0);
  });
});

describe("R18 and the founder's staff promotion copy", () => {
  it("the staff Offers and Bundles pickers list only BeautyBOX's own products", async () => {
    const sellerProduct = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
    await approveProduct(sellerProduct);
    const firstParty = (await db().variant.findUniqueOrThrow({ where: { id: shop.cleanser.id } })).productId;
    const staffPicker = (await offerableProductsForStaff()).map((p) => p.id);
    const picker = (await offerableProducts()).map((p) => p.id);
    // Positive control: the BeautyBOX product is offered.
    expect(staffPicker).toContain(firstParty);
    expect(picker).toContain(firstParty);
    expect(staffPicker).not.toContain(sellerProduct);
    expect(picker).not.toContain(sellerProduct);
  });

  it("staff lists name the shop of a seller's own offer and bundle", async () => {
    const a = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "Cream A" });
    const b = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "Cream B" });
    await approveProduct(a);
    await approveProduct(b);
    const startsAt = new Date(Date.now() + 60_000).toISOString();
    const endsAt = new Date(Date.now() + 86_400_000).toISOString();
    const offer = await vendorOffersRoute.POST(vendorRequest(seller.session, "POST", "/api/v1/vendor/promotions/offers",
      { productId: a, percentOff: 10, startsAt, endsAt }), params({}));
    expect(offer.status).toBe(201);
    const bundle = await vendorBundlesRoute.POST(vendorRequest(seller.session, "POST", "/api/v1/vendor/promotions/bundles",
      { name: "Pair", productIds: [a, b], percentOff: 10, startsAt }), params({}));
    expect(bundle.status).toBe(201);

    const offers = await staffCall(staffOffersRoute.GET, "/staff/offers?include=all", "ADMIN");
    expect(offers.body.items).toMatchObject([{ productId: a, shopName: "Test shop" }]);
    const bundles = await staffCall(staffBundlesRoute.GET, "/staff/bundles?include=all", "ADMIN");
    expect(bundles.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Pair", shopName: "Test shop" })]));
    // BeautyBOX's own bundles carry no shop name.
    expect(bundles.body.items.filter((item: { name: string }) => item.name !== "Pair").every((item: { shopName: unknown }) => item.shopName === null)).toBe(true);
  });
});
