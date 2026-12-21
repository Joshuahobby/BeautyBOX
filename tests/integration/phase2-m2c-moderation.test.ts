import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import * as products from "@/app/api/v1/vendor/products/route";
import * as detail from "@/app/api/v1/vendor/products/[productId]/route";
import { POST as intent } from "@/app/api/v1/vendor/media/upload-intents/route";
import { PUT as content } from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import { POST as finalize } from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import * as queueRoute from "@/app/api/v1/staff/moderation/route";
import * as itemRoute from "@/app/api/v1/staff/moderation/[productId]/route";
import * as decisionRoute from "@/app/api/v1/staff/moderation/[productId]/decision/route";
import * as vendorDetailRoute from "@/app/api/v1/staff/vendors/[sellerId]/route";
import {
  bulkSetPublication, getStaffProduct, replaceProductDraft, setPublication, type ProductDraftInput, type StaffProductView,
} from "@/modules/catalog/admin";
import { flagTerms, MODERATION_CHECKS, MODERATION_CHECKS_VERSION } from "@/modules/catalog/moderation-checks";
import type { StaffIdentity } from "@/modules/staff/identity";
import { VENDOR_PUSH_EVENTS } from "@/modules/vendors/push";
import { db } from "@/server/db";
import { expectDomainError, key, resetDatabase, seedShop, type Shop } from "./harness";
import { approvedVendor, params, vendorRequest } from "./vendor-helpers";

// Staff → Moderation (Phase 2 M2c, Task 4): the review queue and decisions against the Rwanda FDA
// checks, trusted auto-publish, the publication guard on Staff → Catalog, vendor stock counting for
// publication, resubmission after a rejection, and the staff photo attach guard. Synthetic data only.

type Role = "ADMIN" | "OPERATIONS" | "FINANCE" | "SUPPORT";
type Vendor = Awaited<ReturnType<typeof approvedVendor>>;
type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

let shop: Shop;
let categoryId: string;
let seller: Vendor;
const staffHeaders = new Map<Role, { header: string; identity: StaffIdentity }>();
const ALL_CHECKS = Object.fromEntries(MODERATION_CHECKS.map((check) => [check.id, true]));

