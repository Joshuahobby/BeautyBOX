import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import * as listRoute from "@/app/api/v1/vendor/products/route";
import * as detail from "@/app/api/v1/vendor/products/[productId]/route";
import * as stockRoute from "@/app/api/v1/vendor/products/[productId]/stock/route";
import * as stepUpRoute from "@/app/api/v1/vendor/step-up/route";
import * as vendorOffersRoute from "@/app/api/v1/vendor/promotions/offers/route";
import * as queueRoute from "@/app/api/v1/staff/moderation/route";
import * as decisionRoute from "@/app/api/v1/staff/moderation/[productId]/decision/route";
import { MAX_STOCK } from "@/lib/vendor-product-form";
import { MODERATION_CHECKS } from "@/modules/catalog/moderation-checks";
import { decideModeration } from "@/modules/staff/moderation";
import { runDueJobs } from "@/modules/jobs/worker";
import { logEvent } from "@/server/log";
import { lockProductWriter } from "@/modules/vendors/identity";
import { db, transaction, type Tx } from "@/server/db";
import { vendorFrom } from "@/server/http/vendor";
import { key, resetDatabase, seedShop } from "./harness";
import {
  approvedVendor, approveProduct, installFakeStorage, params, staffIdentity, submitVendorProduct, uploadVendorPhoto, vendorRequest,
} from "./vendor-helpers";

// Phase 2 M2c final fix wave: the founder's server wording (Task 5 and 6) and the final-review minors
// that change behaviour (D2, D4, T2, T4, T4b, T5, T6). Synthetic data only, local TEST database.

// T5: lets a test change the lot between the stock command's read and its versioned update.
const beforeLotUpdate = vi.hoisted(() => ({ hook: null as null | ((tx: Tx, lotId: string) => Promise<void>) }));
vi.mock("@/modules/inventory/stock", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/modules/inventory/stock")>();
  return {
    ...original,
    applyLotDelta: async (...args: Parameters<typeof original.applyLotDelta>) => {
      if (beforeLotUpdate.hook) await beforeLotUpdate.hook(args[0], args[1]);
      return original.applyLotDelta(...args);
    },
  };
});

// T7: the worker's one-time warning about a scheduler run too short for a photo page.
vi.mock("@/server/log", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/log")>();
  return { ...original, logEvent: vi.fn(original.logEvent) };
});

type Vendor = Awaited<ReturnType<typeof approvedVendor>>;
type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
const ALL_CHECKS = Object.fromEntries(MODERATION_CHECKS.map((check) => [check.id, true]));

let seller: Vendor;

afterEach(() => setAdaptersForTests({}));
beforeEach(async () => {
  beforeLotUpdate.hook = null;
  await resetDatabase();
  await seedShop();
  seller = await approvedVendor();
});

const contextOf = (vendor: Vendor) => vendorFrom(vendorRequest(vendor.session, "GET", "/api/v1/vendor/products"));
const productView = async (productId: string) =>
  (await (await detail.GET(vendorRequest(seller.session, "GET", `/api/v1/vendor/products/${productId}`), params({ productId }))).json()) as {
    version: number; variants: { id: string; lotVersion: number | null; priceRwf: number }[]; media: { uploadId: string }[];
  };
