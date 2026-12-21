import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import * as vendorDetailRoute from "@/app/api/v1/staff/vendors/[sellerId]/route";
import * as moderationDecisionRoute from "@/app/api/v1/staff/moderation/[productId]/decision/route";
import * as vendorProductsRoute from "@/app/api/v1/vendor/products/route";
import { POST as uploadIntent } from "@/app/api/v1/vendor/media/upload-intents/route";
import { PUT as uploadContent } from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import { POST as uploadFinalize } from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import { MODERATION_CHECKS } from "@/modules/catalog/moderation-checks";
import { now } from "@/modules/shared/clock";
import { TRUSTED_GUIDE } from "@/modules/staff/vendors";
import { db } from "@/server/db";
import { advanceSeconds, key, resetDatabase, seedShop } from "./harness";
import { approvedVendor, captureSql, params, vendorRequest } from "./vendor-helpers";

// Phase 2 M3a Task 6: split Trusted settings ("Products approved without review" vs "Faster payout"),
// advisory eligibility guide, and Rwanda FDA moderation pause removing auto-approval only.

type Role = "ADMIN" | "OPERATIONS" | "FINANCE" | "SUPPORT";
type Vendor = Awaited<ReturnType<typeof approvedVendor>>;
type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

const DAY_MS = 86_400_000;
const ALL_CHECKS = Object.fromEntries(MODERATION_CHECKS.map((check) => [check.id, true]));

let categoryId: string;
let firstPartyLocationId: string;
let activeTariffId: string;
let activeTariffVersion: number;
const staffCache = new Map<Role, { header: string; staffId: string }>();