async function staff(role: Role) {
  const known = staffHeaders.get(role);
  if (known) return known;
  const authUserId = randomUUID();
  const m = await db().staffMember.create({
    data: { authUserId, email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`, displayName: `Test ${role}`, role },
  });
  const value = {
    header: `${authUserId}:aal2`,
    identity: { staffId: m.id, authUserId, role: m.role, displayName: m.displayName, email: m.email, roleVersion: m.roleVersion },
  };
  staffHeaders.set(role, value);
  return value;
}

async function call(handler: unknown, method: string, path: string, opts: { as: Role; body?: unknown; params?: Record<string, string>; idem?: string }) {
  const origin = process.env.APP_ORIGIN!;
  const headers: Record<string, string> = { origin, "x-test-staff": (await staff(opts.as)).header };
  if (method !== "GET") {
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = opts.idem ?? key();
  }
  const response = await (handler as Handler)(
    new NextRequest(`${origin}/api/v1${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
    { params: Promise.resolve(opts.params ?? {}) },
  );
  const text = await response.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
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

async function submitProduct(vendor: Vendor, overrides: Record<string, unknown> = {}, idem = randomUUID()) {
  const photo = await upload(vendor);
  const body = { title: "Crème Éclat", brand: "Test", categoryId, description: "A gentle test cream.", photoUploadIds: [photo], priceRwf: 15000, stock: 3, ...overrides };
  const response = await products.POST(vendorRequest(vendor.session, "POST", "/api/v1/vendor/products", body, idem), params({}));
  expect(response.status).toBe(201);
  return { ...((await response.json()) as { productId: string; moderationState: string }), body, idem };
}

const vendorPatch = (vendor: Vendor, productId: string, body: unknown, idem?: string) =>
  detail.PATCH(vendorRequest(vendor.session, "PATCH", `/api/v1/vendor/products/${productId}`, body, idem), params({ productId }));
const productRow = (id: string) => db().product.findUniqueOrThrow({ where: { id }, include: { media: true } });
const decide = (productId: string, body: Record<string, unknown>, as: Role = "OPERATIONS", idem?: string) =>
  call(decisionRoute.POST, "POST", `/staff/moderation/${productId}/decision`, { as, body, params: { productId }, idem });

async function approve(productId: string) {
  const version = (await productRow(productId)).version;
  const result = await decide(productId, { expectedVersion: version, decision: "APPROVE", checks: ALL_CHECKS });
  expect(result.status).toBe(200);
  return result;
}

beforeEach(async () => {
  await resetDatabase();
  staffHeaders.clear();
  shop = await seedShop();
  categoryId = (await db().category.findUniqueOrThrow({ where: { slug: "makeup" } })).id;
  seller = await approvedVendor();
});

describe("staff moderation decisions", () => {
  it("approves only with every check ticked", async () => {
    const { productId } = await submitProduct(seller);
    const version = (await productRow(productId)).version;
    const missing = await decide(productId, { expectedVersion: version, decision: "APPROVE", checks: { ...ALL_CHECKS, NO_MEDICAL_CLAIMS: false } });
    expect(missing.status).toBe(422);
    expect(missing.body.fieldErrors).toEqual([{ field: "checks.NO_MEDICAL_CLAIMS", message: expect.any(String) }]);
    expect((await decide(productId, { expectedVersion: version, decision: "APPROVE", checks: {} })).status).toBe(422);
    expect((await decide(productId, { expectedVersion: version, decision: "APPROVE", checks: { ...ALL_CHECKS, OTHER: true } })).status).toBe(422);
    expect(await productRow(productId)).toMatchObject({ moderationState: "PENDING_REVIEW", publishState: "DRAFT" });

    const idem = key();
    const ok = await decide(productId, { expectedVersion: version, decision: "APPROVE", checks: ALL_CHECKS }, "OPERATIONS", idem);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ product: { id: productId, moderationState: "APPROVED", publishState: "PUBLISHED" }, publicationErrors: [] });
    // A retry with the same key changes nothing more.
    expect((await decide(productId, { expectedVersion: version, decision: "APPROVE", checks: ALL_CHECKS }, "OPERATIONS", idem)).status).toBe(200);
    const ops = (await staff("OPERATIONS")).identity;
    const row = await productRow(productId);
    expect(row).toMatchObject({
      moderationState: "APPROVED", publishState: "PUBLISHED", publishedAt: expect.any(Date), moderatedByStaffId: ops.staffId,
      moderatedAt: expect.any(Date), contentReviewedBy: ops.staffId, imageRightsConfirmedBy: ops.staffId, version: version + 1,
      moderationChecks: { version: MODERATION_CHECKS_VERSION, checks: ALL_CHECKS },
    });
    expect(row.media.map((m) => m.reviewState)).toEqual(["APPROVED"]);
    expect(await db().auditEvent.count({ where: { entityId: productId, action: "PRODUCT_MODERATION_APPROVED", actorType: "STAFF" } })).toBe(1);
    expect(await db().vendorNotification.findMany({ where: { sellerId: seller.sellerId }, select: { eventType: true } })).toEqual([{ eventType: "VENDOR_PRODUCT_APPROVED" }]);
    expect(await db().outboxJob.count({ where: { type: "VENDOR_PUSH_SEND" } })).toBe(1);
    expect(await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: productId } })).toBe(1);
    // The decision cannot be taken twice.
    expect((await decide(productId, { expectedVersion: version + 1, decision: "APPROVE", checks: ALL_CHECKS })).status).toBe(409);
  });

  it("an approved product without stock stays a draft and the reviewer sees why", async () => {
    const { productId } = await submitProduct(seller, { stock: 0 });
    const result = await approve(productId);
    expect(result.body).toMatchObject({ product: { moderationState: "APPROVED", publishState: "DRAFT" }, publicationErrors: ["NO_VERIFIED_STOCK"] });
    expect(await productRow(productId)).toMatchObject({ moderationState: "APPROVED", publishState: "DRAFT" });
  });

  it("rejection unpublishes, notes the reason and notifies the seller", async () => {
    const { productId } = await submitProduct(seller);
    await approve(productId);
    const version = (await productRow(productId)).version;
    expect((await decide(productId, { expectedVersion: version, decision: "REJECT", checks: {} })).status).toBe(422);
    expect((await decide(productId, { expectedVersion: version, decision: "REJECT", checks: {}, note: "   " })).status).toBe(422);
    const note = "Add a clear photo of the label with the expiry date.";
    const rejected = await decide(productId, { expectedVersion: version, decision: "REJECT", checks: {}, note });
    expect(rejected.status).toBe(200);
    expect(await productRow(productId)).toMatchObject({ moderationState: "REJECTED", publishState: "DRAFT", publishedAt: null, moderationNote: note });
    expect(await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: productId } })).toBe(2);
    expect((await db().vendorNotification.findMany({ where: { sellerId: seller.sellerId }, orderBy: { createdAt: "asc" } })).map((n) => n.eventType))
      .toEqual(["VENDOR_PRODUCT_APPROVED", "VENDOR_PRODUCT_CHANGES_NEEDED"]);
    expect(await db().auditEvent.findFirst({ where: { entityId: productId, action: "PRODUCT_MODERATION_REJECTED" } })).toMatchObject({ reason: note });
    // The seller sees the note.
    const own = await detail.GET(vendorRequest(seller.session, "GET", `/api/v1/vendor/products/${productId}`), params({ productId }));
    expect(await own.json()).toMatchObject({ moderationState: "REJECTED", moderationNote: note });
  });

  it("suspension unpublishes, notifies the seller and blocks seller edits until staff act", async () => {
    const { productId } = await submitProduct(seller);
    await approve(productId);
    const version = (await productRow(productId)).version;
    const note = "Paused while we check a customer report.";
    expect((await decide(productId, { expectedVersion: version, decision: "SUSPEND", checks: {}, note, fdaConcern: false })).status).toBe(200);
    expect(await productRow(productId)).toMatchObject({ moderationState: "SUSPENDED", publishState: "DRAFT", moderationNote: note });
    expect(await db().vendorNotification.count({ where: { sellerId: seller.sellerId, eventType: "VENDOR_PRODUCT_SUSPENDED" } })).toBe(1);
    const edit = await vendorPatch(seller, productId, { expectedVersion: version + 1, title: "Renamed" });
    expect(edit.status).toBe(409);
    expect(await productRow(productId)).toMatchObject({ moderationState: "SUSPENDED", title: "Crème Éclat" });
    // Staff can reinstate it by approving again with the checks.
    await approve(productId);
    expect(await productRow(productId)).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED" });
  });

  it("lists the queue oldest first, shows flagged words and hides first-party products", async () => {
    const first = await submitProduct(seller, { title: "Glow serum", description: "Cures acne with hydroquinone." });
    const second = await submitProduct(seller, { title: "Night cream" });
    const queue = await call(queueRoute.GET, "GET", "/staff/moderation", { as: "ADMIN" });
    expect(queue.status).toBe(200);
    expect(queue.body.items.map((item: { productId: string }) => item.productId)).toEqual([first.productId, second.productId]);
    expect(queue.body.items[0]).toMatchObject({ shopName: "Test shop", title: "Glow serum", moderationState: "PENDING_REVIEW", flaggedTerms: ["hydroquinone", "cure"] });
    const page = await call(queueRoute.GET, "GET", `/staff/moderation?limit=1`, { as: "ADMIN" });
    expect(page.body).toMatchObject({ items: [{ productId: first.productId }], nextCursor: first.productId });
    const next = await call(queueRoute.GET, "GET", `/staff/moderation?limit=1&cursor=${first.productId}`, { as: "ADMIN" });
    expect(next.body.items.map((item: { productId: string }) => item.productId)).toEqual([second.productId]);
    expect((await call(queueRoute.GET, "GET", "/staff/moderation?state=REJECTED", { as: "ADMIN" })).body.items).toEqual([]);
    expect((await call(queueRoute.GET, "GET", "/staff/moderation?state=APPROVEDX", { as: "ADMIN" })).status).toBe(422);

    const item = await call(itemRoute.GET, "GET", `/staff/moderation/${first.productId}`, { as: "OPERATIONS", params: { productId: first.productId } });
    expect(item.status).toBe(200);
    expect(item.body).toMatchObject({
      product: { id: first.productId, title: "Glow serum", moderationState: "PENDING_REVIEW" },
      seller: { sellerId: seller.sellerId, shopName: "Test shop", trustedAutoPublish: false },
      checks: MODERATION_CHECKS.map((check) => ({ id: check.id, label: check.label })),
      flaggedTerms: ["hydroquinone", "cure"],
      photos: [{ url: expect.stringContaining("/media/products/") }],
      decisions: ["APPROVE", "REJECT", "SUSPEND"],
    });
    const firstParty = (await db().variant.findUniqueOrThrow({ where: { id: shop.cleanser.id } })).productId;
    for (const productId of [firstParty, randomUUID(), "not-a-uuid"]) {
      expect((await call(itemRoute.GET, "GET", `/staff/moderation/${productId}`, { as: "ADMIN", params: { productId } })).status).toBe(404);
      expect((await decide(productId, { expectedVersion: 1, decision: "SUSPEND", checks: {}, note: "x", fdaConcern: false }, "ADMIN")).status).toBe(404);
    }
  });

  it("SUPPORT and FINANCE get 403 on moderation routes", async () => {
    const { productId } = await submitProduct(seller);
    for (const as of ["SUPPORT", "FINANCE"] as const) {
      expect((await call(queueRoute.GET, "GET", "/staff/moderation", { as })).status).toBe(403);
      expect((await call(itemRoute.GET, "GET", `/staff/moderation/${productId}`, { as, params: { productId } })).status).toBe(403);
      expect((await decide(productId, { expectedVersion: 1, decision: "APPROVE", checks: ALL_CHECKS }, as)).status).toBe(403);
    }
    expect(await productRow(productId)).toMatchObject({ moderationState: "PENDING_REVIEW" });
    for (const as of ["ADMIN", "OPERATIONS"] as const) {
      expect((await call(queueRoute.GET, "GET", "/staff/moderation", { as })).status).toBe(200);
    }
  });
});