async function changeStock(productId: string, delta: number, expectedVersion?: number) {
  const variant = (await productView(productId)).variants[0]!;
  const response = await stockRoute.POST(vendorRequest(seller.session, "POST", `/api/v1/vendor/products/${productId}/stock`,
    { variantId: variant.id, expectedVersion: expectedVersion ?? variant.lotVersion ?? 1, delta }), params({ productId }));
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
async function staffPost(handler: unknown, path: string, body: unknown, routeParams: Record<string, string>) {
  const identity = await staffIdentity("OPERATIONS");
  const origin = process.env.APP_ORIGIN!;
  const response = await (handler as Handler)(new NextRequest(`${origin}/api/v1${path}`, {
    method: "POST", body: JSON.stringify(body),
    headers: { origin, "x-test-staff": `${identity.authUserId}:aal2`, "content-type": "application/json", "idempotency-key": key() },
  }), { params: Promise.resolve(routeParams) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}
async function staffGet(path: string) {
  const identity = await staffIdentity("OPERATIONS");
  const origin = process.env.APP_ORIGIN!;
  const response = await (queueRoute.GET as unknown as Handler)(new NextRequest(`${origin}/api/v1${path}`, {
    method: "GET", headers: { origin, "x-test-staff": `${identity.authUserId}:aal2` },
  }), { params: Promise.resolve({}) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (await response.json()) as Record<string, any>;
}
const decide = async (productId: string, decision: string, note?: string) => {
  const { version } = await db().product.findUniqueOrThrow({ where: { id: productId } });
  return staffPost(
    decisionRoute.POST,
    `/staff/moderation/${productId}/decision`,
    { expectedVersion: version, decision, checks: ALL_CHECKS, ...(note !== undefined && { note }), ...(decision === "SUSPEND" && { fdaConcern: false }) },
    { productId },
  );
};
const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error("expected a refusal");
};

describe("the founder's seller wording on the server (Task 5 and 6)", () => {
  it("an impossible stock change says 'Enter a valid stock change.'", async () => {
    const productId = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
    const result = await changeStock(productId, MAX_STOCK);
    expect(result).toMatchObject({ status: 422, body: { message: "Enter a valid stock change." } });
  });

  it("a member of a paused or closed shop is told access is paused, not that the shop needs approval", async () => {
    const ctx = await contextOf(seller);
    // Positive control: the approved shop may write.
    await expect(transaction((tx) => lockProductWriter(tx, ctx))).resolves.toMatchObject({ trusted: false });
    await db().seller.update({ where: { id: seller.sellerId }, data: { status: "SUSPENDED" } });
    expect(await refusal(transaction((tx) => lockProductWriter(tx, ctx)))).toMatchObject({
      code: "FORBIDDEN", message: "Your access to this shop is paused.",
    });
    await db().seller.update({ where: { id: seller.sellerId }, data: { status: "APPROVED", isActive: false } });
    expect((await refusal(transaction((tx) => lockProductWriter(tx, ctx)))).message).toBe("Your access to this shop is paused.");
    await db().seller.update({ where: { id: seller.sellerId }, data: { isActive: true } });
    await db().sellerMembership.update({ where: { id: seller.membershipId }, data: { isActive: false } });
    expect((await refusal(transaction((tx) => lockProductWriter(tx, ctx, "offers")))).message).toBe("Your access to this shop is paused.");
  });

  it("a shop that is not approved yet hears what it needs approval for", async () => {
    await db().seller.update({ where: { id: seller.sellerId }, data: { status: "DRAFT" } });
    // The step-up route lets a draft shop in (for its application code); the discount code needs approval.
    const ctx = await vendorFrom(vendorRequest(seller.session, "GET", "/api/v1/vendor/step-up"), { allowDraft: true });
    expect(await refusal(transaction((tx) => lockProductWriter(tx, ctx)))).toMatchObject({
      code: "FORBIDDEN", message: "Your shop needs approval to add products.",
    });
    expect((await refusal(transaction((tx) => lockProductWriter(tx, ctx, "offers")))).message).toBe("Your shop needs approval to run offers.");
  });
});

describe("final-review minors", () => {
  it("D2: listing a product with no stock creates its lot but records no empty receipt", async () => {
    const categoryId = (await db().category.findUniqueOrThrow({ where: { slug: "makeup" } })).id;
    const body = { title: "Empty shelf", brand: "Test", categoryId, description: "No stock yet.", photoUploadIds: [await uploadVendorPhoto(seller)], priceRwf: 9000, stock: 0 };
    const response = await listRoute.POST(vendorRequest(seller.session, "POST", "/api/v1/vendor/products", body), params({}));
    expect(response.status).toBe(201);
    const { productId } = (await response.json()) as { productId: string };
    const lots = await db().inventoryLot.findMany({ where: { variant: { productId } }, include: { movements: true } });
    expect(lots).toHaveLength(1);
    expect(lots[0]).toMatchObject({ quantityOnHand: 0, isVendorManaged: true, movements: [] });
    // Positive control: a listing with stock records its receipt.
    const stocked = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "Full shelf" });
    expect(await db().inventoryMovement.count({ where: { lot: { variant: { productId: stocked } }, type: "RECEIPT", onHandDelta: 3 } })).toBe(1);
  });

  it("D4: the decision says whether an e-mail to the seller was queued", async () => {
    installFakeStorage();
    const productId = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
    const approved = await decide(productId, "APPROVE");
    expect(approved).toMatchObject({ status: 200, body: { sellerNotified: true } });
    // No active owner and no shop contact address: nothing can be sent.
    await db().sellerMembership.update({ where: { id: seller.membershipId }, data: { isActive: false } });
    await db().seller.update({ where: { id: seller.sellerId }, data: { contactEmail: null } });
    const paused = await decide(productId, "SUSPEND", "Checking a customer report.");
    expect(paused).toMatchObject({ status: 200, body: { sellerNotified: false, product: { moderationState: "SUSPENDED" } } });
  });

  it("T4: a note over 500 characters gets a length message, separate from the sensitive-details message", async () => {
    const productId = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
    const long = await decide(productId, "REJECT", "a".repeat(501));
    expect(long.status).toBe(422);
    expect(long.body.fieldErrors).toEqual([{ field: "note", message: "Keep the note to 500 characters or fewer." }]);
    // The module says the same when it is called without the route's check.
    const { version } = await db().product.findUniqueOrThrow({ where: { id: productId } });
    expect(await refusal(decideModeration(await staffIdentity("OPERATIONS"), productId,
      { expectedVersion: version, decision: "REJECT", checks: {}, note: "a".repeat(501) }, key(), null))).toMatchObject({
      message: "Keep the note to 500 characters or fewer.",
    });
    // A phone number still gets the sensitive-details message.
    expect((await decide(productId, "REJECT", "Call 0788123456.")).body.fieldErrors).toEqual([
      { field: "note", message: expect.stringContaining("Do not include phone numbers") },
    ]);
    expect((await decide(productId, "REJECT", "a".repeat(500))).status).toBe(200);
  });

  it("T4: the queue leaves out archived products and orders decided tabs by the latest decision", async () => {
    const first = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "First sent back" });
    const second = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "Second sent back" });
    const archived = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)], { title: "Archived pending" });
    await db().product.update({ where: { id: archived }, data: { publishState: "ARCHIVED" } });
    expect((await staffGet("/staff/moderation")).items.map((i: { productId: string }) => i.productId)).toEqual([first, second]);
    // Sent back in the order second, then first: the latest decision comes first.
    expect((await decide(second, "REJECT", "Fix the label.")).status).toBe(200);
    expect((await decide(first, "REJECT", "Fix the label.")).status).toBe(200);
    await db().product.update({ where: { id: first }, data: { moderatedAt: new Date(Date.now() + 60_000) } });
    expect((await staffGet("/staff/moderation?state=REJECTED")).items.map((i: { productId: string }) => i.productId)).toEqual([first, second]);
    await db().product.update({ where: { id: second }, data: { moderatedAt: new Date(Date.now() + 120_000) } });
    expect((await staffGet("/staff/moderation?state=REJECTED")).items.map((i: { productId: string }) => i.productId)).toEqual([second, first]);
  });

  it("T2 and T4b: the edit audit keeps the prices and photos before and after", async () => {
    installFakeStorage();
    const cover = await uploadVendorPhoto(seller);
    const productId = await submitVendorProduct(seller, [cover]);
    await approveProduct(productId);
    const view = await productView(productId);
    const added = await uploadVendorPhoto(seller);
    const variant = view.variants[0]!;
    const response = await detail.PATCH(vendorRequest(seller.session, "PATCH", `/api/v1/vendor/products/${productId}`, {
      expectedSellerId: seller.sellerId, expectedVersion: view.version, variants: [{ id: variant.id, priceRwf: 17000 }], photoUploadIds: [added],
    }), params({ productId }));
    expect(response.status).toBe(200);
    const row = await db().auditEvent.findFirstOrThrow({ where: { entityId: productId, action: "VENDOR_PRODUCT_UPDATED" } });
    expect(row.beforeSummary).toMatchObject({ prices: [{ variantId: variant.id, priceRwf: 15000 }] });
    expect(row.afterSummary).toMatchObject({ prices: [{ variantId: variant.id, priceRwf: 17000 }], photosAdded: [added], photosRemoved: [cover] });
  });

  it("T4b: a Trusted shop removing a photo keeps the product live and queues a photo check", async () => {
    installFakeStorage();
    await db().seller.update({ where: { id: seller.sellerId }, data: { trustedAutoPublish: true } });
    const [cover, second] = [await uploadVendorPhoto(seller), await uploadVendorPhoto(seller)];
    const productId = await submitVendorProduct(seller, [cover, second]);
    expect(await db().product.findUniqueOrThrow({ where: { id: productId } })).toMatchObject({ publishState: "PUBLISHED" });
    const batches = await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: productId } });
    const { version } = await productView(productId);
    const response = await detail.PATCH(vendorRequest(seller.session, "PATCH", `/api/v1/vendor/products/${productId}`, {
      expectedSellerId: seller.sellerId, expectedVersion: version, photoUploadIds: [cover],
    }), params({ productId }));
    expect(await response.json()).toEqual({ moderationState: "APPROVED", reReview: false });
    expect(await db().product.findUniqueOrThrow({ where: { id: productId } })).toMatchObject({ publishState: "PUBLISHED", moderationState: "APPROVED" });
    expect(await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: productId } })).toBe(batches + 1);
  });

  it("T4b: a photo change on a sent-back product goes back for review and queues a photo check", async () => {
    installFakeStorage();
    const cover = await uploadVendorPhoto(seller);
    const productId = await submitVendorProduct(seller, [cover]);
    expect((await decide(productId, "REJECT", "Show the label.")).status).toBe(200);
    const batches = await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: productId } });
    const { version } = await productView(productId);
    const label = await uploadVendorPhoto(seller);
    const response = await detail.PATCH(vendorRequest(seller.session, "PATCH", `/api/v1/vendor/products/${productId}`, {
      expectedSellerId: seller.sellerId, expectedVersion: version, photoUploadIds: [cover, label],
    }), params({ productId }));
    expect(await response.json()).toEqual({ moderationState: "PENDING_REVIEW", reReview: true });
    expect(await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: productId } })).toBe(batches + 1);
  });

  it("T5: the versioned update refuses a lot that changed after the command read it", async () => {
    const productId = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
    const before = await db().inventoryLot.findFirstOrThrow({ where: { variant: { productId } } });
    beforeLotUpdate.hook = async (tx, lotId) => {
      await tx.$executeRaw`UPDATE commerce.inventory_lots SET version = version + 1 WHERE id = ${lotId}::uuid`;
    };
    expect(await changeStock(productId, 1, before.version)).toMatchObject({ status: 409, body: { code: "STOCK_CHANGED" } });
    beforeLotUpdate.hook = null;
    expect(await db().inventoryLot.findUniqueOrThrow({ where: { id: before.id } })).toMatchObject({ quantityOnHand: 3, version: before.version });
    // Positive control: without the concurrent change the same command goes through.
    expect((await changeStock(productId, 1, before.version)).status).toBe(200);
  });

  it("T6: a code for a steep discount is refused when the product already has an offer then", async () => {
    setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
    const productId = await submitVendorProduct(seller, [await uploadVendorPhoto(seller)]);
    await approveProduct(productId);
    const at = Date.now();
    const window = { startsAt: new Date(at - 60_000).toISOString(), endsAt: new Date(at + 86_400_000).toISOString() };
    const steep = { productId, percentOff: 60, previewConfirmed: true, ...window };
    const issue = () => stepUpRoute.POST(vendorRequest(seller.session, "POST", "/api/v1/vendor/step-up",
      { action: "VENDOR_STEEP_DISCOUNT", payload: steep, expectedSellerId: seller.sellerId }), params({}));
    // Positive control: with no other offer the code is issued.
    expect((await issue()).status).toBe(200);
    const offer = await vendorOffersRoute.POST(vendorRequest(seller.session, "POST", "/api/v1/vendor/promotions/offers",
      { productId, percentOff: 10, ...window, expectedSellerId: seller.sellerId }), params({}));
    expect(offer.status).toBe(201);
    const refused = await issue();
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ message: "This product already has an offer during that time." });
  });

  it("T7: a scheduled run too short for a photo page is logged once, and a payment-route run is not", async () => {
    const tooShort = () => vi.mocked(logEvent).mock.calls.filter(([, event]) => event === "media_page_run_too_short");
    vi.mocked(logEvent).mockClear();
    // Positive control: a scheduled run with room for a page, and a short after-response run, log nothing.
    await runDueJobs({ batchSize: 1, maxRuntimeMs: 40_000, scheduled: true });
    await runDueJobs({ batchSize: 1, maxRuntimeMs: 10_000 });
    expect(tooShort()).toHaveLength(0);
    await runDueJobs({ batchSize: 1, maxRuntimeMs: 5_000, scheduled: true });
    await runDueJobs({ batchSize: 1, maxRuntimeMs: 5_000, scheduled: true });
    expect(tooShort()).toEqual([["warn", "media_page_run_too_short", { maxRuntimeMs: 5_000, neededMs: 12_000 }]]);
  });
});