async function staff(role: Role) {
  const cached = staffCache.get(role);
  if (cached) return cached;
  const authUserId = randomUUID();
  const member = await db().staffMember.create({
    data: {
      authUserId,
      email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`,
      displayName: `Test ${role}`,
      role,
    },
  });
  const entry = { header: `${authUserId}:aal2`, staffId: member.id };
  staffCache.set(role, entry);
  return entry;
}

async function call(
  handler: unknown,
  method: string,
  path: string,
  opts: { as?: Role; body?: unknown; params?: Record<string, string>; idem?: string } = {},
) {
  const origin = process.env.APP_ORIGIN!;
  const headers: Record<string, string> = { origin };
  if (opts.as) headers["x-test-staff"] = (await staff(opts.as)).header;
  if (method !== "GET") {
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = opts.idem ?? key();
  }
  const response = await (handler as Handler)(
    new NextRequest(`${origin}/api/v1${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    { params: Promise.resolve(opts.params ?? {}) },
  );
  const text = await response.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

async function uploadPhoto(vendor: Vendor) {
  const png = await sharp({ create: { width: 900, height: 900, channels: 3, background: "pink" } }).png().toBuffer();
  const req = (method: string, body?: unknown) => vendorRequest(vendor.session, method, "/api/v1/vendor/media", body);
  const started = await uploadIntent(req("POST", { purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: png.length }), params({}));
  const { uploadId } = (await started.json()) as { uploadId: string };
  expect((await uploadContent(req("PUT", png), params({ uploadId }))).status).toBe(200);
  expect((await uploadFinalize(req("POST", { alt: "Cream" }), params({ uploadId }))).status).toBe(200);
  return uploadId;
}

async function submitProduct(vendor: Vendor, title = "Glow Cream") {
  const photo = await uploadPhoto(vendor);
  const body = {
    title,
    brand: "Synthetic",
    categoryId,
    description: "Gentle everyday moisturizer.",
    photoUploadIds: [photo],
    priceRwf: 15000,
    stock: 5,
  };
  const response = await vendorProductsRoute.POST(
    vendorRequest(vendor.session, "POST", "/api/v1/vendor/products", body),
    params({}),
  );
  expect(response.status).toBe(201);
  return (await response.json()) as { productId: string; moderationState: string };
}

/**
 * Seeds one delivered third-party order slice (with its order, checkout, order line, payment
 * attempt and receipt) in a single transaction so deferred line-slice triggers are satisfied.
 * Optionally attaches a return record + return line on that delivered slice.
 */
let sliceSeq = 0;
const REF_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
function nextOrderReference() {
  sliceSeq += 1;
  const encode = (n: number) =>
    Array.from({ length: 4 }, (_, i) => REF_ALPHABET[Math.floor(n / REF_ALPHABET.length ** i) % REF_ALPHABET.length]).join("");
  return `BB-${encode(sliceSeq)}-${encode(sliceSeq * 7 + 13)}`;
}

async function seedDeliveredSlice(
  vendor: Vendor,
  variantId: string,
  sku: string,
  opts: { withReturn?: boolean; staffId?: string; deliveredAt?: Date } = {},
) {
  const at = opts.deliveredAt ?? now();
  const orderRef = nextOrderReference();
  const sliceRef = `${orderRef}-R1-1`;
  const staffMemberId = opts.withReturn ? (opts.staffId ?? (await staff("OPERATIONS")).staffId) : null;

  return db().$transaction(async (tx) => {
    const guestSession = await tx.guestSession.create({
      data: { tokenHash: `hash-${randomUUID()}`, expiresAt: new Date(at.getTime() + DAY_MS) },
    });
    const cart = await tx.cart.create({
      data: { guestSessionId: guestSession.id, state: "CONVERTED", expiresAt: new Date(at.getTime() + DAY_MS) },
    });
    const checkout = await tx.checkout.create({
      data: { cartId: cart.id, guestSessionId: guestSession.id, state: "CONVERTED", revision: 1, expiresAt: new Date(at.getTime() + DAY_MS) },
    });
    const quote = await tx.deliveryQuote.create({
      data: {
        checkoutId: checkout.id,
        checkoutRevision: 1,
        basketFingerprint: `fp-${randomUUID()}`,
        originLocationId: firstPartyLocationId,
        originVersion: 1,
        originLat: -1.95,
        originLng: 30.06,
        destinationLat: -1.95,
        destinationLng: 30.06,
        distanceMetres: 2000,
        amountRwf: 1500n,
        tariffId: activeTariffId,
        tariffVersion: activeTariffVersion,
        routeProvider: "FAKE",
        state: "USED",
        validUntil: new Date(at.getTime() + DAY_MS),
      },
    });
    const order = await tx.order.create({
      data: {
        reference: orderRef,
        checkoutId: checkout.id,
        guestSessionId: guestSession.id,
        sellerId: vendor.sellerId,
        state: "DELIVERED",
        paymentState: "PAID",
        snapshotRevision: 1,
        recipientName: "Test Customer",
        recipientPhone: "+250788000000",
        destinationLat: -1.95,
        destinationLng: 30.06,
        originLocationId: firstPartyLocationId,
        originVersion: 1,
        originLabel: "Shop",
        originLat: -1.95,
        originLng: 30.06,
        deliveryQuoteId: quote.id,
        tariffVersion: activeTariffVersion,
        distanceMetres: 2000,
        productsRwf: 15000n,
        deliveryRwf: 1500n,
        effectiveDeliveryRwf: 1500n,
        totalRwf: 16500n,
        dataOrigin: "SYNTHETIC_DEMO",
        paidAt: at,
        createdAt: at,
      },
    });
    const vendorOrder = await tx.vendorOrder.create({
      data: {
        orderId: order.id,
        snapshotRevision: 1,
        sellerId: vendor.sellerId,
        sellerType: "THIRD_PARTY",
        sliceIndex: 1,
        reference: sliceRef,
        state: "DELIVERED",
        subtotalRwf: 15000n,
        lineCount: 1,
        deliveredConfirmedAt: at,
        createdAt: at,
      },
    });
    const orderLine = await tx.orderLine.create({
      data: {
        orderId: order.id,
        snapshotRevision: 1,
        variantId,
        sku,
        title: "Glow Cream",
        attributes: {},
        unitPriceRwf: 15000n,
        quantity: 1,
        bundleSavingRwf: 0n,
        lineTotalRwf: 15000n,
      },
    });
    const attempt = await tx.paymentAttempt.create({
      data: {
        orderId: order.id,
        provider: "FAKE",
        providerDepositId: randomUUID(),
        orderSnapshotRevision: 1,
        amountRwf: 16500n,
        currency: "RWF",
        method: "MTN_MOMO_RWA",
        payerPhoneEncrypted: "enc:v1:phone",
        payerPhoneMasked: "+250 78* *** 000",
        state: "SUCCEEDED",
      },
    });
    const receipt = await tx.paymentReceipt.create({
      data: {
        attemptId: attempt.id,
        orderId: order.id,
        verifiedAmountRwf: 16500n,
        currency: "RWF",
        disposition: "APPLIED",
        evidenceRef: "test-ev",
        verifiedAt: at,
      },
    });
    if (opts.withReturn && staffMemberId) {
      const record = await tx.returnRecord.create({
        data: {
          orderId: order.id,
          receiptId: receipt.id,
          reason: "FAULTY",
          sealedAttested: false,
          disposition: "RETURN_TO_SELLER",
          collectionFeeRwf: 0n,
          deliveryRefundRwf: 0n,
          refundRwf: 15000n,
          recordedByStaffId: staffMemberId,
          idempotencyKey: `ret-${randomUUID()}`,
        },
      });
      await tx.returnLine.create({
        data: {
          returnRecordId: record.id,
          orderLineId: orderLine.id,
          vendorOrderId: vendorOrder.id,
          quantity: 1,
          firstUnit: 1,
          lastUnit: 1,
          netRwf: 13500n,
          commissionRwf: 1500n,
        },
      });
    }
    return { orderId: order.id, vendorOrderId: vendorOrder.id, orderLineId: orderLine.id, receiptId: receipt.id };
  });
}

beforeEach(async () => {
  await resetDatabase();
  staffCache.clear();
  const shop = await seedShop();
  categoryId = (await db().category.findUniqueOrThrow({ where: { slug: "makeup" } })).id;
  firstPartyLocationId = shop.location.id;
  const settings = await db().settingsVersion.findFirstOrThrow({ orderBy: { version: "desc" } });
  activeTariffId = settings.activeTariffId;
  activeTariffVersion = (await db().tariff.findUniqueOrThrow({ where: { id: activeTariffId } })).version;
});

describe("split Trusted settings: faster payout and auto-approval", () => {
  it("only ADMIN sets fast payout: OPERATIONS, FINANCE and SUPPORT get 403", async () => {
    const vendor = await approvedVendor();
    const patch = (body: Record<string, unknown>, as?: Role, idem?: string) =>
      call(vendorDetailRoute.PATCH, "PATCH", `/staff/vendors/${vendor.sellerId}`, {
        as,
        params: { sellerId: vendor.sellerId },
        body,
        idem,
      });

    const body = { expectedVersion: 1, reason: "Meets fast payout guide.", fastPayoutEnabled: true };
    expect((await patch(body)).status).toBe(401);
    for (const role of ["OPERATIONS", "FINANCE", "SUPPORT"] as const) {
      const denied = await patch(body, role);
      expect(denied.status, role).toBe(403);
    }
    expect(await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } })).toMatchObject({
      fastPayoutEnabled: false,
      version: 1,
    });

    const idem = key();
    const saved = await patch(body, "ADMIN", idem);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ fastPayoutEnabled: true, trustedAutoPublish: false, version: 2 });
    expect(await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } })).toMatchObject({
      fastPayoutEnabled: true,
      trustedAutoPublish: false,
      version: 2,
    });

    const fastAudit = await db().auditEvent.findMany({
      where: { entityId: vendor.sellerId, action: "SELLER_FAST_PAYOUT_CHANGED" },
    });
    expect(fastAudit).toHaveLength(1);
    expect(fastAudit[0]).toMatchObject({
      actorType: "STAFF",
      entityType: "seller",
      reason: "Meets fast payout guide.",
      beforeSummary: { fastPayoutEnabled: false },
      afterSummary: { fastPayoutEnabled: true },
    });

    // Idempotent replay writes no second audit row.
    const replay = await patch(body, "ADMIN", idem);
    expect(replay.status).toBe(200);
    expect(await db().auditEvent.count({ where: { entityId: vendor.sellerId, action: "SELLER_FAST_PAYOUT_CHANGED" } })).toBe(1);
  });

  it("the two settings are independent", async () => {
    const vendor = await approvedVendor();
    const patch = (body: Record<string, unknown>) =>
      call(vendorDetailRoute.PATCH, "PATCH", `/staff/vendors/${vendor.sellerId}`, {
        as: "ADMIN",
        params: { sellerId: vendor.sellerId },
        body,
      });

    // Enable faster payout only: products still require moderation review.
    const fastOnly = await patch({ expectedVersion: 1, reason: "Enable faster payout.", fastPayoutEnabled: true });
    expect(fastOnly.status).toBe(200);
    expect(fastOnly.body).toMatchObject({ fastPayoutEnabled: true, trustedAutoPublish: false, version: 2 });
    expect((await submitProduct(vendor, "Needs review cream")).moderationState).toBe("PENDING_REVIEW");

    // Enable auto-approval only: faster payout stays true, no extra SELLER_FAST_PAYOUT_CHANGED audit.
    const both = await patch({ expectedVersion: 2, reason: "Enable auto-approval.", trustedAutoPublish: true });
    expect(both.status).toBe(200);
    expect(both.body).toMatchObject({ fastPayoutEnabled: true, trustedAutoPublish: true, version: 3 });
    expect(await db().auditEvent.count({ where: { entityId: vendor.sellerId, action: "SELLER_FAST_PAYOUT_CHANGED" } })).toBe(1);
    expect((await submitProduct(vendor, "Auto approved cream")).moderationState).toBe("APPROVED");

    // Turn off faster payout: auto-approval stays true.
    const autoOnly = await patch({ expectedVersion: 3, reason: "Pause faster payout.", fastPayoutEnabled: false });
    expect(autoOnly.status).toBe(200);
    expect(autoOnly.body).toMatchObject({ fastPayoutEnabled: false, trustedAutoPublish: true, version: 4 });
    expect(await db().auditEvent.count({ where: { entityId: vendor.sellerId, action: "SELLER_FAST_PAYOUT_CHANGED" } })).toBe(2);
  });
});