describe("trusted sellers", () => {
  it("trusted seller submission is approved by the system with an audit row", async () => {
    await db().seller.update({ where: { id: seller.sellerId }, data: { trustedAutoPublish: true } });
    const receipt = await submitProduct(seller);
    expect(receipt.moderationState).toBe("APPROVED");
    // A replay reports the decision that was made, not a fixed state.
    const replay = await products.POST(vendorRequest(seller.session, "POST", "/api/v1/vendor/products", receipt.body, receipt.idem), params({}));
    expect(await replay.json()).toEqual({ productId: receipt.productId, moderationState: "APPROVED" });
    const row = await productRow(receipt.productId);
    expect(row).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED", moderatedByStaffId: null, moderatedAt: expect.any(Date),
      contentReviewedAt: expect.any(Date), imageRightsConfirmedAt: expect.any(Date), moderationChecks: { version: MODERATION_CHECKS_VERSION, decidedBy: "SYSTEM" } });
    expect(row.media.map((m) => m.reviewState)).toEqual(["APPROVED"]);
    const audits = await db().auditEvent.findMany({ where: { entityId: receipt.productId, action: "PRODUCT_MODERATION_AUTO_APPROVED" } });
    expect(audits).toMatchObject([{ actorType: "SYSTEM", actorId: null, afterSummary: { moderationState: "APPROVED", decidedBy: "SYSTEM", reason: "TRUSTED_SELLER" } }]);
  });

  it("a trusted shop's edit to an approved product is auto-approved", async () => {
    await db().seller.update({ where: { id: seller.sellerId }, data: { trustedAutoPublish: true } });
    const { productId } = await submitProduct(seller);
    const before = await productRow(productId);
    const edit = await vendorPatch(seller, productId, { expectedVersion: before.version, title: "New name" });
    expect(await edit.json()).toEqual({ moderationState: "APPROVED", reReview: false });
    expect(await productRow(productId)).toMatchObject({ title: "New name", moderationState: "APPROVED", publishState: "PUBLISHED", version: before.version + 1 });
    expect(await db().auditEvent.count({ where: { entityId: productId, action: "PRODUCT_MODERATION_AUTO_APPROVED" } })).toBe(2);
    // The version the seller holds is still the current one.
    expect((await vendorPatch(seller, productId, { expectedVersion: before.version + 1, brand: "Other" })).status).toBe(200);
  });

  it("seller cannot change trustedAutoPublish; OPERATIONS cannot either; ADMIN can", async () => {
    const { productId } = await submitProduct(seller);
    const photo = await upload(seller);
    const own = { title: "Crème", brand: "Test", categoryId, description: "Cream", photoUploadIds: [photo], priceRwf: 15000, stock: 3 };
    expect((await products.POST(vendorRequest(seller.session, "POST", "/api/v1/vendor/products", { ...own, trustedAutoPublish: true }), params({}))).status).toBe(422);
    expect((await vendorPatch(seller, productId, { expectedVersion: 1, trustedAutoPublish: true })).status).toBe(422);
    const sellerRow = () => db().seller.findUniqueOrThrow({ where: { id: seller.sellerId } });
    const body = (version: number) => ({ expectedVersion: version, reason: "Founding partner.", trustedAutoPublish: true });
    const ops = await call(vendorDetailRoute.PATCH, "PATCH", `/staff/vendors/${seller.sellerId}`, { as: "OPERATIONS", body: body((await sellerRow()).version), params: { sellerId: seller.sellerId } });
    expect(ops.status).toBe(403);
    expect(await sellerRow()).toMatchObject({ trustedAutoPublish: false });
    const admin = await call(vendorDetailRoute.PATCH, "PATCH", `/staff/vendors/${seller.sellerId}`, { as: "ADMIN", body: body((await sellerRow()).version), params: { sellerId: seller.sellerId } });
    expect(admin.status).toBe(200);
    expect(await sellerRow()).toMatchObject({ trustedAutoPublish: true });
    expect((await submitProduct(seller)).moderationState).toBe("APPROVED");
  });
});

describe("resubmission after a rejection", () => {
  async function rejected() {
    const { productId } = await submitProduct(seller);
    const version = (await productRow(productId)).version;
    expect((await decide(productId, { expectedVersion: version, decision: "REJECT", checks: {}, note: "Show the label." })).status).toBe(200);
    return productRow(productId);
  }

  it("a text edit to a REJECTED product returns it to review with a fresh submission time", async () => {
    const before = await rejected();
    const edit = await vendorPatch(seller, before.id, { expectedVersion: before.version, description: "Now with the label." });
    expect(await edit.json()).toEqual({ moderationState: "PENDING_REVIEW", reReview: true });
    const after = await productRow(before.id);
    expect(after).toMatchObject({ moderationState: "PENDING_REVIEW", publishState: "DRAFT", moderationNote: null });
    expect(after.moderationSubmittedAt!.getTime()).toBeGreaterThanOrEqual(before.moderationSubmittedAt!.getTime());
    expect(after.moderationSubmittedAt).not.toEqual(before.moderationSubmittedAt);
  });

  it("a price edit to a REJECTED product also returns it to review", async () => {
    const before = await rejected();
    const variant = await db().variant.findFirstOrThrow({ where: { productId: before.id } });
    const edit = await vendorPatch(seller, before.id, { expectedVersion: before.version, variants: [{ id: variant.id, priceRwf: 14000 }] });
    expect(await edit.json()).toEqual({ moderationState: "PENDING_REVIEW", reReview: true });
    expect(await productRow(before.id)).toMatchObject({ moderationState: "PENDING_REVIEW" });
  });

  it("a trusted shop's edit to a rejected product goes back to review, not auto-approved", async () => {
    await db().seller.update({ where: { id: seller.sellerId }, data: { trustedAutoPublish: true } });
    const { productId } = await submitProduct(seller, { description: "Cures acne." });
    const approved = await productRow(productId);
    expect(approved).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED" });
    expect((await decide(productId, { expectedVersion: approved.version, decision: "REJECT", checks: {}, note: "Remove the claim." })).status).toBe(200);
    const before = await productRow(productId);
    expect(before).toMatchObject({ moderationState: "REJECTED", publishState: "DRAFT" });

    // A trivial price change cannot undo the rejection.
    const variant = await db().variant.findFirstOrThrow({ where: { productId } });
    const price = await vendorPatch(seller, productId, { expectedVersion: before.version, variants: [{ id: variant.id, priceRwf: Number(variant.priceRwf) + 1 }] });
    expect(await price.json()).toEqual({ moderationState: "PENDING_REVIEW", reReview: true });
    const after = await productRow(productId);
    expect(after).toMatchObject({ description: "Cures acne.", moderationState: "PENDING_REVIEW", publishState: "DRAFT", moderationNote: null });
    expect(after.moderationSubmittedAt!.getTime()).toBeGreaterThan(before.moderationSubmittedAt!.getTime());

    // Nor can a text change while it waits for staff.
    const text = await vendorPatch(seller, productId, { expectedVersion: after.version, description: "Fixed." });
    expect(await text.json()).toEqual({ moderationState: "PENDING_REVIEW", reReview: false });
    expect(await productRow(productId)).toMatchObject({ moderationState: "PENDING_REVIEW", publishState: "DRAFT" });
    expect(await db().auditEvent.count({ where: { entityId: productId, action: "PRODUCT_MODERATION_AUTO_APPROVED" } })).toBe(1);
  });

  it("replays a trusted shop's text resubmission as pending even after staff approve it", async () => {
    await db().seller.update({ where: { id: seller.sellerId }, data: { trustedAutoPublish: true } });
    const before = await rejected();
    const idem = randomUUID();
    const edit = () => vendorPatch(seller, before.id, { expectedVersion: before.version, description: "Fixed." }, idem);
    const pending = { moderationState: "PENDING_REVIEW", reReview: true };
    expect(await (await edit()).json()).toEqual(pending);
    const after = await productRow(before.id);
    expect(after).toMatchObject({ moderationState: "PENDING_REVIEW", publishState: "DRAFT" });
    expect(after.moderationSubmittedAt!.getTime()).toBeGreaterThan(before.moderationSubmittedAt!.getTime());

    await approve(before.id);
    expect(await (await edit()).json()).toEqual(pending);
    expect(await productRow(before.id)).toMatchObject({ moderationState: "APPROVED", publishState: "PUBLISHED", moderationChecks: { decidedBy: "STAFF" } });
  });
});