describe("Rwanda FDA pause removes auto-approval only", () => {
  it("FDA pause removes auto-approval only: fastPayoutEnabled stays", async () => {
    const vendor = await approvedVendor();
    await db().seller.update({
      where: { id: vendor.sellerId },
      data: { trustedAutoPublish: true, fastPayoutEnabled: true },
    });
    const { productId } = await submitProduct(vendor, "Whitening serum");
    const product = await db().product.findUniqueOrThrow({ where: { id: productId } });
    expect(product.moderationState).toBe("APPROVED");

    const idem = key();
    const paused = await call(
      moderationDecisionRoute.POST,
      "POST",
      `/staff/moderation/${productId}/decision`,
      {
        as: "OPERATIONS",
        params: { productId },
        idem,
        body: {
          expectedVersion: product.version,
          decision: "SUSPEND",
          checks: {},
          note: "Possible banned ingredient flagged under Rwanda FDA rules.",
          fdaConcern: true,
        },
      },
    );
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({
      product: { id: productId, moderationState: "SUSPENDED", publishState: "DRAFT" },
      seller: { sellerId: vendor.sellerId, trustedAutoPublish: false },
    });

    const sellerRow = await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
    expect(sellerRow).toMatchObject({ trustedAutoPublish: false, fastPayoutEnabled: true });

    const removedAudit = await db().auditEvent.findMany({
      where: { entityType: "seller", entityId: vendor.sellerId, action: "SELLER_AUTO_APPROVAL_REMOVED" },
    });
    expect(removedAudit).toHaveLength(1);
    expect(removedAudit[0]).toMatchObject({
      actorType: "STAFF",
      reason: "Possible banned ingredient flagged under Rwanda FDA rules.",
      beforeSummary: { trustedAutoPublish: true },
      afterSummary: { trustedAutoPublish: false },
    });

    // Replaying with the same idempotency key does not duplicate the audit row.
    const replay = await call(
      moderationDecisionRoute.POST,
      "POST",
      `/staff/moderation/${productId}/decision`,
      {
        as: "OPERATIONS",
        params: { productId },
        idem,
        body: {
          expectedVersion: product.version,
          decision: "SUSPEND",
          checks: {},
          note: "Possible banned ingredient flagged under Rwanda FDA rules.",
          fdaConcern: true,
        },
      },
    );
    expect(replay.status).toBe(200);
    expect(
      await db().auditEvent.count({
        where: { entityType: "seller", entityId: vendor.sellerId, action: "SELLER_AUTO_APPROVAL_REMOVED" },
      }),
    ).toBe(1);

    // Next submission now goes to staff review.
    expect((await submitProduct(vendor, "Follow up cream")).moderationState).toBe("PENDING_REVIEW");
  });

  it("non-FDA pause keeps both", async () => {
    const vendor = await approvedVendor();
    await db().seller.update({
      where: { id: vendor.sellerId },
      data: { trustedAutoPublish: true, fastPayoutEnabled: true },
    });
    const { productId } = await submitProduct(vendor, "Moisturizer");
    const product = await db().product.findUniqueOrThrow({ where: { id: productId } });

    const paused = await call(
      moderationDecisionRoute.POST,
      "POST",
      `/staff/moderation/${productId}/decision`,
      {
        as: "OPERATIONS",
        params: { productId },
        body: {
          expectedVersion: product.version,
          decision: "SUSPEND",
          checks: {},
          note: "Paused while confirming updated packaging photo.",
          fdaConcern: false,
        },
      },
    );
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({
      product: { moderationState: "SUSPENDED" },
      seller: { trustedAutoPublish: true },
    });

    expect(await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } })).toMatchObject({
      trustedAutoPublish: true,
      fastPayoutEnabled: true,
    });
    expect(
      await db().auditEvent.count({
        where: { entityType: "seller", entityId: vendor.sellerId, action: "SELLER_AUTO_APPROVAL_REMOVED" },
      }),
    ).toBe(0);
  });

  it("FDA pause on a seller without auto-approval writes no removal audit and leaves seller version unchanged", async () => {
    const vendor = await approvedVendor();
    await db().seller.update({
      where: { id: vendor.sellerId },
      data: { trustedAutoPublish: false, fastPayoutEnabled: true },
    });
    const beforeSeller = await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
    const { productId } = await submitProduct(vendor, "Untrusted cream");
    const product = await db().product.findUniqueOrThrow({ where: { id: productId } });

    const paused = await call(
      moderationDecisionRoute.POST,
      "POST",
      `/staff/moderation/${productId}/decision`,
      {
        as: "OPERATIONS",
        params: { productId },
        body: {
          expectedVersion: product.version,
          decision: "SUSPEND",
          checks: {},
          note: "Flagged under Rwanda FDA criteria.",
          fdaConcern: true,
        },
      },
    );
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({
      product: { moderationState: "SUSPENDED" },
      seller: { trustedAutoPublish: false },
    });

    const afterSeller = await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
    expect(afterSeller).toMatchObject({
      trustedAutoPublish: false,
      fastPayoutEnabled: true,
      version: beforeSeller.version,
    });
    expect(
      await db().auditEvent.count({
        where: { entityType: "seller", entityId: vendor.sellerId, action: "SELLER_AUTO_APPROVAL_REMOVED" },
      }),
    ).toBe(0);
  });

  it("SUSPEND without fdaConcern is rejected with 422", async () => {
    const vendor = await approvedVendor();
    const { productId } = await submitProduct(vendor, "Missing flag cream");
    const product = await db().product.findUniqueOrThrow({ where: { id: productId } });

    const missingFlag = await call(
      moderationDecisionRoute.POST,
      "POST",
      `/staff/moderation/${productId}/decision`,
      {
        as: "OPERATIONS",
        params: { productId },
        body: {
          expectedVersion: product.version,
          decision: "SUSPEND",
          checks: {},
          note: "Paused without saying if FDA.",
        },
      },
    );
    expect(missingFlag.status).toBe(422);
    expect(missingFlag.body.fieldErrors).toContainEqual({
      field: "fdaConcern",
      message: expect.any(String),
    });
    expect(await db().product.findUniqueOrThrow({ where: { id: productId } })).toMatchObject({
      moderationState: "PENDING_REVIEW",
      version: product.version,
    });
  });
});