describe("publication guard on Staff → Catalog", () => {
  it("staff cannot publish a pending third-party product from the catalog screen", async () => {
    const { productId } = await submitProduct(seller);
    const ops = (await staff("OPERATIONS")).identity;
    const view = await getStaffProduct(productId);
    expect(view.publicationErrors).toContain("MODERATION_REQUIRED");
    const blocked = (await expectDomainError(
      setPublication(ops, productId, { expectedVersion: view.version, state: "PUBLISHED", reason: "Try" }, key(), null),
      "PUBLICATION_BLOCKED",
    )) as { fieldErrors: unknown[] };
    expect(blocked.fieldErrors).toContainEqual({ field: "publication", message: "MODERATION_REQUIRED" });
    expect(await productRow(productId)).toMatchObject({ publishState: "DRAFT", moderationState: "PENDING_REVIEW" });
  });

  it("bulk publish skips unapproved third-party products with MODERATION_REQUIRED", async () => {
    const pending = await submitProduct(seller);
    const approved = await submitProduct(seller, { title: "Approved cream", stock: 0 });
    await approve(approved.productId);
    await db().inventoryLot.updateMany({ where: { variant: { productId: approved.productId } }, data: { quantityOnHand: 2 } });
    const draft = (await db().variant.findUniqueOrThrow({ where: { id: shop.draft.id } })).productId;
    const ops = (await staff("OPERATIONS")).identity;
    const results = await bulkSetPublication(ops, { productIds: [pending.productId, approved.productId, draft], state: "PUBLISHED", reason: "Bulk" }, key(), null);
    expect(results[0]).toMatchObject({ productId: pending.productId, ok: false, code: "PUBLICATION_BLOCKED" });
    expect(results[0]!.ok === false && results[0]!.fieldErrors).toContainEqual({ field: "publication", message: "MODERATION_REQUIRED" });
    expect(results[1]).toMatchObject({ productId: approved.productId, ok: true, publishState: "PUBLISHED" });
    // A first-party product is never asked for moderation.
    expect(results[2]!.ok === false && results[2]!.fieldErrors.map((e) => e.message)).not.toContain("MODERATION_REQUIRED");
    expect(await productRow(pending.productId)).toMatchObject({ publishState: "DRAFT" });
  });

  it("vendor stock at the seller's own location counts for publication", async () => {
    const { productId } = await submitProduct(seller, { stock: 4 });
    const view = await getStaffProduct(productId);
    expect(view.variants).toMatchObject([{ available: 4 }]);
    expect(view.publicationErrors).not.toContain("NO_VERIFIED_STOCK");
    // Stock at a location the seller cannot dispatch from does not count.
    await db().dispatchLocation.update({ where: { id: seller.locationId }, data: { approvalState: "PROPOSED" } });
    expect((await getStaffProduct(productId)).publicationErrors).toContain("NO_VERIFIED_STOCK");
  });
});

describe("staff photo attach guard", () => {
  const draftOf = (view: StaffProductView, extraKey: string): ProductDraftInput => ({
    title: view.product.title, slug: view.product.slug, brand: view.product.brand, categoryId: view.categoryId,
    description: view.product.description || "Test",
    variants: view.variants.map((v) => ({ id: v.id, sku: v.sku, attributes: v.attributes, priceRwf: v.priceRwf, isActive: v.isActive })),
    media: [...view.media.map((m) => ({ storageKey: m.storageKey, alt: m.alt, variantId: m.variantId, sortOrder: m.sortOrder })),
      { storageKey: extraKey, alt: "Photo", variantId: null, sortOrder: view.media.length }],
    contentReviewed: false, imageRightsConfirmed: false, isSynthetic: view.isSynthetic,
  });

  it("staff cannot attach seller A's unattached upload to a first-party product or to seller B's product", async () => {
    const sellerB = await approvedVendor();
    const { productId: productB } = await submitProduct(sellerB);
    const uploadA = await upload(seller);
    const storageKey = (await db().mediaUpload.findUniqueOrThrow({ where: { id: uploadA } })).storageKey!;
    const ops = (await staff("OPERATIONS")).identity;
    const firstParty = (await db().variant.findUniqueOrThrow({ where: { id: shop.cleanser.id } })).productId;
    for (const productId of [firstParty, productB]) {
      const view = await getStaffProduct(productId);
      await expectDomainError(replaceProductDraft(ops, productId, { expectedVersion: view.version, draft: draftOf(view, storageKey) }, key(), null), "VALIDATION_ERROR");
    }
    expect(await db().productMedia.count({ where: { storageKey } })).toBe(0);
    // Positive control: the same upload can go on seller A's own product.
    const { productId: productA } = await submitProduct(seller);
    const view = await getStaffProduct(productA);
    await replaceProductDraft(ops, productA, { expectedVersion: view.version, draft: draftOf(view, storageKey) }, key(), null);
    expect(await db().productMedia.findUniqueOrThrow({ where: { storageKey } })).toMatchObject({ productId: productA });
  });
});

describe("moderation helpers", () => {
  it("flags words for the reviewer without deciding", () => {
    expect(flagTerms("Cures acne. Contains HYDROQUINONE and mercury; a steroid cream that treats spots.")).toEqual(
      ["hydroquinone", "mercury", "steroid", "cure", "treat"],
    );
    expect(flagTerms("A gentle cream for everyday glow.")).toEqual([]);
  });

  it("pushes the product decisions to the seller app", () => {
    for (const event of ["VENDOR_PRODUCT_APPROVED", "VENDOR_PRODUCT_CHANGES_NEEDED", "VENDOR_PRODUCT_SUSPENDED"]) {
      expect(VENDOR_PUSH_EVENTS.has(event as never), event).toBe(true);
    }
  });
});