describe("trusted guide counts", () => {
  it("exports the exact guide thresholds and computes days, delivered orders, returned percent and 30-day pause window", async () => {
    expect(TRUSTED_GUIDE).toEqual({
      days: 60,
      deliveredOrders: 20,
      maxReturnedPercent: 5,
      pauseWindowDays: 30,
    });

    const vendor = await approvedVendor();
    const negSince = new Date(now().getTime() - 3 * DAY_MS);
    await db().seller.update({
      where: { id: vendor.sellerId },
      data: {
        createdAt: new Date(now().getTime() - 61 * DAY_MS),
        negativeBalanceSince: negSince,
      },
    });
    const { productId } = await submitProduct(vendor, "Guide cream");
    const variant = await db().variant.findFirstOrThrow({ where: { productId } });

    // 20 delivered slices, 1 with a return => returnedPercent = 5, meetsGuide = false (under 5% required).
    for (let i = 0; i < 20; i++) {
      await seedDeliveredSlice(vendor, variant.id, variant.sku, { withReturn: i === 0 });
    }

    const readDetail = () =>
      call(vendorDetailRoute.GET, "GET", `/staff/vendors/${vendor.sellerId}`, {
        as: "ADMIN",
        params: { sellerId: vendor.sellerId },
      });

    const atFivePercent = await readDetail();
    expect(atFivePercent.status).toBe(200);
    expect(atFivePercent.body).toMatchObject({
      fastPayoutEnabled: false,
      negativeBalanceSince: negSince.toISOString(),
      trustedGuide: {
        daysSelling: 61,
        deliveredOrders: 20,
        returnedPercent: 5,
        pausedInLast30Days: false,
        meetsGuide: false,
      },
    });

    // 21st delivered slice without a return drops returnedPercent below 5% => meetsGuide = true.
    await seedDeliveredSlice(vendor, variant.id, variant.sku, { withReturn: false });
    const underFive = await readDetail();
    expect(underFive.body.trustedGuide).toMatchObject({
      daysSelling: 61,
      deliveredOrders: 21,
      pausedInLast30Days: false,
      meetsGuide: true,
    });
    expect(underFive.body.trustedGuide.returnedPercent).toBeLessThan(5);

    // Pausing a product sets pausedInLast30Days = true and meetsGuide = false.
    const product = await db().product.findUniqueOrThrow({ where: { id: productId } });
    const paused = await call(
      moderationDecisionRoute.POST,
      "POST",
      `/staff/moderation/${productId}/decision`,
      {
        as: "OPERATIONS",
        params: { productId },
        body: { expectedVersion: product.version, decision: "SUSPEND", checks: {}, note: "Checking label.", fdaConcern: false },
      },
    );
    expect(paused.status).toBe(200);
    const afterPause = await readDetail();
    expect(afterPause.body.trustedGuide).toMatchObject({
      pausedInLast30Days: true,
      meetsGuide: false,
    });

    // Once 31 days have passed after the pause, pausedInLast30Days clears and meetsGuide returns to true.
    advanceSeconds(31 * 86_400);
    const afterWindow = await readDetail();
    expect(afterWindow.body.trustedGuide).toMatchObject({
      pausedInLast30Days: false,
      meetsGuide: true,
    });
  });
});

describe("strict bodies reject unknown fields", () => {
  it("rejects unknown fields with 422 on both commercial update and moderation decision", async () => {
    const vendor = await approvedVendor();
    const { productId } = await submitProduct(vendor, "Strict test cream");
    const product = await db().product.findUniqueOrThrow({ where: { id: productId } });

    const badCommercial = await call(
      vendorDetailRoute.PATCH,
      "PATCH",
      `/staff/vendors/${vendor.sellerId}`,
      {
        as: "ADMIN",
        params: { sellerId: vendor.sellerId },
        body: { expectedVersion: 1, reason: "Try extra field.", fastPayoutEnabled: true, extraField: true },
      },
    );
    expect(badCommercial.status).toBe(422);

    const badModeration = await call(
      moderationDecisionRoute.POST,
      "POST",
      `/staff/moderation/${productId}/decision`,
      {
        as: "OPERATIONS",
        params: { productId },
        body: {
          expectedVersion: product.version,
          decision: "SUSPEND",
          checks: {},
          note: "Check label.",
          fdaConcern: true,
          unknownField: "nope",
        },
      },
    );
    expect(badModeration.status).toBe(422);

    const badFdaType = await call(
      moderationDecisionRoute.POST,
      "POST",
      `/staff/moderation/${productId}/decision`,
      {
        as: "OPERATIONS",
        params: { productId },
        body: {
          expectedVersion: product.version,
          decision: "SUSPEND",
          checks: {},
          note: "Check label.",
          fdaConcern: "yes",
        },
      },
    );
    expect(badFdaType.status).toBe(422);

    const fdaOnApprove = await call(
      moderationDecisionRoute.POST,
      "POST",
      `/staff/moderation/${productId}/decision`,
      {
        as: "OPERATIONS",
        params: { productId },
        body: {
          expectedVersion: product.version,
          decision: "APPROVE",
          checks: ALL_CHECKS,
          fdaConcern: true,
        },
      },
    );
    expect(fdaOnApprove.status).toBe(422);
  });
});

describe("final fix wave: the FDA pause locks the seller before the product (C4)", () => {
  it("locks the seller, then the product, as the vendor product writer does", async () => {
    const vendor = await approvedVendor();
    await db().seller.update({ where: { id: vendor.sellerId }, data: { trustedAutoPublish: true } });
    const { productId } = await submitProduct(vendor, "Whitening serum");
    const product = await db().product.findUniqueOrThrow({ where: { id: productId } });
    await staff("OPERATIONS");
    const { queries, error } = await captureSql(() =>
      call(moderationDecisionRoute.POST, "POST", `/staff/moderation/${productId}/decision`, {
        as: "OPERATIONS",
        params: { productId },
        body: { expectedVersion: product.version, decision: "SUSPEND", checks: {}, note: "Possible banned ingredient flagged under Rwanda FDA rules.", fdaConcern: true },
      }).then((r) => expect(r.status).toBe(200)),
    );
    expect(error).toBeUndefined();
    const locks = queries.map((q) => q.query).filter((q) => /FOR UPDATE/.test(q));
    const sellerAt = locks.findIndex((q) => /FROM commerce\.sellers/.test(q));
    const productAt = locks.findIndex((q) => /FROM commerce\.products/.test(q));
    expect(sellerAt, locks.join("\n")).toBeGreaterThanOrEqual(0);
    expect(sellerAt, locks.join("\n")).toBeLessThan(productAt);
    expect(await db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } })).toMatchObject({ trustedAutoPublish: false });
  });
});
