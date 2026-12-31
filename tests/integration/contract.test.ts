import { HOURS_PRESETS } from "@/lib/weekly-hours";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import sharp from "sharp";
import { db } from "@/server/db";
import { GUEST_COOKIE } from "@/modules/session/guest-session";
import { orderCookieName } from "@/modules/orders/access";
import { DisabledEmailAdapter, FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { FakeSmsAdapter } from "@/adapters/sms/fake";
import * as categories from "@/app/api/v1/catalog/categories/route";
import * as products from "@/app/api/v1/catalog/products/route";
import * as productBySlug from "@/app/api/v1/catalog/products/[slug]/route";
import * as sessionRoute from "@/app/api/v1/session/route";
import * as cart from "@/app/api/v1/cart/route";
import * as cartSync from "@/app/api/v1/cart/sync/route";
import * as mobileApp from "@/app/api/v1/mobile-app/route";
import * as mobilePayment from "@/app/api/v1/mobile-app/payment/route";
import * as alerts from "@/app/api/v1/mobile-app/alerts/route";
import * as cartBuyNow from "@/app/api/v1/cart/buy-now/route";
import * as cartLines from "@/app/api/v1/cart/lines/route";
import * as cartLine from "@/app/api/v1/cart/lines/[variantId]/route";
import * as cartSavedRestore from "@/app/api/v1/cart/saved/restore/route";
import * as cartSaveShop from "@/app/api/v1/cart/save-shop/route";
import * as shops from "@/app/api/v1/shops/route";
import * as shopBySlug from "@/app/api/v1/shops/[slug]/route";
import * as vendorMoney from "@/app/api/v1/vendor/money/route";
import * as checkouts from "@/app/api/v1/checkouts/route";
import * as checkout from "@/app/api/v1/checkouts/[checkoutId]/route";
import * as quotes from "@/app/api/v1/checkouts/[checkoutId]/quotes/route";
import * as methods from "@/app/api/v1/payment-methods/route";
import * as payment from "@/app/api/v1/payments/[attemptId]/route";
import * as payments from "@/app/api/v1/checkouts/[checkoutId]/payments/route";
import * as order from "@/app/api/v1/orders/[orderId]/route";
import * as cancellation from "@/app/api/v1/orders/[orderId]/cancellation-requests/route";
import * as ownerLink from "@/app/api/v1/orders/[orderId]/access-link/route";
import * as exchange from "@/app/api/v1/order-access/exchange/route";
import * as lookup from "@/app/api/v1/order-access/lookup/route";
import * as guestOperation from "@/app/api/v1/operations/[operationId]/route";
import * as places from "@/app/api/v1/places/route";
import * as place from "@/app/api/v1/places/[placeId]/route";
import * as deliveryCheck from "@/app/api/v1/delivery/check/route";
import * as jobs from "@/app/api/v1/internal/jobs/run/route";
import * as me from "@/app/api/v1/staff/me/route";
import * as staffOrders from "@/app/api/v1/staff/orders/route";
import * as staffOrder from "@/app/api/v1/staff/orders/[orderId]/route";
import * as commands from "@/app/api/v1/staff/orders/[orderId]/commands/route";
import * as orderReturns from "@/app/api/v1/staff/orders/[orderId]/returns/route";
import * as accessLinks from "@/app/api/v1/staff/orders/[orderId]/access-links/route";
import * as staffOrderPayment from "@/app/api/v1/staff/orders/[orderId]/payment/route";
import * as staffOrderQuote from "@/app/api/v1/staff/orders/[orderId]/quote/route";
import * as staffDrafts from "@/app/api/v1/staff/orders/drafts/route";
import * as staffDraftPayment from "@/app/api/v1/staff/orders/drafts/payment/route";
import * as receipts from "@/app/api/v1/staff/receipts/route";
import * as exceptions from "@/app/api/v1/staff/payment-exceptions/route";
import * as paymentReconcile from "@/app/api/v1/staff/payments/[attemptId]/reconcile/route";
import * as refunds from "@/app/api/v1/staff/refunds/route";
import * as refundDecision from "@/app/api/v1/staff/refunds/[refundId]/decision/route";
import * as refundReconcile from "@/app/api/v1/staff/refunds/[refundId]/reconcile/route";
import * as refundReview from "@/app/api/v1/staff/refunds/[refundId]/review-resolution/route";
import * as staffOperation from "@/app/api/v1/staff/operations/[operationId]/route";
import * as inventory from "@/app/api/v1/staff/inventory/route";
import * as adjustments from "@/app/api/v1/staff/inventory/adjustments/route";
import * as importPreviews from "@/app/api/v1/staff/inventory/import-previews/route";
import * as importApply from "@/app/api/v1/staff/inventory/import-previews/[previewId]/apply/route";
import * as staffProducts from "@/app/api/v1/staff/products/route";
import * as staffProduct from "@/app/api/v1/staff/products/[productId]/route";
import * as publication from "@/app/api/v1/staff/products/[productId]/publication/route";
import * as bulkAction from "@/app/api/v1/staff/products/bulk-action/route";
import * as staffOffers from "@/app/api/v1/staff/offers/route";
import * as staffOfferPatch from "@/app/api/v1/staff/offers/[offerId]/route";
import * as staffOfferEnd from "@/app/api/v1/staff/offers/[offerId]/end/route";
import * as staffOfferBulkEnd from "@/app/api/v1/staff/offers/bulk-end/route";
import * as staffBundles from "@/app/api/v1/staff/bundles/route";
import * as staffBundleUpdate from "@/app/api/v1/staff/bundles/[bundleId]/route";
import * as staffBundleEnd from "@/app/api/v1/staff/bundles/[bundleId]/end/route";
import * as members from "@/app/api/v1/staff/members/route";
import * as member from "@/app/api/v1/staff/members/[memberId]/route";
import * as mediaIntents from "@/app/api/v1/staff/media/upload-intents/route";
import * as mediaContent from "@/app/api/v1/staff/media/[uploadId]/content/route";
import * as mediaFinalize from "@/app/api/v1/staff/media/[uploadId]/finalize/route";
import * as suppliersRoute from "@/app/api/v1/staff/suppliers/route";
import * as supplierRoute from "@/app/api/v1/staff/suppliers/[supplierId]/route";
import * as obligationsRoute from "@/app/api/v1/staff/supplier-obligations/route";
import * as settlementRoute from "@/app/api/v1/staff/supplier-obligations/[obligationId]/settlement/route";
import * as settingsRoute from "@/app/api/v1/staff/settings/route";
import * as nezaKnowledge from "@/app/api/v1/staff/neza-knowledge/route";
import * as nezaKnowledgeEntry from "@/app/api/v1/staff/neza-knowledge/[entryId]/route";
import * as nezaKnowledgePublish from "@/app/api/v1/staff/neza-knowledge/[entryId]/publish/route";
import * as nezaKnowledgeArchive from "@/app/api/v1/staff/neza-knowledge/[entryId]/archive/route";
import * as nezaKnowledgeCounters from "@/app/api/v1/staff/neza-knowledge/counters/route";
import { recordMetric } from "@/modules/neza/metrics";
import * as launchListRoute from "@/app/api/v1/launch-list/route";
import * as siteAccessRoute from "@/app/api/v1/site-access/route";
import * as nezaChat from "@/app/api/v1/neza/chat/route";
import * as nezaEvents from "@/app/api/v1/neza/events/route";
import * as staffVendors from "@/app/api/v1/staff/vendors/route";
import * as staffVendor from "@/app/api/v1/staff/vendors/[sellerId]/route";
import * as staffVendorDecision from "@/app/api/v1/staff/vendors/[sellerId]/decision/route";
import * as staffVendorKyc from "@/app/api/v1/staff/vendors/[sellerId]/kyc/[docId]/route";
import * as staffVendorMfa from "@/app/api/v1/staff/vendors/[sellerId]/mfa-reset/route";
import * as vendorSignup from "@/app/api/v1/vendor/signup/route";
import * as vendorOnboarding from "@/app/api/v1/vendor/onboarding/route";
import * as vendorSubmit from "@/app/api/v1/vendor/onboarding/submit/route";
import * as vendorStepUp from "@/app/api/v1/vendor/step-up/route";
import * as vendorStepUpActive from "@/app/api/v1/vendor/step-up/active/route";
import * as vendorMfa from "@/app/api/v1/vendor/mfa/route";
import * as vendorKycIntents from "@/app/api/v1/vendor/kyc/upload-intents/route";
import * as vendorKycContent from "@/app/api/v1/vendor/kyc/[docId]/content/route";
import * as vendorKycFinalize from "@/app/api/v1/vendor/kyc/[docId]/finalize/route";
import * as vendorMediaIntents from "@/app/api/v1/vendor/media/upload-intents/route";
import * as vendorMediaContent from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import * as vendorMediaFinalize from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import * as vendorApp from "@/app/api/v1/vendor/app/route";
import * as vendorPush from "@/app/api/v1/vendor/push/route";
import * as vendorPushStatus from "@/app/api/v1/vendor/push/status/route";
import * as vendorOAuthIntent from "@/app/api/v1/vendor/oauth/intent/route";
import * as vendorProducts from "@/app/api/v1/vendor/products/route";
import * as vendorProductDrafts from "@/app/api/v1/vendor/products/drafts/route";
import * as vendorProduct from "@/app/api/v1/vendor/products/[productId]/route";
import * as vendorProductStock from "@/app/api/v1/vendor/products/[productId]/stock/route";
import * as vendorOffers from "@/app/api/v1/vendor/promotions/offers/route";
import * as vendorOfferEnd from "@/app/api/v1/vendor/promotions/offers/[offerId]/end/route";
import * as vendorBundles from "@/app/api/v1/vendor/promotions/bundles/route";
import * as vendorBundleEnd from "@/app/api/v1/vendor/promotions/bundles/[bundleId]/end/route";
import * as moderationQueue from "@/app/api/v1/staff/moderation/route";
import * as moderationItem from "@/app/api/v1/staff/moderation/[productId]/route";
import * as moderationDecision from "@/app/api/v1/staff/moderation/[productId]/decision/route";
import * as vendorOrders from "@/app/api/v1/vendor/orders/route";
import * as vendorOrder from "@/app/api/v1/vendor/orders/[vendorOrderId]/route";
import * as vendorOrderAccept from "@/app/api/v1/vendor/orders/[vendorOrderId]/accept/route";
import * as vendorOrderReady from "@/app/api/v1/vendor/orders/[vendorOrderId]/ready/route";
import * as vendorOrderPickupCode from "@/app/api/v1/vendor/orders/[vendorOrderId]/pickup-code/route";
import * as vendorOrderCancel from "@/app/api/v1/vendor/orders/[vendorOrderId]/cancel/route";
import * as shopperChoice from "@/app/api/v1/orders/[orderId]/choice/route";
import * as staffPayouts from "@/app/api/v1/staff/payouts/route";
import * as staffPayoutApprove from "@/app/api/v1/staff/payouts/[payoutId]/approve/route";
import * as directRefundPayment from "@/app/api/v1/staff/refund-obligations/[obligationId]/payment/route";
import * as vendorPickupAddress from "@/app/api/v1/vendor/pickup-address/route";
import * as vendorPickupAddressCancel from "@/app/api/v1/vendor/pickup-address/cancel/route";
import * as staffPickupAddress from "@/app/api/v1/staff/vendors/[sellerId]/pickup-address/route";
import * as staffPickupAddressDecision from "@/app/api/v1/staff/vendors/[sellerId]/pickup-address/[changeId]/decision/route";
import * as vendorShopStatus from "@/app/api/v1/vendor/shop-status/route";
import * as vendorCloseShop from "@/app/api/v1/vendor/close-shop/route";
import * as vendorPayoutAccount from "@/app/api/v1/vendor/payout-account/route";
import * as vendorNewShop from "@/app/api/v1/vendor/new-shop/route";
import * as staffPayoutResolve from "@/app/api/v1/staff/payouts/[payoutId]/resolve/route";
import * as refundMismatch from "@/app/api/v1/staff/refunds/[refundId]/mismatch/route";
import * as payoutDestinationVerify from "@/app/api/v1/staff/vendors/[sellerId]/payout-destination/verify/route";
import * as vendorVisibility from "@/app/api/v1/staff/vendors/[sellerId]/visibility/route";
import * as stopOverride from "@/app/api/v1/staff/orders/[orderId]/stops/override/route";
import * as dispatchBrief from "@/app/api/v1/staff/orders/[orderId]/dispatch-brief/route";
import * as splitTrip from "@/app/api/v1/staff/orders/[orderId]/split/route";
import * as heldAtHub from "@/app/api/v1/staff/orders/[orderId]/held-at-hub/route";
import * as complaintHold from "@/app/api/v1/staff/orders/[orderId]/complaint-hold/route";
import * as cancelSuspendedSlice from "@/app/api/v1/staff/orders/[orderId]/cancel-suspended-slice/route";
import * as accountCodes from "@/app/api/v1/account/codes/route";
import * as accountSession from "@/app/api/v1/account/session/route";
import * as accountGoogle from "@/app/api/v1/account/google/intent/route";
import * as accountOrders from "@/app/api/v1/account/orders/route";
import * as accountProfile from "@/app/api/v1/account/profile/route";
import * as accountAddresses from "@/app/api/v1/account/addresses/route";
import * as accountAddress from "@/app/api/v1/account/addresses/[addressId]/route";
import * as accountFavorites from "@/app/api/v1/account/favorites/route";
import * as accountFavorite from "@/app/api/v1/account/favorites/[productId]/route";
import * as claimCodes from "@/app/api/v1/account/claim-codes/route";
import * as claimCodeVerify from "@/app/api/v1/account/claim-codes/[codeId]/verify/route";
import * as deletionCode from "@/app/api/v1/account/deletion-code/route";
import * as accountDeletion from "@/app/api/v1/account/deletion/route";
import * as orderClaim from "@/app/api/v1/orders/[orderId]/claim/route";
import * as orderReorder from "@/app/api/v1/orders/[orderId]/reorder/route";
import * as vendorStatements from "@/app/api/v1/vendor/statements/route";
import * as vendorStatement from "@/app/api/v1/vendor/statements/[month]/route";
import * as vendorStatementCsv from "@/app/api/v1/vendor/statements/[month]/csv/route";
import * as staffStatementCsv from "@/app/api/v1/staff/vendors/[sellerId]/statements/[month]/csv/route";
import * as returnRequests from "@/app/api/v1/orders/[orderId]/return-requests/route";
import * as returnRequestCancel from "@/app/api/v1/orders/[orderId]/return-requests/[requestId]/cancel/route";
import * as staffReturnRequests from "@/app/api/v1/staff/return-requests/route";
import * as returnRequestDecision from "@/app/api/v1/staff/return-requests/[requestId]/decision/route";
import * as orderReviews from "@/app/api/v1/orders/[orderId]/reviews/route";
import * as productReview from "@/app/api/v1/orders/[orderId]/reviews/products/[targetId]/route";
import * as shopReview from "@/app/api/v1/orders/[orderId]/reviews/shops/[targetId]/route";
import * as productReviews from "@/app/api/v1/catalog/products/[slug]/reviews/route";
import * as shopReviews from "@/app/api/v1/shops/[slug]/reviews/route";
import * as reviewReports from "@/app/api/v1/reviews/[reviewId]/reports/route";
import * as staffReviews from "@/app/api/v1/staff/reviews/route";
import * as staffReviewDecision from "@/app/api/v1/staff/reviews/[reviewId]/decision/route";
import * as staffVendorClose from "@/app/api/v1/staff/vendors/[sellerId]/close/route";
import * as staffVendorCloseNotice from "@/app/api/v1/staff/vendors/[sellerId]/close-notice/route";
import * as staffVendorNewShopConsent from "@/app/api/v1/staff/vendors/[sellerId]/new-shop-consent/route";
import { decryptPickupCode } from "@/modules/fulfillment/pickup-code";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { ensureStopsForOrder } from "@/modules/fulfillment/stops";
import { postDeliveryEarnings } from "@/modules/ledger/earnings";
import { postLedgerEntry } from "@/modules/ledger/ledger";
import { now } from "@/modules/shared/clock";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import { encryptField } from "@/server/crypto";
import { transaction } from "@/server/db";
import { approvedVendor, seedThirdPartyOrder, setMarketplaceForTests, vendorCode, vendorStockProduct } from "./vendor-helpers";
import { setShopperAccountsForTests, shopperAddress, shopperCode, TestBrowser, wrongCode } from "./customer-helpers";
import { account, guestBrowser, openLink } from "./account-order-helpers";
import * as mobileSettings from "@/modules/settings/mobile";
import { resetServerEnvForTests } from "@/server/env";
import { decryptField } from "@/server/crypto";
import { currentSettings } from "@/modules/settings/settings";
import { hashAccessCode } from "@/server/site-gate";
import {
  applyOrderCommand,
  type OrderCommand,
} from "@/modules/fulfillment/commands";
import {
  DEST_5KM,
  addToCart,
  advanceSeconds,
  drainJobs,
  newCustomer,
  pay,
  readyCheckout,
  resetDatabase,
  seedShop,
  settleAndDrain,
  type Shop,
} from "./harness";

// Contract conformance (API-Notes "exercise actual requests/responses against the
// contract"): every response below comes from the real route handler against the real
// test database and is validated against docs/api/API-Contract-v1.2.openapi.json
// (the handoff v1.0 contract plus documented additions CC-01..CC-20) — operation, status
// code and body, with additionalProperties enforced. An undocumented field fails here.

type Json = Record<string, unknown>;
type Handler = (
  req: NextRequest,
  ctx: { params: Promise<Record<string, string | string[]>> },
) => Promise<Response>;

const contract = JSON.parse(
  fs.readFileSync(
    path.resolve(
      process.cwd(),
      "docs",
      "api",
      "API-Contract-v1.2.openapi.json",
    ),
    "utf8",
  ),
) as {
  paths: Record<
    string,
    Record<
      string,
      {
        responses: Record<
          string,
          { content?: Record<string, { schema?: object }> }
        >;
      }
    >
  >;
  components: object;
};
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
const templates = Object.keys(contract.paths).sort(
  (a, b) => (a.match(/\{/g)?.length ?? 0) - (b.match(/\{/g)?.length ?? 0),
);
const checked = new Set<string>();
let violations: string[] = [];

function operationFor(method: string, pathname: string) {
  const p = pathname.replace(/^\/api\/v1/, "");
  const template = templates.find((t) =>
    new RegExp(`^${t.replace(/\{[^}]+\}/g, "[^/]+")}$`).test(p),
  );
  if (!template) throw new Error(`no contract path for ${p}`);
  const op = contract.paths[template]![method.toLowerCase()];
  if (!op) throw new Error(`contract has no ${method} ${template}`);
  return { template, op };
}

function validate(
  method: string,
  pathname: string,
  status: number,
  body: unknown,
) {
  const { template, op } = operationFor(method, pathname);
  const response =
    op.responses[String(status)] ??
    (status >= 400 ? op.responses.default : undefined);
  checked.add(`${method.toUpperCase()} ${template}`);
  if (!response) {
    violations.push(
      `${method} ${template}: status ${status} is not in the contract (${Object.keys(op.responses).join(", ")})`,
    );
    return;
  }
  const schema = response.content?.["application/json"]?.schema;
  if (!schema) {
    violations.push(`${method} ${template} ${status}: no JSON schema`);
    return;
  }
  const validator = ajv.compile({ ...schema, components: contract.components });
  if (!validator(body)) {
    const detail = (validator.errors ?? []).map((e) => {
      const p = e.params as Record<string, unknown>;
      const extra =
        p.missingProperty ?? p.additionalProperty ?? p.pattern ?? "";
      return `${e.instancePath || "/"} ${e.message}${extra ? ` (${String(extra)})` : ""}`;
    });
    violations.push(
      `${method} ${template} ${status}: ${[...new Set(detail)].slice(0, 12).join("; ")}`,
    );
  }
}

/** Each scenario ends by asserting that no response broke the contract. */
function expectConformance() {
  expect(violations).toEqual([]);
}

const origin = () => process.env.APP_ORIGIN!;
type Opts = {
  status?: number;
  body?: unknown;
  staff?: string;
  /** TEST-ONLY vendor identity, `<authUserId>:<aal1|aal2>`. */
  vendor?: string;
  cookies?: Record<string, string>;
  params?: Record<string, string | string[]>;
  raw?: Buffer;
  contentType?: string;
  bearer?: string;
  /** Reuse a known key when a later request refers to it (staff draft → payment). */
  idempotencyKey?: string;
};

async function call(
  route: unknown,
  method: string,
  pathWithQuery: string,
  opts: Opts = {},
) {
  const headers: Record<string, string> = { origin: origin() };
  if (opts.staff) headers["x-test-staff"] = opts.staff;
  if (opts.vendor) headers["x-test-vendor"] = opts.vendor;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.cookies && Object.keys(opts.cookies).length)
    headers.cookie = Object.entries(opts.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  if (method !== "GET") {
    headers["content-type"] = opts.contentType ?? "application/json";
    headers["idempotency-key"] = opts.idempotencyKey ?? `test-${randomUUID()}`;
  }
  const body = opts.raw
    ? new Uint8Array(opts.raw)
    : opts.body === undefined
      ? undefined
      : JSON.stringify(opts.body);
  const handler = route as Handler;
  const res = await handler(
    new NextRequest(`${origin()}/api/v1${pathWithQuery}`, {
      method,
      headers,
      body,
    }),
    { params: Promise.resolve(opts.params ?? {}) },
  );
  const json = (await res.json()) as Json;
  if (opts.status ? res.status !== opts.status : res.status >= 400) {
    violations.push(
      `${method} ${pathWithQuery}: expected ${opts.status ?? "success"}, got ${res.status} ${JSON.stringify(json).slice(0, 300)}`,
    );
  }
  validate(
    method,
    new URL(`${origin()}/api/v1${pathWithQuery}`).pathname,
    res.status,
    json,
  );
  return { status: res.status, body: json, res };
}

let shop: Shop;
let sms: FakeSmsAdapter;

beforeAll(async () => {
  await resetDatabase();
});

beforeEach(async () => {
  violations = [];
  await resetDatabase();
  shop = await seedShop();
  sms = new FakeSmsAdapter();
  setAdaptersForTests({ sms });
});

async function staffHeader(
  role: "ADMIN" | "OPERATIONS" | "FINANCE" | "SUPPORT",
) {
  const authUserId = randomUUID();
  await db().staffMember.create({
    data: {
      authUserId,
      email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`,
      displayName: `Contract ${role}`,
      role,
    },
  });
  return `${authUserId}:aal2`;
}

/** Customer journey through the HTTP layer up to a verified payment. */
async function purchase() {
  const s = await call(sessionRoute.POST, "POST", "/session");
  const token = (
    s.res as unknown as {
      cookies: { get(n: string): { value: string } | undefined };
    }
  ).cookies.get(GUEST_COOKIE)!.value;
  const cookies = { [GUEST_COOKIE]: token };
  await call(categories.GET, "GET", "/catalog/categories");
  await call(products.GET, "GET", "/catalog/products?limit=5");
  await call(productBySlug.GET, "GET", "/catalog/products/test-lip", {
    params: { slug: "test-lip" },
  });
  let c = await call(cart.GET, "GET", "/cart", { cookies });
  c = await call(cartLines.POST, "POST", "/cart/lines", {
    cookies,
    body: {
      variantId: shop.lipBrownie.id,
      quantity: 1,
      expectedVersion: c.body.version,
    },
  });
  c = await call(cartLine.PATCH, "PATCH", `/cart/lines/${shop.lipBrownie.id}`, {
    cookies,
    params: { variantId: shop.lipBrownie.id },
    body: {
      replacementVariantId: shop.lipBrownie.id,
      expectedVersion: c.body.version,
    },
  });
  c = await call(cartLines.POST, "POST", "/cart/lines", {
    cookies,
    body: {
      variantId: shop.cleanser.id,
      quantity: 2,
      expectedVersion: c.body.version,
    },
  });
  c = await call(
    cartLine.DELETE,
    "DELETE",
    `/cart/lines/${shop.lipBrownie.id}`,
    {
      cookies,
      params: { variantId: shop.lipBrownie.id },
      body: { expectedVersion: c.body.version },
    },
  );
  const created = await call(checkouts.POST, "POST", "/checkouts", {
    cookies,
    body: { cartId: c.body.id, expectedCartVersion: c.body.version },
  });
  const checkoutId = String(created.body.id);
  await call(checkout.GET, "GET", `/checkouts/${checkoutId}`, {
    cookies,
    params: { checkoutId },
  });
  const patched = await call(
    checkout.PATCH,
    "PATCH",
    `/checkouts/${checkoutId}`,
    {
      cookies,
      params: { checkoutId },
      body: {
        expectedRevision: created.body.revision,
        recipient: {
          name: "Contract Recipient",
          phone: "+250788555111",
          email: "buyer@example.com",
          landmark: "Blue gate",
        },
        destination: DEST_5KM,
        destinationConfirmed: "CUSTOMER_CONFIRMED",
      },
    },
  );
  const quote = await call(
    quotes.POST,
    "POST",
    `/checkouts/${checkoutId}/quotes`,
    {
      cookies,
      params: { checkoutId },
      body: { expectedRevision: patched.body.revision },
    },
  );
  await call(methods.GET, "GET", "/payment-methods", { cookies });
  const found = await call(places.GET, "GET", "/places?q=Kimironko", {
    cookies,
  });
  const placeId = String((found.body.items as Json[])[0]?.placeId);
  await call(place.GET, "GET", `/places/${placeId}`, {
    cookies,
    params: { placeId },
  });
  // CC-31: a pin inside coverage (the 5 km test pin) and one far outside it.
  await call(deliveryCheck.POST, "POST", "/delivery/check", {
    cookies,
    body: DEST_5KM,
  });
  await call(deliveryCheck.POST, "POST", "/delivery/check", {
    cookies,
    body: { lat: 51.5072, lng: -0.1276 },
  });
  const started = await call(
    payments.POST,
    "POST",
    `/checkouts/${checkoutId}/payments`,
    {
      status: 202,
      cookies,
      params: { checkoutId },
      body: {
        expectedRevision: Number(patched.body.revision),
        quoteId: String(quote.body.id),
        acceptedTotalRwf: 30000 + Number(quote.body.amountRwf),
        method: "MTN_MOMO_RWA",
        payerPhone: "+250788123000",
      },
    },
  );
  const attemptId = String(started.body.id);
  await call(payment.GET, "GET", `/payments/${attemptId}`, {
    cookies,
    params: { attemptId },
  });
  await drainJobs();
  await settleAndDrain(6);
  const attempt = await db().paymentAttempt.findUniqueOrThrow({
    where: { id: attemptId },
  });
  return { cookies, orderId: attempt.orderId, attemptId, checkoutId };
}

describe("API contract conformance (v1.1)", () => {
  it("customer catalog, cart, checkout, quote, payment, order, private access and operations", async () => {
    const { cookies, orderId } = await purchase();
    const viewed = await call(order.GET, "GET", `/orders/${orderId}`, {
      cookies,
      params: { orderId },
    });
    expect(viewed.body.state).toBe("PAID");
    const orderReference = String(viewed.body.reference);
    await call(lookup.POST, "POST", "/order-access/lookup", {
      status: 422,
      body: { reference: "BAD-REF", phone: "+250788555111" },
    });
    const readyLookup = await call(lookup.POST, "POST", "/order-access/lookup", {
      cookies,
      body: { reference: orderReference, phone: "+250788555111" },
    });
    expect(readyLookup.body).toEqual({ status: "READY", orderId });
    const anonLookup = await call(lookup.POST, "POST", "/order-access/lookup", {
      body: { reference: orderReference, phone: "+250788555111" },
    });
    expect(anonLookup.body).toEqual({ status: "LINK_SENT_IF_MATCH" });
    const link = await call(
      ownerLink.POST,
      "POST",
      `/orders/${orderId}/access-link`,
      { cookies, params: { orderId } },
    );
    const token = /#token=([A-Za-z0-9_-]+)/.exec(String(link.body.url))![1]!;
    const ex = await call(exchange.POST, "POST", "/order-access/exchange", {
      body: { token },
    });
    const orderSession = (
      ex.res as unknown as {
        cookies: { get(n: string): { value: string } | undefined };
      }
    ).cookies.get(orderCookieName(orderId))!.value;
    await call(order.GET, "GET", `/orders/${orderId}`, {
      cookies: { [orderCookieName(orderId)]: orderSession },
      params: { orderId },
    });
    const op = await call(
      cancellation.POST,
      "POST",
      `/orders/${orderId}/cancellation-requests`,
      {
        cookies,
        params: { orderId },
        body: {
          expectedVersion: viewed.body.version,
          reason: "Changed my mind",
        },
      },
    );
    await call(guestOperation.GET, "GET", `/operations/${op.body.id}`, {
      cookies,
      params: { operationId: String(op.body.id) },
    });
    // Error responses use the contract Error shape.
    await call(order.GET, "GET", `/orders/${randomUUID()}`, {
      status: 404,
      cookies,
      params: { orderId: randomUUID() },
    });
    await call(exchange.POST, "POST", "/order-access/exchange", {
      status: 404,
      body: { token },
    });
    await call(jobs.POST, "POST", "/internal/jobs/run", {
      bearer: process.env.WORKER_SECRET,
      body: { batchSize: 10, maxRuntimeSeconds: 5 },
    });
    expectConformance();
  });

  it("staff orders, fulfilment commands, access reissue, payments and refunds", async () => {
    const { orderId, attemptId } = await purchase();
    const admin = await staffHeader("ADMIN");
    const finance = await staffHeader("FINANCE");
    await call(me.GET, "GET", "/staff/me", { staff: admin });
    await call(staffOrders.GET, "GET", "/staff/orders?limit=10", {
      staff: admin,
    });
    let detail = await call(staffOrder.GET, "GET", `/staff/orders/${orderId}`, {
      staff: admin,
      params: { orderId },
    });
    // Finance sees the order with contact details masked (still contract-valid).
    await call(staffOrder.GET, "GET", `/staff/orders/${orderId}`, {
      staff: finance,
      params: { orderId },
    });
    detail = await call(
      commands.POST,
      "POST",
      `/staff/orders/${orderId}/commands`,
      {
        staff: admin,
        params: { orderId },
        body: {
          action: "START_PREPARATION",
          expectedVersion: detail.body.version,
          reason: "Packed",
        },
      },
    );
    await call(commands.POST, "POST", `/staff/orders/${orderId}/commands`, {
      status: 409,
      staff: admin,
      params: { orderId },
      body: { action: "HOLD", expectedVersion: 1, reason: "stale" },
    });
    const reissue = await call(
      accessLinks.POST,
      "POST",
      `/staff/orders/${orderId}/access-links`,
      {
        staff: admin,
        params: { orderId },
        body: {
          expectedVersion: detail.body.version,
          verificationCaseReference: "CASE-1",
          reason: "Lost link",
        },
      },
    );
    await call(
      staffOperation.GET,
      "GET",
      `/staff/operations/${reissue.body.id}`,
      { staff: admin, params: { operationId: String(reissue.body.id) } },
    );
    await call(
      paymentReconcile.POST,
      "POST",
      `/staff/payments/${attemptId}/reconcile`,
      {
        staff: finance,
        params: { attemptId },
        body: { reason: "Customer enquiry" },
      },
    );
    await call(exceptions.GET, "GET", "/staff/payment-exceptions", {
      staff: finance,
    });
    const rec = await call(receipts.GET, "GET", "/staff/receipts", {
      staff: finance,
    });
    const receipt = (rec.body.items as Json[])[0]!;
    const refund = await call(refunds.POST, "POST", "/staff/refunds", {
      staff: finance,
      body: {
        orderId,
        receiptId: receipt.id,
        amountRwf: 1000,
        reason: "Goodwill",
      },
    });
    const decided = await call(
      refundDecision.POST,
      "POST",
      `/staff/refunds/${refund.body.id}/decision`,
      {
        staff: finance,
        params: { refundId: String(refund.body.id) },
        body: {
          expectedVersion: refund.body.version,
          decision: "APPROVE",
          reason: "ok",
        },
      },
    );
    await call(
      refundReconcile.POST,
      "POST",
      `/staff/refunds/${decided.body.id}/reconcile`,
      {
        staff: finance,
        params: { refundId: String(decided.body.id) },
        body: { reason: "check" },
      },
    );
    await call(refunds.GET, "GET", "/staff/refunds", { staff: finance });
    const support = await staffHeader("SUPPORT");
    await call(
      refundDecision.POST,
      "POST",
      `/staff/refunds/${refund.body.id}/decision`,
      {
        status: 403,
        staff: support,
        params: { refundId: String(refund.body.id) },
        body: { expectedVersion: 1, decision: "APPROVE", reason: "x" },
      },
    );
    // CC-18: closing a finance review (the refund is flagged as if the provider's records differed).
    const refundId = String(decided.body.id);
    const reviewBody = (version: number) => ({
      expectedVersion: version,
      outcome: "AS_RECORDED",
      providerReference: null,
      reason: "Dashboard matches",
    });
    await call(
      refundReview.POST,
      "POST",
      `/staff/refunds/${refundId}/review-resolution`,
      {
        status: 409,
        staff: finance,
        params: { refundId },
        body: reviewBody(Number(decided.body.version)),
      },
    );
    const flagged = await db().refund.update({
      where: { id: refundId },
      data: { verificationFlag: "NEEDS_REVIEW", version: { increment: 1 } },
    });
    await call(
      refundReview.POST,
      "POST",
      `/staff/refunds/${refundId}/review-resolution`,
      {
        status: 403,
        staff: support,
        params: { refundId },
        body: reviewBody(flagged.version),
      },
    );
    await call(
      refundReview.POST,
      "POST",
      `/staff/refunds/${refundId}/review-resolution`,
      {
        staff: finance,
        params: { refundId },
        body: reviewBody(flagged.version),
      },
    );
    // The staff order with refund rows (CC-11/17/19 refund fields, provider ids) against the contract.
    const withRefunds = await call(
      staffOrder.GET,
      "GET",
      `/staff/orders/${orderId}`,
      { staff: finance, params: { orderId } },
    );
    expect((withRefunds.body.refunds as Json[]).length).toBeGreaterThan(0);
    expect(
      (withRefunds.body.receipts as Json[])[0]!.providerPaymentId,
    ).toBeTruthy();
    expectConformance();
  });

  it("staff catalog, media, stock and members", async () => {
    const admin = await staffHeader("ADMIN");
    await call(staffProducts.GET, "GET", "/staff/products", { staff: admin });
    const png = await sharp({
      create: {
        width: 600,
        height: 600,
        channels: 3,
        background: { r: 10, g: 120, b: 90 },
      },
    })
      .png()
      .toBuffer();
    const intent = await call(
      mediaIntents.POST,
      "POST",
      "/staff/media/upload-intents",
      {
        staff: admin,
        body: {
          purpose: "PRODUCT_PHOTO",
          mimeType: "image/png",
          sizeBytes: png.length,
        },
      },
    );
    const uploadId = String(intent.body.uploadId);
    await call(mediaContent.PUT, "PUT", `/staff/media/${uploadId}/content`, {
      staff: admin,
      params: { uploadId },
      raw: png,
      contentType: "image/png",
    });
    const fin = await call(
      mediaFinalize.POST,
      "POST",
      `/staff/media/${uploadId}/finalize`,
      { staff: admin, params: { uploadId }, body: { alt: "Jar front" } },
    );
    const category = await db().category.findUniqueOrThrow({
      where: { slug: "skincare" },
    });
    const draft = {
      title: "Contract Serum",
      slug: "contract-serum",
      brand: "Brand",
      categoryId: category.id,
      description: "Reviewed description.",
      variants: [
        {
          id: null,
          sku: "CON-SERUM",
          attributes: { size: "30 ml" },
          priceRwf: 9000,
          isActive: true,
        },
      ],
      media: [
        {
          storageKey: fin.body.storageKey,
          alt: "Jar front",
          variantId: null,
          sortOrder: 0,
        },
      ],
      contentReviewed: true,
      imageRightsConfirmed: true,
      isSynthetic: false,
    };
    const created = await call(staffProducts.POST, "POST", "/staff/products", {
      staff: admin,
      body: draft,
    });
    const productId = String((created.body.product as Json).id);
    await call(staffProduct.GET, "GET", `/staff/products/${productId}`, {
      staff: admin,
      params: { productId },
    });
    await call(staffProduct.PUT, "PUT", `/staff/products/${productId}`, {
      staff: admin,
      params: { productId },
      body: {
        expectedVersion: created.body.version,
        draft: { ...draft, title: "Contract Serum 30 ml" },
      },
    });
    const preview = await call(
      importPreviews.POST,
      "POST",
      "/staff/inventory/import-previews",
      {
        staff: admin,
        body: {
          rows: [
            {
              sku: "CON-SERUM",
              quantityOnHand: 5,
              ownership: "OWNED",
              supplierId: null,
              agreementReference: null,
              batchReference: "B-1",
              expiryDate: "2028-01-31",
              unitCostRwf: null,
            },
          ],
        },
      },
    );
    await call(
      importApply.POST,
      "POST",
      `/staff/inventory/import-previews/${preview.body.id}/apply`,
      {
        staff: admin,
        params: { previewId: String(preview.body.id) },
        body: { sourceHash: preview.body.sourceHash, reason: "Opening count" },
      },
    );
    const lots = await call(
      inventory.GET,
      "GET",
      "/staff/inventory?sku=CON-SERUM",
      { staff: admin },
    );
    const lot = (lots.body.items as Json[])[0]!;
    await call(adjustments.POST, "POST", "/staff/inventory/adjustments", {
      staff: admin,
      body: {
        lotId: lot.id,
        expectedVersion: lot.version,
        quantityDelta: -1,
        reason: "Damaged",
        reference: "D-1",
      },
    });
    const current = await db().product.findUniqueOrThrow({
      where: { id: productId },
    });
    await call(
      publication.POST,
      "POST",
      `/staff/products/${productId}/publication`,
      {
        staff: admin,
        params: { productId },
        body: {
          expectedVersion: current.version,
          state: "PUBLISHED",
          reason: "Launch",
        },
      },
    );
    const list = await call(members.GET, "GET", "/staff/members", {
      staff: admin,
    });
    const other =
      (list.body.items as Json[]).find(
        (m) => m.displayName !== "Contract ADMIN",
      ) ?? (list.body.items as Json[])[0]!;
    if (other.displayName !== "Contract ADMIN") {
      await call(member.PATCH, "PATCH", `/staff/members/${other.id}`, {
        staff: admin,
        params: { memberId: String(other.id) },
        body: {
          expectedVersion: other.version,
          role: "SUPPORT",
          isActive: true,
          reason: "Role change",
        },
      });
    }
    await staffHeader("SUPPORT");
    const list2 = await call(members.GET, "GET", "/staff/members", {
      staff: admin,
    });
    const supportMember = (list2.body.items as Json[]).find(
      (m) => m.role === "SUPPORT",
    )!;
    await call(member.PATCH, "PATCH", `/staff/members/${supportMember.id}`, {
      staff: admin,
      params: { memberId: String(supportMember.id) },
      body: {
        expectedVersion: supportMember.version,
        role: "OPERATIONS",
        isActive: true,
        reason: "Role change",
      },
    });

    // CC-26 bulk publication: archive always succeeds with a reason; publish keeps
    // every per-product gate, so a synthetic record is refused on its own line while
    // the verified product in the same request is published.
    const demo = await db().product.findUniqueOrThrow({
      where: { slug: "draft-item" },
    });
    expect(demo.dataOrigin).not.toBe("VERIFIED");
    const archived = await call(
      bulkAction.POST,
      "POST",
      "/staff/products/bulk-action",
      {
        staff: await staffHeader("OPERATIONS"),
        body: {
          productIds: [productId, demo.id],
          action: "ARCHIVE",
          reason: "Season ended",
        },
      },
    );
    expect(archived.body.results).toEqual([
      { productId, ok: true, publishState: "ARCHIVED" },
      { productId: demo.id, ok: true, publishState: "ARCHIVED" },
    ]);
    const republished = await call(
      bulkAction.POST,
      "POST",
      "/staff/products/bulk-action",
      {
        staff: admin,
        body: {
          productIds: [productId, demo.id],
          action: "PUBLISH",
          reason: "Back in season",
        },
      },
    );
    const [verified, synthetic] = republished.body.results as Json[];
    expect(verified).toEqual({ productId, ok: true, publishState: "PUBLISHED" });
    expect(synthetic).toMatchObject({
      productId: demo.id,
      ok: false,
      code: "PUBLICATION_BLOCKED",
    });
    expect(synthetic!.fieldErrors).toContainEqual({
      field: "publication",
      message: "SYNTHETIC_RECORD",
    });
    const after = await db().product.findMany({
      where: { id: { in: [productId, demo.id] } },
      select: { id: true, publishState: true },
    });
    expect(Object.fromEntries(after.map((p) => [p.id, p.publishState]))).toEqual(
      { [productId]: "PUBLISHED", [demo.id]: "ARCHIVED" },
    );
    await call(bulkAction.POST, "POST", "/staff/products/bulk-action", {
      staff: await staffHeader("SUPPORT"),
      status: 403,
      body: { productIds: [productId], action: "ARCHIVE", reason: "No role" },
    });

    // CC-27 real offers: create, see it in the public catalogue, list, then end it.
    const offerCreated = await call(staffOffers.POST, "POST", "/staff/offers", {
      staff: admin,
      status: 201,
      body: {
        productIds: [productId],
        campaign: "Contract campaign",
        percentOff: 20,
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    });
    const offer = (offerCreated.body.items as Json[])[0]!;
    const onOffer = await call(productBySlug.GET, "GET", "/catalog/products/contract-serum", {
      params: { slug: "contract-serum" },
    });
    expect((onOffer.body.offer as Json).percentOff).toBe(20);
    expect((onOffer.body.variants as Json[])[0]!.regularPriceRwf).toBe(9000);
    await call(staffOffers.GET, "GET", "/staff/offers", { staff: admin });
    const offerUpdated = await call(staffOfferPatch.PATCH, "PATCH", `/staff/offers/${offer.id}`, {
      staff: admin,
      params: { offerId: String(offer.id) },
      body: {
        expectedVersion: offer.version,
        campaign: "Contract campaign updated",
        percentOff: 15,
        startsAt: offer.startsAt,
        endsAt: new Date(Date.now() + 172_800_000).toISOString(),
        reason: "Contract update",
      },
    });
    expect(offerUpdated.body.percentOff).toBe(15);
    await call(staffOfferPatch.PATCH, "PATCH", `/staff/offers/${offer.id}`, {
      staff: await staffHeader("SUPPORT"),
      status: 403,
      params: { offerId: String(offer.id) },
      body: {
        expectedVersion: offerUpdated.body.version,
        campaign: "No role",
        percentOff: 10,
        startsAt: offer.startsAt,
        endsAt: new Date(Date.now() + 172_800_000).toISOString(),
        reason: "No role",
      },
    });
    await call(staffOfferEnd.POST, "POST", `/staff/offers/${offer.id}/end`, {
      staff: admin,
      params: { offerId: String(offer.id) },
      body: { expectedVersion: offerUpdated.body.version, reason: "Contract check" },
    });
    const bulkCreated = await call(staffOffers.POST, "POST", "/staff/offers", {
      staff: admin,
      status: 201,
      body: {
        productIds: [productId],
        campaign: "Contract bulk end",
        percentOff: 10,
        startsAt: new Date(Date.now() + 60_000).toISOString(),
        endsAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    });
    const bulkOffer = (bulkCreated.body.items as Json[])[0]!;
    await call(staffOfferBulkEnd.POST, "POST", "/staff/offers/bulk-end", {
      staff: admin,
      body: { offerIds: [bulkOffer.id], reason: "Contract bulk end" },
    });
    await call(staffOfferBulkEnd.POST, "POST", "/staff/offers/bulk-end", {
      staff: await staffHeader("SUPPORT"),
      status: 403,
      body: { offerIds: [bulkOffer.id], reason: "No role" },
    });
    await call(staffOffers.POST, "POST", "/staff/offers", {
      staff: await staffHeader("SUPPORT"),
      status: 403,
      body: {
        productIds: [productId],
        campaign: "No role",
        percentOff: 10,
        startsAt: new Date(Date.now() + 60_000).toISOString(),
        endsAt: new Date(Date.now() + 120_000).toISOString(),
      },
    });

    // CC-28 bundles: create, list, end; SUPPORT cannot create.
    const pair = await db().product.findMany({ where: { slug: { in: ["test-cleanser", "test-lip"] } }, select: { id: true } });
    const bundle = await call(staffBundles.POST, "POST", "/staff/bundles", {
      staff: admin,
      status: 201,
      body: {
        name: "Contract bundle",
        percentOff: 10,
        productIds: pair.map((p) => p.id),
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: null,
      },
    });
    await call(staffBundles.GET, "GET", "/staff/bundles", { staff: admin });
    const bundleUpdate = {
      name: "Updated contract bundle", percentOff: 15,
      startsAt: bundle.body.startsAt, endsAt: null, expectedVersion: bundle.body.version, reason: "Update check",
    };
    const updatedBundle = await call(staffBundleUpdate.PATCH, "PATCH", `/staff/bundles/${bundle.body.id}`, {
      staff: admin, params: { bundleId: String(bundle.body.id) }, body: bundleUpdate,
    });
    await call(staffBundleUpdate.PATCH, "PATCH", `/staff/bundles/${bundle.body.id}`, {
      staff: await staffHeader("SUPPORT"), status: 403, params: { bundleId: String(bundle.body.id) }, body: bundleUpdate,
    });
    await call(staffBundleUpdate.PATCH, "PATCH", `/staff/bundles/${bundle.body.id}`, {
      staff: admin, status: 409, params: { bundleId: String(bundle.body.id) }, body: bundleUpdate,
    });
    await call(staffBundleEnd.POST, "POST", `/staff/bundles/${bundle.body.id}/end`, {
      staff: admin,
      params: { bundleId: String(bundle.body.id) },
      body: { expectedVersion: updatedBundle.body.version, reason: "Contract check" },
    });
    await call(staffBundles.POST, "POST", "/staff/bundles", {
      staff: await staffHeader("SUPPORT"),
      status: 403,
      body: { name: "No role", percentOff: 10, productIds: pair.map((p) => p.id), startsAt: new Date().toISOString(), endsAt: null },
    });
    expectConformance();
  });

  it("suppliers, obligations, settlement and settings", async () => {
    const { orderId } = await purchase(); // the cleanser comes from the consigned lot first (FEFO)
    const admin = await staffHeader("ADMIN");
    const adminRow = await db().staffMember.findFirstOrThrow({
      where: { displayName: "Contract ADMIN" },
    });
    const actor = {
      staffId: adminRow.id,
      authUserId: adminRow.authUserId,
      role: adminRow.role,
      displayName: adminRow.displayName,
      email: adminRow.email,
      roleVersion: adminRow.roleVersion,
    };
    for (const cmd of [
      { action: "START_PREPARATION", reason: "Packed" },
      { action: "ASSIGN_RIDER", reason: "Booked", riderReference: "R1" },
      {
        action: "HAND_OVER",
        reason: "Collected",
        riderReference: "R1",
        occurredAt: new Date().toISOString(),
      },
    ]) {
      const { version } = await db().order.findUniqueOrThrow({
        where: { id: orderId },
      });
      await applyOrderCommand(
        actor,
        orderId,
        { ...cmd, expectedVersion: version } as OrderCommand,
        `test-${randomUUID()}`,
        null,
      );
    }
    const created = await call(
      suppliersRoute.POST,
      "POST",
      "/staff/suppliers",
      {
        status: 201,
        staff: admin,
        body: { name: "Contract Supplier", agreementReference: "AGR-1" },
      },
    );
    await call(
      supplierRoute.PATCH,
      "PATCH",
      `/staff/suppliers/${created.body.id}`,
      {
        staff: admin,
        params: { supplierId: String(created.body.id) },
        body: {
          expectedVersion: 1,
          name: "Contract Supplier Ltd",
          agreementReference: "AGR-2",
          isActive: true,
          reason: "Rename",
        },
      },
    );
    await call(suppliersRoute.GET, "GET", "/staff/suppliers", { staff: admin });
    const obligations = await call(
      obligationsRoute.GET,
      "GET",
      "/staff/supplier-obligations",
      { staff: admin },
    );
    const ob = (obligations.body.items as Json[])[0]!;
    await call(
      settlementRoute.POST,
      "POST",
      `/staff/supplier-obligations/${ob.id}/settlement`,
      {
        staff: admin,
        params: { obligationId: String(ob.id) },
        body: {
          expectedVersion: ob.version,
          manualReference: "BANK-1",
          reason: "Settled off-platform",
        },
      },
    );
    const current = await call(settingsRoute.GET, "GET", "/staff/settings", {
      staff: admin,
    });
    const { version: _v, ...editable } = current.body;
    await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      staff: admin,
      body: {
        expectedVersion: current.body.version,
        settings: {
          ...editable,
          version: current.body.version,
          quoteTtlSeconds: 600,
        },
        reason: "Shorter quotes",
      },
    });
    expectConformance();
  });

  it("pre-launch wall and launch list (CC-20)", async () => {
    const saved = {
      LAUNCH_LIST: process.env.LAUNCH_LIST,
      LAUNCH_LIST_CONTACT_EMAIL: process.env.LAUNCH_LIST_CONTACT_EMAIL,
      SITE_GATE: process.env.SITE_GATE,
      SITE_ACCESS_CODE_HASH: process.env.SITE_ACCESS_CODE_HASH,
    };
    const set = (values: Record<string, string | undefined>) => {
      for (const [k, v] of Object.entries(values)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetServerEnvForTests();
    };
    try {
      set({
        LAUNCH_LIST: "closed",
        SITE_GATE: "off",
        SITE_ACCESS_CODE_HASH: undefined,
      });
      await call(launchListRoute.POST, "POST", "/launch-list", {
        status: 409,
        body: { email: "contract@example.test", consent: true },
      });
      await call(siteAccessRoute.POST, "POST", "/site-access", {
        body: { code: "anything", next: "/shop" },
      });
      set({
        LAUNCH_LIST: "open",
        LAUNCH_LIST_CONTACT_EMAIL: "hello@beautyboxmarket.test",
        SITE_GATE: "on",
        SITE_ACCESS_CODE_HASH: await hashAccessCode("Contract-Code-1"),
      });
      await call(launchListRoute.POST, "POST", "/launch-list", {
        status: 202,
        body: {
          email: "contract@example.test",
          phone: "0788123456",
          consent: true,
        },
      });
      await call(launchListRoute.POST, "POST", "/launch-list", {
        status: 422,
        body: { consent: true },
      });
      await call(siteAccessRoute.POST, "POST", "/site-access", {
        status: 401,
        body: { code: "wrong-code" },
      });
      const right = await call(siteAccessRoute.POST, "POST", "/site-access", {
        body: { code: "Contract-Code-1", next: "https://evil.example" },
      });
      expect(right.body.next).toBe("/");
    } finally {
      set(saved);
    }
    expectConformance();
  });

  it("clear-cart responses conform for success, validation and stale versions", async () => {
    const session = await call(sessionRoute.POST, "POST", "/session");
    const token = (session.res as unknown as { cookies: { get(n: string): { value: string } | undefined } }).cookies.get(GUEST_COOKIE)!.value;
    const cookies = { [GUEST_COOKIE]: token };
    const empty = await call(cart.GET, "GET", "/cart", { cookies });
    const added = await call(cartLines.POST, "POST", "/cart/lines", {
      cookies,
      body: { variantId: shop.cleanser.id, quantity: 1, expectedVersion: empty.body.version },
    });
    await call(cart.DELETE, "DELETE", "/cart", {
      cookies, status: 422, body: { expectedVersion: added.body.version, unknown: true },
    });
    await call(cart.DELETE, "DELETE", "/cart", {
      cookies, status: 409, body: { expectedVersion: empty.body.version },
    });
    const cleared = await call(cart.DELETE, "DELETE", "/cart", {
      cookies, body: { expectedVersion: added.body.version },
    });
    expect(cleared.body.lines).toEqual([]);
    expect(cleared.body.subtotalRwf).toBe(0);
    expectConformance();
  });

  it("buy-now and restore-saved responses conform for set-aside and restore", async () => {
    const session = await call(sessionRoute.POST, "POST", "/session");
    const token = (session.res as unknown as { cookies: { get(n: string): { value: string } | undefined } }).cookies.get(GUEST_COOKIE)!.value;
    const cookies = { [GUEST_COOKIE]: token };
    const empty = await call(cart.GET, "GET", "/cart", { cookies });
    const withCleanser = await call(cartLines.POST, "POST", "/cart/lines", {
      cookies,
      body: { variantId: shop.cleanser.id, quantity: 1, expectedVersion: empty.body.version },
    });
    await call(cartBuyNow.POST, "POST", "/cart/buy-now", {
      cookies,
      status: 422,
      body: { variantId: shop.lipBrownie.id, quantity: 1, expectedVersion: withCleanser.body.version, unknown: true },
    });
    await call(cartBuyNow.POST, "POST", "/cart/buy-now", {
      cookies,
      status: 409,
      body: { variantId: shop.lipBrownie.id, quantity: 1, expectedVersion: empty.body.version },
    });
    const boughtNow = await call(cartBuyNow.POST, "POST", "/cart/buy-now", {
      cookies,
      body: { variantId: shop.lipBrownie.id, quantity: 1, expectedVersion: withCleanser.body.version },
    });
    expect(boughtNow.body.lines).toHaveLength(1);
    expect(boughtNow.body.savedForLater).toEqual({ lineCount: 1, itemCount: 1 });
    await call(cartSavedRestore.POST, "POST", "/cart/saved/restore", {
      cookies,
      status: 422,
      body: { expectedVersion: boughtNow.body.version, unknown: true },
    });
    await call(cartSavedRestore.POST, "POST", "/cart/saved/restore", {
      cookies,
      status: 409,
      body: { expectedVersion: withCleanser.body.version },
    });
    const restored = await call(cartSavedRestore.POST, "POST", "/cart/saved/restore", {
      cookies,
      body: { expectedVersion: boughtNow.body.version },
    });
    expect(restored.body.lines).toHaveLength(2);
    expect(restored.body.savedForLater).toBeNull();
    expectConformance();
  });

  it("staff-assisted orders: prepare a draft, prompt for it, and prompt an existing order", async () => {
    const ops = await staffHeader("OPERATIONS");
    const support = await staffHeader("SUPPORT");
    const draftBody = {
      lines: [{ variantId: shop.cleanser.id, quantity: 1 }],
      recipient: { name: "Contract Recipient", phone: "+250788555111" },
      destination: DEST_5KM,
      destinationConfirmed: "CUSTOMER_CONFIRMED",
    };
    await call(staffDrafts.POST, "POST", "/staff/orders/drafts", {
      status: 403,
      staff: support,
      body: draftBody,
    });
    const draftKey = `test-${randomUUID()}`;
    const draft = await call(staffDrafts.POST, "POST", "/staff/orders/drafts", {
      status: 201,
      staff: ops,
      body: draftBody,
      idempotencyKey: draftKey,
    });
    const promptBody = {
      draftKey,
      checkoutId: draft.body.checkoutId,
      expectedRevision: draft.body.revision,
      quoteId: draft.body.quoteId,
      acceptedTotalRwf: draft.body.totalRwf,
      method: "MTN_MOMO_RWA",
      payerPhone: "+250788123000",
      customerConfirmed: true,
    };
    // A draft key this staff member never used resolves nothing.
    await call(staffDraftPayment.POST, "POST", "/staff/orders/drafts/payment", {
      status: 404,
      staff: ops,
      body: { ...promptBody, draftKey: `test-${randomUUID()}` },
    });
    const prompt = await call(staffDraftPayment.POST, "POST", "/staff/orders/drafts/payment", {
      status: 202,
      staff: ops,
      body: promptBody,
    });
    expect(prompt.body.replayed).toBe(false);
    expect(await db().order.count()).toBe(1);

    // An existing order whose first payment failed can be prompted again by staff.
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const first = await pay(customer, await readyCheckout(customer), { phone: "+250788123001" });
    await drainJobs();
    await settleAndDrain(6);
    const failed = await db().paymentAttempt.findUniqueOrThrow({ where: { id: first.attemptId } });
    const existing = await db().order.findUniqueOrThrow({ where: { id: failed.orderId } });
    // The failure cleared the quote; staff re-quote it (CC-43) instead of a customer browser.
    const quotePath = `/staff/orders/${existing.id}/quote`;
    await call(staffOrderQuote.POST, "POST", quotePath, {
      status: 403,
      staff: support,
      params: { orderId: existing.id },
      body: { expectedVersion: existing.version },
    });
    const requoted = await call(staffOrderQuote.POST, "POST", quotePath, {
      staff: ops,
      params: { orderId: existing.id },
      body: { expectedVersion: existing.version },
    });
    const retryBody = {
      expectedVersion: existing.version,
      expectedRevision: requoted.body.expectedRevision,
      quoteId: requoted.body.quoteId,
      acceptedTotalRwf: requoted.body.totalRwf,
      method: "MTN_MOMO_RWA",
      payerPhone: "+250788123000",
      customerConfirmed: true,
    };
    const orderPath = `/staff/orders/${existing.id}/payment`;
    await call(staffOrderPayment.POST, "POST", orderPath, {
      status: 409,
      staff: ops,
      params: { orderId: existing.id },
      body: { ...retryBody, expectedVersion: existing.version + 1 },
    });
    const retried = await call(staffOrderPayment.POST, "POST", orderPath, {
      status: 202,
      staff: ops,
      params: { orderId: existing.id },
      body: retryBody,
    });
    expect(retried.body.replayed).toBe(false);
    expectConformance();
  });

  it("Neza chat and event responses conform when disabled, enabled and invalid (CC-47)", async () => {
    const session = await call(sessionRoute.POST, "POST", "/session");
    const token = (session.res as unknown as { cookies: { get(n: string): { value: string } | undefined } }).cookies.get(GUEST_COOKIE)!.value;
    const cookies = { [GUEST_COOKIE]: token };
    const message = (text: string) => ({
      locale: "en",
      turnId: randomUUID(),
      disclosureVersion: "synthetic-v1",
      messages: [{ role: "user", text }],
    });
    await call(nezaChat.POST, "POST", "/neza/chat", { cookies, status: 503, body: message("What is BeautyBOX?") });
    await call(nezaEvents.POST, "POST", "/neza/events", { cookies, status: 503, body: { event: "PRODUCT_OPEN", locale: "en" } });

    const admin = await staffHeader("ADMIN");
    const current = await call(settingsRoute.GET, "GET", "/staff/settings", { staff: admin });
    const { version: _v, publicationBlocks: _p, ...editable } = current.body;
    await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      staff: admin,
      body: {
        expectedVersion: current.body.version,
        settings: { ...editable, nezaEnabled: true, nezaProfile: "synthetic-v1", nezaCurrency: "USD", nezaAllowanceMicros: 5_000_000 },
        reason: "Synthetic Neza contract check",
      },
    });

    const answer = await call(nezaChat.POST, "POST", "/neza/chat", { cookies, body: message("What is BeautyBOX?") });
    expect(answer.body.code).toBe("OK");
    const products = await call(nezaChat.POST, "POST", "/neza/chat", { cookies, body: message("Show me a lipstick") });
    expect(products.body.code).toBe("OK");
    await call(nezaChat.POST, "POST", "/neza/chat", { cookies, body: message("Where is my order?") });
    await call(nezaChat.POST, "POST", "/neza/chat", { cookies, status: 422, body: { ...message("Hello"), unknown: true } });
    await call(nezaEvents.POST, "POST", "/neza/events", { cookies, body: { event: "PERSON_OPEN", locale: "fr" } });
    await call(nezaEvents.POST, "POST", "/neza/events", { cookies, status: 422, body: { event: "CRITERION_EDIT", locale: "fr" } });
    expectConformance();
  });

  it("shopper features, cart review, payment recovery and alert consent conform (CC-48)", async () => {
    const initial = await call(mobileApp.GET, "GET", "/mobile-app");
    expect(initial.body).toMatchObject({ pwaCart: false, pwaPush: false, pushKey: null });
    const staff = await staffHeader("ADMIN");
    const current = await call(settingsRoute.GET, "GET", "/staff/settings", { staff });
    const { version, publicationBlocks: _blocks, ...settings } = current.body;
    await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      staff,
      body: {
        expectedVersion: version,
        settings: { ...settings, pwaCart: true, pwaRecovery: true },
        reason: "Synthetic shopper app contract check",
      },
    });

    const { cookies, orderId, attemptId } = await purchase();
    const record = await db().idempotencyRecord.findFirstOrThrow({
      where: { resourceId: attemptId, resourceType: "payment_attempt" },
    });
    const recovered = await call(mobilePayment.POST, "POST", "/mobile-app/payment", {
      cookies,
      body: { digest: record.keyHash },
    });
    expect(recovered.body).toEqual({ attemptId, state: "SUCCEEDED" });
    await call(mobilePayment.POST, "POST", "/mobile-app/payment", {
      cookies,
      status: 404,
      body: { digest: "0".repeat(64) },
    });

    const empty = await call(cart.GET, "GET", "/cart", { cookies });
    const line = {
      cartId: empty.body.id,
      expectedVersion: empty.body.version,
      variantId: shop.cleanser.id,
      quantity: 1,
      seenPrice: 1,
    };
    const review = await call(cartSync.POST, "POST", "/cart/sync", { cookies, body: line });
    expect(review.body.review).toMatchObject({ reason: "price", price: 15000 });
    await call(cartSync.POST, "POST", "/cart/sync", {
      cookies,
      body: { ...line, seenPrice: 15000 },
    });
    await call(cartSync.POST, "POST", "/cart/sync", { cookies, status: 409, body: line });

    const subscription = {
      endpoint: "https://web.push.apple.com/" + randomUUID(),
      keys: {
        auth: randomBytes(16).toString("base64url"),
        p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      },
    };
    const body = { subscription, locale: "fr", orderId };
    await call(alerts.POST, "POST", "/mobile-app/alerts", { cookies, body, status: 409 });
    const consent = await call(alerts.PUT, "PUT", "/mobile-app/alerts", { cookies, body });
    expect(consent.body).toEqual({ enabled: false });
    await call(alerts.DELETE, "DELETE", "/mobile-app/alerts", { body: subscription });
    expectConformance();
  });

  it("vendor sign-up, onboarding, branding and KYC uploads, step-up, MFA and submission conform (CC-49)", async () => {
    const email = `contract-vendor-${randomUUID().slice(0, 8)}@example.test`;
    const signup = { email, password: "correct horse 9 staple", displayName: "Contract Vendor", turnstileToken: "test-pass" };
    await call(vendorSignup.POST, "POST", "/vendor/signup", { status: 403, body: signup });
    const settings = await currentSettings();
    await db().settingsVersion.create({
      data: {
        ...settings, id: randomUUID(), version: settings.version + 1, createdAt: new Date(),
        supportContact: settings.supportContact ?? undefined, vendorSignupEnabled: true, reason: "Synthetic vendor contract check",
      },
    });
    await call(vendorSignup.POST, "POST", "/vendor/signup", { status: 403, body: { ...signup, turnstileToken: "wrong" } });
    await call(vendorSignup.POST, "POST", "/vendor/signup", { status: 422, body: { ...signup, status: "APPROVED" } });
    const created = await call(vendorSignup.POST, "POST", "/vendor/signup", { status: 201, body: signup });
    expect(created.body).toEqual({ status: "DRAFT", emailConfirmationRequired: false });
    const member = await db().sellerMembership.findFirstOrThrow({ where: { email } });
    const vendor = `${member.authUserId}:aal1`;

    const initial = await call(vendorOnboarding.GET, "GET", "/vendor/onboarding", { vendor });
    expect(initial.body).toMatchObject({ status: "DRAFT", version: 1, documents: [] });
    await call(vendorOnboarding.GET, "GET", "/vendor/onboarding", { status: 401 });
    await call(vendorOnboarding.PUT, "PUT", "/vendor/onboarding", {
      vendor, status: 422, body: { expectedVersion: 1, onboardingStep: 1, status: "APPROVED" },
    });

    const logo = await sharp({ create: { width: 420, height: 420, channels: 3, background: "teal" } }).png().toBuffer();
    const mediaIntent = await call(vendorMediaIntents.POST, "POST", "/vendor/media/upload-intents", {
      vendor, body: { purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: logo.length },
    });
    const uploadId = mediaIntent.body.uploadId as string;
    // Product photos need an approved shop (M2c requirePhotoAccess); this shop is still a draft.
    const photoIntent = await call(vendorMediaIntents.POST, "POST", "/vendor/media/upload-intents", {
      vendor, status: 403, body: { purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: 5 },
    });
    expect(photoIntent.body).toMatchObject({ code: "FORBIDDEN", message: "Your shop needs approval to add products." });
    // The route still validates its input: an unknown purpose and an unsupported type are refused.
    await call(vendorMediaIntents.POST, "POST", "/vendor/media/upload-intents", {
      vendor, status: 422, body: { purpose: "KYC_DOCUMENT", mimeType: "image/png", sizeBytes: 5 },
    });
    await call(vendorMediaIntents.POST, "POST", "/vendor/media/upload-intents", {
      vendor, status: 422, body: { purpose: "SHOP_BRANDING", mimeType: "image/gif", sizeBytes: 5 },
    });
    await call(vendorMediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, {
      vendor, params: { uploadId }, raw: logo, contentType: "image/png",
    });
    await call(vendorMediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, {
      vendor, params: { uploadId }, raw: logo, contentType: "image/jpeg", status: 422,
    });
    const finalized = await call(vendorMediaFinalize.POST, "POST", `/vendor/media/${uploadId}/finalize`, {
      vendor, params: { uploadId }, body: { alt: "Contract logo" },
    });
    expect(finalized.body.state).toBe("FINALIZED");
    await call(vendorMediaFinalize.POST, "POST", `/vendor/media/${randomUUID()}/finalize`, {
      vendor, params: { uploadId: randomUUID() }, status: 404, body: { alt: "" },
    });

    for (const docType of ["RDB_CERTIFICATE", "TIN_CERTIFICATE"]) {
      const intent = await call(vendorKycIntents.POST, "POST", "/vendor/kyc/upload-intents", {
        vendor, body: { docType, mimeType: "image/png", sizeBytes: logo.length },
      });
      const docId = intent.body.docId as string;
      await call(vendorKycContent.PUT, "PUT", `/vendor/kyc/${docId}/content`, {
        vendor, params: { docId }, raw: logo, contentType: "image/png",
      });
      const reviewed = await call(vendorKycFinalize.POST, "POST", `/vendor/kyc/${docId}/finalize`, {
        vendor, params: { docId }, body: {},
      });
      expect(reviewed.body.status).toBe("REVIEW_READY");
    }
    await call(vendorKycIntents.POST, "POST", "/vendor/kyc/upload-intents", {
      vendor, status: 422, body: { docType: "PASSPORT", mimeType: "image/svg+xml", sizeBytes: 5 },
    });
    const badKycIntent = await call(vendorKycIntents.POST, "POST", "/vendor/kyc/upload-intents", {
      vendor, body: { docType: "PASSPORT", mimeType: "image/png", sizeBytes: 12 },
    });
    const badDoc = badKycIntent.body.docId as string;
    await call(vendorKycContent.PUT, "PUT", `/vendor/kyc/${badDoc}/content`, {
      vendor, params: { docId: badDoc }, raw: Buffer.from("not-an-img!"), contentType: "image/png", status: 422,
    });
    await call(vendorKycContent.PUT, "PUT", `/vendor/kyc/${badDoc}/content`, {
      vendor, params: { docId: badDoc }, raw: Buffer.alloc(12, 1), contentType: "image/png",
    });
    await call(vendorKycFinalize.POST, "POST", `/vendor/kyc/${badDoc}/finalize`, {
      vendor, params: { docId: badDoc }, status: 422, body: {},
    });

    // A code is only issued while e-mail can be sent.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter({ persist: false }) });
    const incomplete = await call(vendorStepUp.POST, "POST", "/vendor/step-up", {
      vendor, body: { action: "VENDOR_ONBOARDING_SUBMIT" },
    });
    expect(Object.keys(incomplete.body).sort()).toEqual(["challengeId", "expiresAt"]);
    await call(vendorSubmit.POST, "POST", "/vendor/onboarding/submit", {
      vendor, status: 422, body: {
        expectedVersion: 1, challengeId: incomplete.body.challengeId, otp: "000000", turnstileToken: "test-pass",
        agreementVersion: "2026-12-v1", agreementAccepted: true,
      },
    });

    await call(vendorOnboarding.PUT, "PUT", "/vendor/onboarding", {
      vendor, status: 409, body: { expectedVersion: 9, onboardingStep: 1, shopName: "Stale" },
    });
    const draft = await call(vendorOnboarding.PUT, "PUT", "/vendor/onboarding", {
      vendor, body: {
        expectedVersion: 1, onboardingStep: 4, shopName: "Contract Vendor Shop", bio: "Synthetic shop.",
        neighborhood: "Remera", entityType: "REGISTERED_BUSINESS", contactPhone: "0788 123 456", businessTin: "123456789",
        dispatch: { label: "Contract studio", addressText: "KG 11 Ave, Remera, Kigali", lat: -1.95, lng: 30.1, hours: HOURS_PRESETS.MON_SAT.hours },
        kycHolderName: "Amina Uwase",
        payout: { method: "MTN_MOMO_RWA", destination: "0788 123 457", accountHolderName: "Contract Owner" },
        logoUploadId: uploadId,
      },
    });
    expect(draft.body).toMatchObject({
      version: 2, slug: "contract-vendor-shop", contactPhoneMasked: "+250 7•• ••• 456", businessTinMasked: "•••••6789", logoUploadId: uploadId,
    });
    expect(JSON.stringify(draft.body)).not.toMatch(/788123456|123456789|v1\./);
    await call(vendorOnboarding.PUT, "PUT", "/vendor/onboarding", {
      vendor, status: 422, body: { expectedVersion: 2, onboardingStep: 4, slug: "manual-address" },
    });

    await call(vendorMfa.GET, "GET", "/vendor/mfa", { vendor, body: undefined });
    await call(vendorMfa.POST, "POST", "/vendor/mfa", { vendor, status: 403, body: {} });
    const mfa = await call(vendorMfa.POST, "POST", "/vendor/mfa", { vendor: `${member.authUserId}:aal2`, body: {} });
    expect(mfa.body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });

    advanceSeconds(61);
    const aal2 = `${member.authUserId}:aal2`;
    // With no e-mail provider no code can be sent, so none is issued.
    setAdaptersForTests({ sms, email: new DisabledEmailAdapter() });
    const unsendable = await call(vendorStepUp.POST, "POST", "/vendor/step-up", { vendor: aal2, status: 503, body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
    expect(unsendable.body.code).toBe("PROVIDER_UNAVAILABLE");
    setAdaptersForTests({ sms, email: new FakeEmailAdapter({ persist: false }) });
    const active = () => call(vendorStepUpActive.GET, "GET", "/vendor/step-up/active?action=VENDOR_ONBOARDING_SUBMIT", { vendor: aal2 });
    const issued = await call(vendorStepUp.POST, "POST", "/vendor/step-up", { vendor: aal2, body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
    expect((await active()).body).toMatchObject({ challenge: { challengeId: issued.body.challengeId, version: 2 } });
    await call(vendorStepUpActive.GET, "GET", "/vendor/step-up/active?action=SOMETHING_ELSE", { vendor: aal2, status: 422 });
    await call(vendorStepUp.POST, "POST", "/vendor/step-up", { vendor: aal2, status: 422, body: { action: "SOMETHING_ELSE" } });
    const message = await db().vendorNotification.findFirstOrThrow({
      where: { eventType: "VENDOR_STEP_UP_OTP", payload: { path: ["challengeId"], equals: issued.body.challengeId as string } },
    });
    const submitted = await call(vendorSubmit.POST, "POST", "/vendor/onboarding/submit", {
      vendor: aal2, body: {
        expectedVersion: 2, challengeId: issued.body.challengeId, turnstileToken: "test-pass",
        otp: decryptField((message.payload as { encryptedOtp: string }).encryptedOtp),
        agreementVersion: "2026-12-v1", agreementAccepted: true,
      },
    });
    expect(submitted.body).toMatchObject({ status: "PENDING_APPROVAL", resubmitCount: 0 });

    // Staff review of the same application (CC-49, staff side).
    const sellerId = member.sellerId;
    const [admin, ops, finance] = [await staffHeader("ADMIN"), await staffHeader("OPERATIONS"), await staffHeader("FINANCE")];
    await call(staffVendors.GET, "GET", "/staff/vendors", { status: 401 });
    const queue = await call(staffVendors.GET, "GET", "/staff/vendors?status=PENDING_APPROVAL&limit=10", { staff: finance });
    expect((queue.body.items as { sellerId: string }[]).map((item) => item.sellerId)).toEqual([sellerId]);
    await call(staffVendors.GET, "GET", "/staff/vendors?status=BOGUS", { staff: finance, status: 422 });
    const blind = await call(staffVendor.GET, "GET", `/staff/vendors/${sellerId}`, { staff: finance, params: { sellerId } });
    expect(blind.body).toMatchObject({ canViewKyc: false, kycDocuments: [], status: "PENDING_APPROVAL" });
    const detail = await call(staffVendor.GET, "GET", `/staff/vendors/${sellerId}`, { staff: ops, params: { sellerId } });
    expect(detail.body).toMatchObject({ canViewKyc: true, readiness: { complete: true, missing: [] }, businessTinMasked: "•••••6789" });
    expect(JSON.stringify(detail.body)).not.toMatch(/788123456|123456789|788123457|v1\./);
    const docId = (detail.body.kycDocuments as { docId: string }[])[0]!.docId;
    await call(staffVendor.GET, "GET", `/staff/vendors/${shop.seller.id}`, { staff: ops, status: 404, params: { sellerId: shop.seller.id } });

    const meta = await call(staffVendorKyc.GET, "GET", `/staff/vendors/${sellerId}/kyc/${docId}?meta=1`, { staff: ops, params: { sellerId, docId } });
    expect(meta.body).toMatchObject({ docId, sellerId, status: "REVIEW_READY", artifactPages: 1 });
    await call(staffVendorKyc.GET, "GET", `/staff/vendors/${sellerId}/kyc/${docId}?meta=1`, { staff: finance, status: 403, params: { sellerId, docId } });
    await call(staffVendorKyc.GET, "GET", `/staff/vendors/${sellerId}/kyc/${randomUUID()}?meta=1`, { staff: ops, status: 404, params: { sellerId, docId: randomUUID() } });
    const imageResponse = await (staffVendorKyc.GET as unknown as Handler)(
      new NextRequest(`${origin()}/api/v1/staff/vendors/${sellerId}/kyc/${docId}`, { headers: { "x-test-staff": ops } }),
      { params: Promise.resolve({ sellerId, docId }) },
    );
    expect(imageResponse.status).toBe(200);
    expect(imageResponse.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await imageResponse.arrayBuffer()).subarray(1, 4).toString("latin1")).toBe("PNG");
    const imageContent = contract.paths["/staff/vendors/{sellerId}/kyc/{docId}"]!.get!.responses["200"]!.content!;
    expect(Object.keys(imageContent).sort()).toEqual(["application/json", "image/png"]);

    await call(staffVendor.PATCH, "PATCH", `/staff/vendors/${sellerId}`, {
      staff: ops, status: 403, params: { sellerId }, body: { expectedVersion: 5, reason: "No", trustedAutoPublish: true },
    });
    await call(staffVendor.PATCH, "PATCH", `/staff/vendors/${sellerId}`, {
      staff: admin, status: 422, params: { sellerId }, body: { expectedVersion: 5, reason: "None" },
    });
    const commercial = await call(staffVendor.PATCH, "PATCH", `/staff/vendors/${sellerId}`, {
      staff: admin, params: { sellerId }, body: { expectedVersion: detail.body.version, reason: "Founding partner.", commissionBpsOverride: 800, trustedAutoPublish: true },
    });
    expect(commercial.body).toMatchObject({ commissionBpsOverride: 800, trustedAutoPublish: true });
    const documents = (detail.body.kycDocuments as { docId: string; sha256: string }[]).map(({ docId, sha256 }) => ({ docId, sha256 }));
    const decisionBody = { expectedVersion: commercial.body.version, decision: "APPROVE", reason: "Documents match.", documents };
    await call(staffVendorDecision.POST, "POST", `/staff/vendors/${sellerId}/decision`, { staff: finance, status: 403, params: { sellerId }, body: decisionBody });
    await call(staffVendorDecision.POST, "POST", `/staff/vendors/${sellerId}/decision`, { staff: ops, status: 409, params: { sellerId }, body: { ...decisionBody, expectedVersion: 99 } });
    const approved = await call(staffVendorDecision.POST, "POST", `/staff/vendors/${sellerId}/decision`, { staff: ops, params: { sellerId }, body: decisionBody });
    expect(approved.body).toMatchObject({ status: "APPROVED", kycDocuments: [{ status: "APPROVED" }, { status: "APPROVED" }] });
    await call(staffVendorDecision.POST, "POST", `/staff/vendors/${sellerId}/decision`, { staff: ops, status: 409, params: { sellerId }, body: { ...decisionBody, expectedVersion: approved.body.version } });
    const suspended = await call(staffVendorDecision.POST, "POST", `/staff/vendors/${sellerId}/decision`, {
      staff: admin, params: { sellerId }, body: { expectedVersion: approved.body.version, decision: "SUSPEND", reason: "Complaint." },
    });
    expect(suspended.body).toMatchObject({ status: "SUSPENDED", isPaused: true });

    await call(staffVendorMfa.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { staff: ops, status: 403, params: { sellerId }, body: { reason: "No" } });
    const reset = await call(staffVendorMfa.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { staff: admin, params: { sellerId }, body: { reason: "Lost authenticator." } });
    expect(reset.body).toEqual({ sellerId, mfaState: "RECOVERY_PENDING" });
    await call(staffVendorMfa.POST, "POST", `/staff/vendors/${shop.seller.id}/mfa-reset`, { staff: admin, status: 404, params: { sellerId: shop.seller.id }, body: { reason: "No" } });

    // The two vendor switches are part of the staff settings contract: read, then written back through PUT.
    const settingsView = await call(settingsRoute.GET, "GET", "/staff/settings", { staff: admin });
    expect(settingsView.body).toMatchObject({ vendorSignupEnabled: true, marketplaceEnabled: false });
    const { version: settingsVersion, publicationBlocks: _blocks, ...editableSettings } = settingsView.body;
    const closedSignup = await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      staff: admin, body: { expectedVersion: settingsVersion, settings: { ...editableSettings, vendorSignupEnabled: false }, reason: "Close vendor sign-up" },
    });
    expect(closedSignup.body).toMatchObject({ vendorSignupEnabled: false, marketplaceEnabled: false, quoteTtlSeconds: editableSettings.quoteTtlSeconds });
    const reopenedSignup = await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      staff: admin, body: { expectedVersion: closedSignup.body.version, settings: { ...editableSettings, vendorSignupEnabled: true }, reason: "Open vendor sign-up" },
    });
    expect(reopenedSignup.body).toMatchObject({ vendorSignupEnabled: true, marketplaceEnabled: false, quoteTtlSeconds: editableSettings.quoteTtlSeconds });
    expectConformance();
  });

  it("seller app, seller push, Google sign-in intent and the account binding conform (CC-51)", async () => {
    const admin = await staffHeader("ADMIN");
    const configure = async (flags: Record<string, unknown>) => {
      const current = await call(settingsRoute.GET, "GET", "/staff/settings", { staff: admin });
      const { version, publicationBlocks: _blocks, ...editable } = current.body;
      return call(settingsRoute.PUT, "PUT", "/staff/settings", {
        staff: admin, body: { expectedVersion: version, settings: { ...editable, ...flags }, reason: "Synthetic seller app contract check" },
      });
    };
    expect((await call(vendorApp.GET, "GET", "/vendor/app")).body).toMatchObject({ pushKey: null });
    await configure({ vendorSignupEnabled: true });
    const email = `contract-seller-app-${randomUUID().slice(0, 8)}@example.test`;
    await call(vendorSignup.POST, "POST", "/vendor/signup", {
      status: 201, body: { email, password: "correct horse 9 staple", displayName: "Contract Seller App", turnstileToken: "test-pass" },
    });
    const member = await db().sellerMembership.findFirstOrThrow({ where: { email } });
    const vendor = `${member.authUserId}:aal1`;
    const subscription = {
      endpoint: "https://fcm.googleapis.com/fcm/send/" + randomUUID(),
      keys: { auth: randomBytes(16).toString("base64url"), p256dh: createECDH("prime256v1").generateKeys().toString("base64url") },
    };

    // Seller push is off by default: enrolling is refused and the browser is not enrolled.
    const disabled = await call(vendorPush.POST, "POST", "/vendor/push", { vendor, status: 409, body: { subscription } });
    expect(disabled.body.message).toMatch(/shop updates/i);
    expect((await call(vendorPushStatus.POST, "POST", "/vendor/push/status", { vendor, body: { subscription } })).body).toEqual({ enrolled: false });
    await call(vendorPush.DELETE, "DELETE", "/vendor/push", { vendor, status: 404, body: { endpoint: subscription.endpoint } });
    await call(vendorPush.POST, "POST", "/vendor/push", { status: 401, body: { subscription } });

    const settings = await configure({ vendorPushEnabled: true });
    expect(settings.body).toMatchObject({ vendorPushEnabled: true, pwaPush: false });
    const vapid = vi.spyOn(mobileSettings, "vapid").mockReturnValue({ publicKey: "simulated-public-key", privateKey: "simulated", subject: "mailto:test@example.test" });
    try {
      expect((await call(vendorApp.GET, "GET", "/vendor/app")).body).toMatchObject({ pushKey: "simulated-public-key" });
      expect((await call(vendorPush.POST, "POST", "/vendor/push", { vendor, body: { subscription } })).body).toEqual({ enrolled: true });
      await call(vendorPush.POST, "POST", "/vendor/push", { vendor, status: 422, body: { subscription, sellerId: randomUUID() } });
      expect((await call(vendorPushStatus.POST, "POST", "/vendor/push/status", { vendor, body: { subscription } })).body).toEqual({ enrolled: true });
      expect((await call(vendorPush.DELETE, "DELETE", "/vendor/push", { vendor, body: { endpoint: subscription.endpoint } })).body).toEqual({ enrolled: false });
    } finally {
      vapid.mockRestore();
    }

    // A screen opened for another account is refused before anything is read or written.
    const other = randomUUID();
    const stale = await call(vendorOnboarding.GET, "GET", `/vendor/onboarding?expectedSellerId=${other}`, { vendor, status: 409 });
    expect(stale.body.code).toBe("ACCOUNT_CHANGED");
    await call(vendorStepUp.POST, "POST", "/vendor/step-up", { vendor, status: 409, body: { action: "VENDOR_ONBOARDING_SUBMIT", expectedSellerId: other } });
    await call(vendorStepUpActive.GET, "GET", `/vendor/step-up/active?action=VENDOR_ONBOARDING_SUBMIT&expectedSellerId=${other}`, { vendor, status: 409 });
    const recovery = await call(vendorMfa.GET, "GET", "/vendor/mfa?purpose=password-reset", { vendor: vendor + ":recovery" });
    expect(recovery.body).toEqual({ method: "PASSWORD" });
    const bound = await call(vendorOnboarding.GET, "GET", `/vendor/onboarding?expectedSellerId=${member.sellerId}`, { vendor });
    expect(bound.body).toMatchObject({ phoneRevision: null, tinRevision: null });
    await call(vendorOnboarding.PUT, "PUT", "/vendor/onboarding", {
      vendor, status: 409, body: { expectedVersion: bound.body.version, onboardingStep: 1, shopName: "Other screen", expectedSellerId: other, autosave: true },
    });
    const autosaved = await call(vendorOnboarding.PUT, "PUT", "/vendor/onboarding", {
      vendor, body: { expectedVersion: bound.body.version, onboardingStep: 1, shopName: "Typed shop name", expectedSellerId: member.sellerId, autosave: true },
    });
    expect(autosaved.body).toMatchObject({ shopName: "Typed shop name", phoneRevision: null });
    await call(vendorKycIntents.POST, "POST", "/vendor/kyc/upload-intents", {
      vendor, status: 409, body: { expectedSellerId: other, docType: "PASSPORT", mimeType: "image/png", sizeBytes: 12 },
    });
    await call(vendorMediaIntents.POST, "POST", "/vendor/media/upload-intents", {
      vendor, status: 409, body: { expectedSellerId: other, purpose: "SHOP_BRANDING", mimeType: "image/png", sizeBytes: 12 },
    });

    // Seller Google sign-in: 404 while the switch is off; with it on, a passed check gives an intent.
    await call(vendorOAuthIntent.POST, "POST", "/vendor/oauth/intent", { status: 404, body: { purpose: "signin", turnstileToken: "test-pass" } });
    vi.stubEnv("VENDOR_GOOGLE_SIGN_IN", "on");
    resetServerEnvForTests();
    try {
      await call(vendorOAuthIntent.POST, "POST", "/vendor/oauth/intent", { status: 403, body: { purpose: "signin", turnstileToken: "wrong" } });
      await call(vendorOAuthIntent.POST, "POST", "/vendor/oauth/intent", { status: 422, body: { purpose: "admin", turnstileToken: "test-pass" } });
      const started = await call(vendorOAuthIntent.POST, "POST", "/vendor/oauth/intent", { body: { purpose: "signin", turnstileToken: "test-pass" } });
      expect(started.body).toEqual({ status: "READY", attempt: expect.any(String) });
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvForTests();
    }
    expectConformance();
  });

  it("seller catalogue, promotions and moderation conform (CC-52)", async () => {
    setAdaptersForTests({ sms, email: new FakeEmailAdapter({ persist: false }) });
    const shopA = await approvedVendor();
    const shopB = await approvedVendor();
    const vendor = shopA.session;
    const photo = async () => {
      const bytes = await sharp({ create: { width: 1600, height: 1000, channels: 3, background: "pink" } }).png().toBuffer();
      const intent = await call(vendorMediaIntents.POST, "POST", "/vendor/media/upload-intents", {
        vendor, body: { purpose: "PRODUCT_PHOTO", mimeType: "image/png", sizeBytes: bytes.length },
      });
      const uploadId = intent.body.uploadId as string;
      await call(vendorMediaContent.PUT, "PUT", `/vendor/media/${uploadId}/content`, { vendor, params: { uploadId }, raw: bytes, contentType: "image/png" });
      const done = await call(vendorMediaFinalize.POST, "POST", `/vendor/media/${uploadId}/finalize`, { vendor, params: { uploadId }, body: { alt: "Contract cream" } });
      // Re-encoded to at most 1200 px on the longest side (DR-164), with the owner's preview address.
      expect(done.body).toMatchObject({ state: "FINALIZED", width: 1200, height: 750, url: expect.stringContaining(`/media/products/${uploadId}.webp`) });
      return uploadId;
    };
    const [cover, second] = [await photo(), await photo()];
    const categoryId = (await db().category.findUniqueOrThrow({ where: { slug: "makeup" } })).id;

    // Composer draft: none yet, then saved and read back; a stale version is refused.
    expect((await call(vendorProductDrafts.GET, "GET", "/vendor/products/drafts", { vendor })).body).toBeNull();
    const saved = await call(vendorProductDrafts.PUT, "PUT", "/vendor/products/drafts", {
      vendor, body: { expectedVersion: null, payload: { title: "Contract cream", photoUploadIds: [cover], categoryId: "", priceRwf: null } },
    });
    expect(saved.body).toEqual({ id: expect.any(String), version: 1 });
    await call(vendorProductDrafts.PUT, "PUT", "/vendor/products/drafts", { vendor, status: 409, body: { expectedVersion: null, payload: {} } });
    const draftId = saved.body.id as string;
    expect((await call(vendorProductDrafts.GET, "GET", `/vendor/products/drafts?draftId=${draftId}`, { vendor })).body)
      .toMatchObject({ id: draftId, version: 1, payload: { title: "Contract cream" } });

    // Submission: privileged fields are refused; the product waits for review as a draft.
    const listing = { title: "Contract cream", brand: "Contract", categoryId, description: "A synthetic test cream.", photoUploadIds: [cover], priceRwf: 15000, stock: 4 };
    await call(vendorProducts.POST, "POST", "/vendor/products", { vendor, status: 422, body: { ...listing, moderationState: "APPROVED" } });
    const submitted = await call(vendorProducts.POST, "POST", "/vendor/products", {
      vendor, status: 201, body: { ...listing, draftId, expectedVersion: 1 },
    });
    expect(submitted.body).toEqual({ productId: expect.any(String), moderationState: "PENDING_REVIEW" });
    const productId = submitted.body.productId as string;
    const page = await call(vendorProducts.GET, "GET", "/vendor/products", { vendor });
    expect(page.body).toMatchObject({ nextCursor: null, items: [{ id: productId, moderationState: "PENDING_REVIEW", publishState: "DRAFT" }] });
    const read = () => call(vendorProduct.GET, "GET", `/vendor/products/${productId}`, { vendor, params: { productId } });
    const product = await read();
    expect(product.body.media).toEqual([expect.objectContaining({ uploadId: cover, reviewState: "PENDING" })]);
    await call(vendorProduct.GET, "GET", `/vendor/products/${productId}`, { vendor: shopB.session, params: { productId }, status: 404 });

    // Stock: one vendor-managed lot per option, versioned on the lot.
    const variant = (product.body.variants as Json[])[0]!;
    const lotVersion = variant.lotVersion as number;
    const stockPath = `/vendor/products/${productId}/stock`;
    const stocked = await call(vendorProductStock.POST, "POST", stockPath, {
      vendor, params: { productId }, body: { variantId: variant.id, expectedVersion: lotVersion, delta: 2 },
    });
    expect(stocked.body).toEqual({ onHand: 6, reserved: 0, available: 6, version: lotVersion + 1 });
    await call(vendorProductStock.POST, "POST", stockPath, { vendor, params: { productId }, status: 409, body: { variantId: variant.id, expectedVersion: lotVersion, delta: 1 } });

    // Staff → Moderation: only catalog.moderate; the decision needs every check and a note to send back.
    const ops = await staffHeader("OPERATIONS");
    await call(moderationQueue.GET, "GET", "/staff/moderation", { staff: await staffHeader("FINANCE"), status: 403 });
    await call(moderationQueue.GET, "GET", "/staff/moderation?state=NOT_REQUIRED", { staff: ops, status: 422 });
    const queue = await call(moderationQueue.GET, "GET", "/staff/moderation?limit=10", { staff: ops });
    expect(queue.body).toMatchObject({ nextCursor: null, items: [{ productId, moderationState: "PENDING_REVIEW", photoCount: 1 }] });
    const decide = async (decision: string, extra: Json = {}, status?: number) => {
      const item = await call(moderationItem.GET, "GET", `/staff/moderation/${productId}`, { staff: ops, params: { productId } });
      const checks = Object.fromEntries((item.body.checks as Json[]).map((check) => [check.id, true]));
      return call(moderationDecision.POST, "POST", `/staff/moderation/${productId}/decision`, {
        staff: ops, params: { productId }, status, body: { expectedVersion: (item.body.product as Json).version, decision, checks, ...extra },
      });
    };
    await call(moderationItem.GET, "GET", `/staff/moderation/${randomUUID()}`, { staff: ops, params: { productId: randomUUID() }, status: 404 });
    await decide("REJECT", {}, 422);
    const approved = await decide("APPROVE");
    expect(approved.body).toMatchObject({ product: { moderationState: "APPROVED", moderatedBy: "Contract OPERATIONS" }, decisions: ["REJECT", "SUSPEND"] });
    // The Approved tab (R17) lists it with its shop status.
    const approvedTab = await call(moderationQueue.GET, "GET", "/staff/moderation?state=APPROVED", { staff: ops });
    expect(approvedTab.body).toMatchObject({ items: [{ productId, moderationState: "APPROVED" }] });

    // Edits: a price stays live; a text change or a new photo sends it back; a reorder does not.
    const edit = async (body: Json, status?: number) => {
      const current = await read();
      return call(vendorProduct.PATCH, "PATCH", `/vendor/products/${productId}`, {
        vendor, params: { productId }, status, body: { expectedVersion: current.body.version, ...body },
      });
    };
    await edit({ sellerId: shopB.sellerId }, 422);
    expect((await edit({ variants: [{ id: variant.id, priceRwf: 16000 }] })).body).toEqual({ moderationState: "APPROVED", reReview: false });
    expect((await edit({ photoUploadIds: [cover, second] })).body).toEqual({ moderationState: "PENDING_REVIEW", reReview: true });
    await decide("APPROVE");
    expect((await edit({ photoUploadIds: [second, cover] })).body).toEqual({ moderationState: "APPROVED", reReview: false });

    // Offers and bundles: guard rails on the server; another shop's product is missing.
    const at = Date.now();
    const window = { startsAt: new Date(at - 60_000).toISOString(), endsAt: new Date(at + 86_400_000).toISOString() };
    const offer = await call(vendorOffers.POST, "POST", "/vendor/promotions/offers", { vendor, status: 201, body: { productId, percentOff: 10, ...window } });
    expect(offer.body).toMatchObject({ productId, percentOff: 10, productTitle: "Contract cream" });
    const preview = await call(vendorOffers.POST, "POST", "/vendor/promotions/offers", { vendor, status: 422, body: { productId, percentOff: 30, ...window } });
    expect(preview.body.code).toBe("PREVIEW_REQUIRED");
    const offerId = offer.body.id as string;
    await call(vendorOfferEnd.POST, "POST", `/vendor/promotions/offers/${offerId}/end`, { vendor: shopB.session, params: { offerId }, status: 404, body: {} });
    expect((await call(vendorOfferEnd.POST, "POST", `/vendor/promotions/offers/${offerId}/end`, { vendor, params: { offerId }, body: {} })).body).toEqual({});
    await call(vendorOfferEnd.POST, "POST", `/vendor/promotions/offers/${offerId}/end`, { vendor, params: { offerId }, status: 409, body: {} });
    const steep = { productId, percentOff: 60, previewConfirmed: true, ...window };
    await call(vendorOffers.POST, "POST", "/vendor/promotions/offers", { vendor, status: 422, body: steep });
    const challenge = await call(vendorStepUp.POST, "POST", "/vendor/step-up", { vendor, body: { action: "VENDOR_STEEP_DISCOUNT", payload: steep } });
    expect(Object.keys(challenge.body).sort()).toEqual(["challengeId", "expiresAt"]);
    await call(vendorStepUp.POST, "POST", "/vendor/step-up", { vendor, status: 422, body: { action: "VENDOR_ONBOARDING_SUBMIT", payload: steep } });
    const { code } = await vendorCode(challenge.body.challengeId as string);
    const proven = await call(vendorOffers.POST, "POST", "/vendor/promotions/offers", {
      vendor, status: 201, body: { ...steep, stepUp: { challengeId: challenge.body.challengeId, code } },
    });
    expect(proven.body).toMatchObject({ percentOff: 60 });
    const pair = await vendorStockProduct(shopA, 2);
    const foreign = await vendorStockProduct(shopB, 2);
    const bundleBody = { name: "Contract pair", percentOff: 15, startsAt: window.startsAt };
    await call(vendorBundles.POST, "POST", "/vendor/promotions/bundles", { vendor, status: 404, body: { ...bundleBody, productIds: [productId, foreign.productId] } });
    const bundle = await call(vendorBundles.POST, "POST", "/vendor/promotions/bundles", { vendor, status: 201, body: { ...bundleBody, productIds: [productId, pair.productId] } });
    expect(bundle.body).toMatchObject({ name: "Contract pair", endsAt: null, productIds: [productId, pair.productId] });
    const bundleId = bundle.body.id as string;
    expect((await call(vendorBundleEnd.POST, "POST", `/vendor/promotions/bundles/${bundleId}/end`, { vendor, params: { bundleId }, body: {} })).body).toEqual({});

    // Staff promotions refuse a seller's product: the seller owns its prices.
    const refused = await call(staffOffers.POST, "POST", "/staff/offers", {
      staff: await staffHeader("ADMIN"), status: 422,
      body: { productIds: [productId], campaign: "Contract campaign", percentOff: 10, ...window },
    });
    expect(refused.body.message).toBe("Only the seller can set this offer.");

    // A paused product cannot be edited and its stock is locked.
    await decide("SUSPEND", { note: "Check the label photo.", fdaConcern: false });
    await edit({ title: "Paused cream" }, 409);
    const locked = await read();
    await call(vendorProductStock.POST, "POST", stockPath, {
      vendor, params: { productId }, status: 409, body: { variantId: variant.id, expectedVersion: (locked.body.variants as Json[])[0]!.lotVersion, delta: 1 },
    });
    expectConformance();
  });

  it("staff returns on a delivered order (CC-53)", async () => {
    const { orderId } = await purchase();
    const admin = await staffHeader("ADMIN");
    const support = await staffHeader("SUPPORT");
    let view = await call(staffOrder.GET, "GET", `/staff/orders/${orderId}`, { staff: admin, params: { orderId } });
    const advance = async (body: Record<string, unknown>) => {
      view = await call(commands.POST, "POST", `/staff/orders/${orderId}/commands`, {
        staff: admin,
        params: { orderId },
        body: { ...body, expectedVersion: view.body.version, reason: "Contract" },
      });
    };
    await advance({ action: "START_PREPARATION" });
    await advance({ action: "ASSIGN_RIDER", riderReference: "RIDER-C" });
    await advance({ action: "HAND_OVER", riderReference: "RIDER-C", occurredAt: new Date().toISOString() });
    await advance({ action: "CONFIRM_DELIVERY", occurredAt: new Date().toISOString(), confirmationReference: "Signed" });

    const path = `/staff/orders/${orderId}/returns`;
    const listed = await call(orderReturns.GET, "GET", path, { staff: admin, params: { orderId } });
    const line = (listed.body.lines as Json[])[0]!;
    // With a shopper's open return request as well.
    const { id } = await db().returnRequest.create({ data: { orderId, reason: "FAULTY", sealed: false, details: "", lines: { create: [{ orderLineId: line.orderLineId as string, quantity: 1 }] } } });
    const asked = await call(orderReturns.GET, "GET", path, { staff: admin, params: { orderId } });
    expect(asked.body.openRequests).toMatchObject([{ id, canRecord: true, lines: [{ quantity: 1 }] }]);
    await db().returnRequest.update({ where: { id }, data: { state: "CANCELLED" } });
    const body = {
      lines: [{ orderLineId: line.orderLineId, quantity: 1 }],
      reason: "FAULTY", sealed: false, disposition: "WRITE_OFF", collectionFeeRwf: 0, note: "Pump broken on arrival",
    };
    await call(orderReturns.POST, "POST", path, { staff: admin, params: { orderId }, status: 200, body: { ...body, dryRun: true } });
    await call(orderReturns.POST, "POST", path, { staff: admin, params: { orderId }, status: 201, body });
    await call(orderReturns.GET, "GET", path, { staff: admin, params: { orderId } });
    // Errors keep the contract Error shape: a role without the capability, an unknown field, an unknown order.
    await call(orderReturns.POST, "POST", path, { staff: support, params: { orderId }, status: 403, body });
    await call(orderReturns.POST, "POST", path, { staff: admin, params: { orderId }, status: 422, body: { ...body, refundRwf: 1 } });
    const unknown = randomUUID();
    await call(orderReturns.GET, "GET", `/staff/orders/${unknown}/returns`, { staff: admin, params: { orderId: unknown }, status: 404 });
    expectConformance();
  });

  it("marketplace engine: seller orders, the shopper's choice, payouts and dispatch conform (CC-54)", async () => {
    // Every CC-54 operation answers here at least once. The two-tenant, role, replay and
    // zero-leak cases are in phase2-m3b1-api-idor.test.ts, which checks each of its responses
    // against this contract as well.
    const ops = await staffHeader("OPERATIONS");
    const admin = await staffHeader("ADMIN");
    const finance = await staffHeader("FINANCE");
    const finance2 = await staffHeader("FINANCE");
    const twoShops = async () => {
      const seeded = await seedThirdPartyOrder({
        sellers: [
          { subtotalRwf: 4_200n, lines: [{ quantity: 2, unitPriceRwf: 2_100n }], legDeliveryRwf: 1_500n },
          { subtotalRwf: 6_300n, lines: [{ quantity: 1, unitPriceRwf: 6_300n }], legDeliveryRwf: 2_000n },
        ],
        state: "PAID",
        allocations: "COMMITTED",
      });
      // The first rider trip and one pickup per slice, as payment success plans them.
      const trip = await transaction(async (tx) => {
        await setCommandTimeouts(tx);
        await lockOrderAggregate(tx, seeded.orderId);
        const fulfillment = await ensurePrimaryFulfillment(tx, seeded.orderId);
        await ensureStopsForOrder(tx, seeded.orderId, fulfillment.id);
        return fulfillment;
      });
      const sessions: string[] = [];
      for (const sellerId of seeded.sellerIds) sessions.push(`${(await db().sellerMembership.findFirstOrThrow({ where: { sellerId } })).authUserId}:aal2`);
      return { orderId: seeded.orderId, tripId: trip.id, sellerIds: seeded.sellerIds, a: seeded.vendorOrderIds[0]!, b: seeded.vendorOrderIds[1]!, sessionA: sessions[0]!, sessionB: sessions[1]! };
    };
    const version = async (orderId: string) => (await db().order.findUniqueOrThrow({ where: { id: orderId } })).version;
    const reason = "Contract";

    // A seller's own orders: list, detail, accept, ready.
    const first = await twoShops();
    const { orderId, a, b, sessionA, sessionB } = first;
    const params = { orderId };
    await call(vendorOrders.GET, "GET", "/vendor/orders?limit=5&state=PAID_PENDING_ACCEPT", { vendor: sessionA });
    await call(vendorOrders.GET, "GET", "/vendor/orders?state=NOPE", { vendor: sessionA, status: 422 });
    await call(vendorOrders.GET, "GET", "/vendor/orders", { status: 401 });
    await call(vendorOrder.GET, "GET", `/vendor/orders/${a}`, { vendor: sessionA, params: { vendorOrderId: a } });
    await call(vendorOrder.GET, "GET", `/vendor/orders/${a}`, { vendor: sessionB, params: { vendorOrderId: a }, status: 404 });
    for (const [vendorOrderId, vendor] of [[a, sessionA], [b, sessionB]] as const) {
      await call(vendorOrderAccept.POST, "POST", `/vendor/orders/${vendorOrderId}/accept`, { vendor, params: { vendorOrderId }, body: { expectedOrderVersion: await version(orderId) } });
      await call(vendorOrderReady.POST, "POST", `/vendor/orders/${vendorOrderId}/ready`, { vendor, params: { vendorOrderId }, body: { expectedOrderVersion: await version(orderId) } });
    }
    await call(vendorOrderAccept.POST, "POST", `/vendor/orders/${a}/accept`, { vendor: sessionA, params: { vendorOrderId: a }, status: 409, body: { expectedOrderVersion: (await version(orderId)) + 1 } });
    await call(vendorOrderReady.POST, "POST", `/vendor/orders/${a}/ready`, { vendor: sessionA, params: { vendorOrderId: a }, status: 422, body: { expectedOrderVersion: 1, orderId } });

    // Operations: the dispatch brief, a second trip, a hub hold, a pickup override, a complaint hold.
    await call(dispatchBrief.GET, "GET", `/staff/orders/${orderId}/dispatch-brief`, { staff: ops, params });
    await call(dispatchBrief.GET, "GET", `/staff/orders/${orderId}/dispatch-brief`, { staff: finance, params, status: 403 });
    await call(commands.POST, "POST", `/staff/orders/${orderId}/commands`, { staff: ops, params, body: { action: "START_PREPARATION", expectedVersion: await version(orderId), reason } });
    const split = await call(splitTrip.POST, "POST", `/staff/orders/${orderId}/split`, {
      staff: ops, params, status: 201, body: { expectedOrderVersion: await version(orderId), vendorOrderIds: [b], reason },
    });
    const secondTrip = split.body.fulfillmentId as string;
    await call(splitTrip.POST, "POST", `/staff/orders/${orderId}/split`, { staff: ops, params, status: 422, body: { expectedOrderVersion: 1, vendorOrderIds: [], reason } });
    for (const held of [true, false]) {
      await call(heldAtHub.POST, "POST", `/staff/orders/${orderId}/held-at-hub`, { staff: ops, params, body: { fulfillmentId: secondTrip, held, reason } });
    }
    await call(heldAtHub.POST, "POST", `/staff/orders/${orderId}/held-at-hub`, { staff: ops, params, status: 404, body: { fulfillmentId: randomUUID(), held: true, reason } });
    // The seller confirms the rider's pickup with the code: a wrong one, then the right one.
    const stopA = await db().fulfillmentStop.findFirstOrThrow({ where: { vendorOrderId: a, state: { not: "CANCELLED" } } });
    const code = decryptPickupCode(stopA.pickupCodeEncrypted!);
    const pickupPath = `/vendor/orders/${a}/pickup-code`;
    await call(vendorOrderPickupCode.POST, "POST", pickupPath, { vendor: sessionA, params: { vendorOrderId: a }, status: 422, body: { code: code === "0000" ? "0001" : "0000" } });
    await call(vendorOrderPickupCode.POST, "POST", pickupPath, { vendor: sessionA, params: { vendorOrderId: a }, body: { code } });
    await call(stopOverride.POST, "POST", `/staff/orders/${orderId}/stops/override`, {
      staff: ops, params, body: { vendorOrderId: b, expectedOrderVersion: await version(orderId), reason },
    });
    await call(stopOverride.POST, "POST", `/staff/orders/${orderId}/stops/override`, {
      staff: ops, params, status: 404, body: { vendorOrderId: randomUUID(), expectedOrderVersion: await version(orderId), reason },
    });
    await call(complaintHold.POST, "POST", `/staff/orders/${orderId}/complaint-hold`, { staff: ops, params, body: { paused: true, reason } });
    await call(complaintHold.POST, "POST", `/staff/orders/${orderId}/complaint-hold`, { staff: finance, params, body: { paused: false, reason } });
    // A trip command names its trip (the optional fulfillmentId of CC-54).
    await call(commands.POST, "POST", `/staff/orders/${orderId}/commands`, {
      staff: ops, params, body: { action: "ASSIGN_RIDER", riderReference: "RIDER-2", fulfillmentId: secondTrip, expectedVersion: await version(orderId), reason },
    });

    // A seller cancels the larger part of an order: the shopper is asked, and staff answer for them.
    const second = await twoShops();
    await call(vendorOrderCancel.POST, "POST", `/vendor/orders/${second.b}/cancel`, {
      vendor: second.sessionB, params: { vendorOrderId: second.b }, body: { expectedOrderVersion: await version(second.orderId), reason: "Out of stock" },
    });
    const choiceBody = async () => ({ expectedVersion: await version(second.orderId), choice: "DELIVER_REMAINING" });
    const choicePath = `/orders/${second.orderId}/choice`;
    await call(shopperChoice.POST, "POST", choicePath, { params: { orderId: second.orderId }, status: 401, body: await choiceBody() });
    await call(shopperChoice.POST, "POST", choicePath, { staff: finance, params: { orderId: second.orderId }, status: 403, body: await choiceBody() });
    await call(shopperChoice.POST, "POST", choicePath, { staff: ops, params: { orderId: second.orderId }, body: await choiceBody() });
    await call(shopperChoice.POST, "POST", choicePath, { staff: ops, params: { orderId: second.orderId }, status: 409, body: await choiceBody() });

    // A suspended seller's slice is cancelled so the rest can go.
    const third = await twoShops();
    await db().seller.update({ where: { id: third.sellerIds[0]! }, data: { status: "SUSPENDED" } });
    await db().vendorOrder.update({ where: { id: third.a }, data: { state: "ON_HOLD" } });
    await call(cancelSuspendedSlice.POST, "POST", `/staff/orders/${third.orderId}/cancel-suspended-slice`, {
      staff: ops, params: { orderId: third.orderId }, body: { vendorOrderId: third.a, expectedVersion: await version(third.orderId), reason },
    });
    await call(cancelSuspendedSlice.POST, "POST", `/staff/orders/${third.orderId}/cancel-suspended-slice`, {
      staff: ops, params: { orderId: third.orderId }, status: 409, body: { vendorOrderId: third.b, expectedVersion: await version(third.orderId), reason },
    });

    // Shop visibility (administrators only).
    const shopC = await approvedVendor();
    const sellerC = await db().seller.findUniqueOrThrow({ where: { id: shopC.sellerId } });
    const visibilityBody = { expectedVersion: sellerC.version, visible: true, reason };
    await call(vendorVisibility.POST, "POST", `/staff/vendors/${shopC.sellerId}/visibility`, { staff: ops, params: { sellerId: shopC.sellerId }, status: 403, body: visibilityBody });
    await call(vendorVisibility.POST, "POST", `/staff/vendors/${shopC.sellerId}/visibility`, { staff: admin, params: { sellerId: shopC.sellerId }, body: visibilityBody });

    // Finance: a delivered order whose earnings matured, a destination check, then a payout from
    // reservation to paid. The clock moves here, so this part comes last.
    const delivered = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 20_000n, lines: [{ quantity: 1, unitPriceRwf: 20_000n }] }], state: "DISPATCHED", paid: true });
    await transaction(async (tx) => {
      await lockOrderAggregate(tx, delivered.orderId);
      await postDeliveryEarnings(tx, delivered.orderId, now());
    });
    advanceSeconds(169 * 3_600);
    const sellerId = delivered.sellerIds[0]!;
    await db().seller.update({
      where: { id: sellerId },
      data: {
        payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField("0788 123 457"), payoutDestinationMasked: "0788 ••• 457", payoutAccountHolderName: "Test Owner",
        payoutDestinationVersion: 1, payoutAccountUpdatedAt: new Date(now().getTime() - 72 * 3_600_000), payoutDestinationVerifiedAt: null,
      },
    });
    const payee = await db().seller.findUniqueOrThrow({ where: { id: sellerId } });
    const sellerParams = { sellerId };
    await call(staffPayouts.POST, "POST", "/staff/payouts", { staff: finance, status: 409, body: { sellerId } }); // destination not verified: payoutCode
    await call(payoutDestinationVerify.POST, "POST", `/staff/vendors/${sellerId}/payout-destination/verify`, {
      staff: finance, params: sellerParams, body: { expectedVersion: payee.version, expectedDestinationVersion: 1, reason },
    });
    await call(payoutDestinationVerify.POST, "POST", `/staff/vendors/${sellerId}/payout-destination/verify`, {
      staff: ops, params: sellerParams, status: 403, body: { expectedVersion: payee.version, expectedDestinationVersion: 1, reason },
    });
    const reserved = await call(staffPayouts.POST, "POST", "/staff/payouts", { staff: finance, status: 201, body: { sellerId } });
    const payoutId = reserved.body.id as string;
    const outstanding = await call(staffPayouts.POST, "POST", "/staff/payouts", { staff: finance, status: 409, body: { sellerId } });
    expect(outstanding.body.payoutCode).toBe("PAYOUT_OUTSTANDING");
    await call(staffPayouts.GET, "GET", `/staff/payouts?state=DRAFT&sellerId=${sellerId}`, { staff: finance });
    await call(staffPayouts.GET, "GET", "/staff/payouts", { staff: ops, status: 403 });
    const payoutParams = { payoutId };
    await call(staffPayoutApprove.POST, "POST", `/staff/payouts/${payoutId}/approve`, { staff: finance, params: payoutParams, status: 409, body: { expectedVersion: 1 } }); // same approver
    await call(staffPayoutApprove.POST, "POST", `/staff/payouts/${payoutId}/approve`, { staff: finance2, params: payoutParams, body: { expectedVersion: 1 } });
    await call(staffPayoutResolve.POST, "POST", `/staff/payouts/${payoutId}/resolve`, {
      staff: finance, params: payoutParams, status: 422, body: { expectedVersion: 2, outcome: "PAID", note: "Sent by MoMo" },
    }); // no transfer reference
    await call(staffPayoutResolve.POST, "POST", `/staff/payouts/${payoutId}/resolve`, {
      staff: finance, params: payoutParams, body: { expectedVersion: 2, outcome: "PAID", providerReference: "MOMO-778899", note: "Sent by MoMo" },
    });
    await call(staffPayouts.GET, "GET", "/staff/payouts?state=PAID", { staff: admin });

    // A refund amount mismatch needs a scripted provider (see the IDOR suite for the resolved
    // refund); here the errors keep the contract's Error shape.
    const refundId = randomUUID();
    const mismatchBody = { expectedVersion: 1, resolution: "ACCEPT_PROVIDER_AMOUNT", reference: "statement-A", reason };
    await call(refundMismatch.POST, "POST", `/staff/refunds/${refundId}/mismatch`, { staff: finance, params: { refundId }, status: 404, body: mismatchBody });
    await call(refundMismatch.POST, "POST", `/staff/refunds/${refundId}/mismatch`, { staff: ops, params: { refundId }, status: 403, body: mismatchBody });
    await call(refundMismatch.POST, "POST", `/staff/refunds/${refundId}/mismatch`, { staff: finance, params: { refundId }, status: 422, body: { ...mismatchBody, amountRwf: 1 } });

    // CC-59: what BeautyBOX paid a shopper itself. Who owes what is in phase2-m4b-direct-refunds.test.ts.
    const receipt = await db().paymentReceipt.findFirstOrThrow({ where: { orderId: delivered.orderId } });
    const refundCase = await db().refundCase.create({ data: { orderId: delivered.orderId, receiptId: receipt.id, source: "STAFF_REQUEST", reason: "Faulty" } });
    const { id: obligationId } = await db().refundObligation.create({
      data: { caseId: refundCase.id, orderId: delivered.orderId, receiptId: receipt.id, source: "SHORTFALL_PLATFORM", amountRwf: 1_000n, platformFundedRwf: 1_000n, dedupeKey: "contract:shortfall" },
    });
    const direct = `/staff/refund-obligations/${obligationId}/payment`;
    const payment = { reference: "MOMO-112233", note: "Sent by MoMo" };
    await call(directRefundPayment.POST, "POST", direct, { staff: ops, params: { obligationId }, status: 403, body: payment });
    await call(directRefundPayment.POST, "POST", direct, { staff: finance, params: { obligationId }, status: 422, body: { ...payment, amountRwf: 1 } });
    await call(directRefundPayment.POST, "POST", direct, { staff: finance, params: { obligationId }, body: payment });
    await call(directRefundPayment.POST, "POST", direct, { staff: finance, params: { obligationId }, status: 409, body: payment });
    expectConformance();
  });

  it("marketplace pages: public shops, the shop filter, save shop for later, a two-shop checkout and order, and seller money conform (CC-55)", async () => {
    // Every CC-55 operation and every new field answers here at least once. The visibility,
    // redaction and two-tenant cases are in phase2-m3b2-reads.test.ts.
    const admin = await staffHeader("ADMIN");
    const finance = await staffHeader("FINANCE");
    await setMarketplaceForTests(true);
    await setShopperAccountsForTests(false, (await currentSettings()).notificationsEnabled, { reviews_enabled: true }); // shows shop ratings
    await db().seller.update({ where: { id: shop.seller.id }, data: { slug: "beautybox-official" } });
    const pilot = await approvedVendor();
    const slug = (await db().seller.update({
      where: { id: pilot.sellerId },
      data: { name: "Contract Corner", visibleToShoppers: true, neighborhood: "Kimironko", bio: "Synthetic test shop.", shopRatingSum: 9, shopRatingCount: 2 },
    })).slug!;
    await db().dispatchLocation.update({ where: { id: pilot.locationId }, data: { hours: HOURS_PRESETS.EVERY_DAY.hours as object } });
    const pilotProduct = await vendorStockProduct(pilot, 5);
    // 10:00 in Kigali (UTC+2): the shop is open and the same-day cutoff has not passed.
    const morning = new Date(now());
    morning.setUTCHours(8, 0, 0, 0);
    if (morning <= now()) morning.setUTCDate(morning.getUTCDate() + 1);
    advanceSeconds(Math.ceil((morning.getTime() - now().getTime()) / 1000));

    // Public shop pages.
    const listed = await call(shops.GET, "GET", "/shops");
    expect((listed.body.items as Json[]).map((item) => item.slug)).toEqual(["beautybox-official", slug]);
    expect((listed.body.items as Json[])[1]).toMatchObject({ name: "Contract Corner", isFirstParty: false, ratingCount: 2, ratingAverage: 4.5, productCount: 1, openNow: true, nextOpenLabel: null });
    const opened = await call(shopBySlug.GET, "GET", `/shops/${slug}`, { params: { slug } });
    expect(opened.body.status).toBe("OPEN");
    await call(shopBySlug.GET, "GET", "/shops/no-such-shop", { params: { slug: "no-such-shop" }, status: 404 });
    await db().seller.update({ where: { id: pilot.sellerId }, data: { isPaused: true } });
    const paused = await call(shopBySlug.GET, "GET", `/shops/${slug}`, { params: { slug } });
    expect(paused.body).toEqual({ status: "PAUSED", shopName: "Contract Corner", slug });
    await db().seller.update({ where: { id: pilot.sellerId }, data: { isPaused: false } });

    // The shop filter, and who sells a product.
    const filtered = await call(products.GET, "GET", `/catalog/products?shop=${slug}`);
    const shopItems = filtered.body.items as Json[];
    expect(shopItems).toHaveLength(1);
    expect(shopItems[0]!.seller).toEqual({ name: "Contract Corner", slug, isFirstParty: false });
    await call(productBySlug.GET, "GET", `/catalog/products/${String(shopItems[0]!.slug)}`, { params: { slug: String(shopItems[0]!.slug) } });
    await call(products.GET, "GET", `/catalog/products?shop=${"x".repeat(121)}`, { status: 400 });

    // A bag from two shops: the marketplace summary, then one shop's lines set aside and brought back.
    const s = await call(sessionRoute.POST, "POST", "/session");
    const token = (s.res as unknown as { cookies: { get(n: string): { value: string } | undefined } }).cookies.get(GUEST_COOKIE)!.value;
    const cookies = { [GUEST_COOKIE]: token };
    let c = await call(cart.GET, "GET", "/cart", { cookies });
    c = await call(cartLines.POST, "POST", "/cart/lines", { cookies, body: { variantId: shop.cleanser.id, quantity: 1, expectedVersion: c.body.version } });
    c = await call(cartLines.POST, "POST", "/cart/lines", { cookies, body: { variantId: pilotProduct.variantId, quantity: 1, expectedVersion: c.body.version } });
    expect(c.body.marketplace).toMatchObject({ hasThirdPartyItems: true, thirdPartyShopCount: 1, totalUnits: 2 });
    expect((c.body.lines as Json[]).map((line) => (line.seller as Json).name).sort()).toEqual(["Contract Corner", shop.seller.name].sort());
    await call(cartSaveShop.POST, "POST", "/cart/save-shop", { status: 401, body: { expectedVersion: c.body.version, sellerSlug: slug } });
    await call(cartSaveShop.POST, "POST", "/cart/save-shop", { cookies, status: 422, body: { expectedVersion: c.body.version, sellerSlug: slug, unknown: true } });
    await call(cartSaveShop.POST, "POST", "/cart/save-shop", { cookies, status: 404, body: { expectedVersion: c.body.version, sellerSlug: "no-such-shop" } });
    await call(cartSaveShop.POST, "POST", "/cart/save-shop", { cookies, status: 409, body: { expectedVersion: Number(c.body.version) - 1, sellerSlug: slug } });
    const setAside = await call(cartSaveShop.POST, "POST", "/cart/save-shop", { cookies, body: { expectedVersion: c.body.version, sellerSlug: slug } });
    expect(setAside.body.lines).toHaveLength(1);
    expect(setAside.body.savedForLater).toEqual({ lineCount: 1, itemCount: 1 });
    expect(setAside.body.marketplace).toMatchObject({ hasThirdPartyItems: false, thirdPartyShopCount: 0 });
    c = await call(cartSavedRestore.POST, "POST", "/cart/saved/restore", { cookies, body: { expectedVersion: setAside.body.version } });
    expect(c.body.lines).toHaveLength(2);

    // The two-shop checkout: delivery legs by shop name, then payment.
    const created = await call(checkouts.POST, "POST", "/checkouts", { cookies, body: { cartId: c.body.id, expectedCartVersion: c.body.version } });
    const checkoutId = String(created.body.id);
    expect(created.body).toMatchObject({ hasThirdPartyItems: true, requiresRecipientEmail: true, deliveryLegs: null });
    const patched = await call(checkout.PATCH, "PATCH", `/checkouts/${checkoutId}`, {
      cookies,
      params: { checkoutId },
      body: {
        expectedRevision: created.body.revision,
        recipient: { name: "Contract Recipient", phone: "+250788555111", email: "buyer@example.com", landmark: "Blue gate" },
        destination: DEST_5KM,
        destinationConfirmed: "CUSTOMER_CONFIRMED",
      },
    });
    const quote = await call(quotes.POST, "POST", `/checkouts/${checkoutId}/quotes`, { cookies, params: { checkoutId }, body: { expectedRevision: patched.body.revision } });
    const quoted = await call(checkout.GET, "GET", `/checkouts/${checkoutId}`, { cookies, params: { checkoutId } });
    expect((quoted.body.deliveryLegs as Json[]).map((leg) => leg.sellerName).sort()).toEqual(["Contract Corner", shop.seller.name].sort());
    const started = await call(payments.POST, "POST", `/checkouts/${checkoutId}/payments`, {
      status: 202,
      cookies,
      params: { checkoutId },
      body: {
        expectedRevision: Number(patched.body.revision),
        quoteId: String(quote.body.id),
        acceptedTotalRwf: Number(c.body.subtotalRwf) + Number(quote.body.amountRwf),
        method: "MTN_MOMO_RWA",
        payerPhone: "+250788123000",
      },
    });
    await call(checkout.GET, "GET", `/checkouts/${checkoutId}`, { cookies, params: { checkoutId } });
    await drainJobs();
    await settleAndDrain(6);
    const orderId = (await db().paymentAttempt.findUniqueOrThrow({ where: { id: String(started.body.id) } })).orderId;

    // The paid order as the shopper and as Staff see it: one slice per shop, and the rider trip.
    const mine = await call(order.GET, "GET", `/orders/${orderId}`, { cookies, params: { orderId } });
    expect(mine.body.state).toBe("PAID");
    expect((mine.body.vendorSlices as Json[]).map((slice) => slice.shopName).sort()).toEqual(["Contract Corner", shop.seller.name].sort());
    expect(mine.body.shopperChoice).toMatchObject({ state: "NONE", cancelledShopNames: [] });
    expect((mine.body.fulfillments as Json[])[0]).toMatchObject({ sequence: 1, heldAtHub: false });
    const staffView = await call(staffOrder.GET, "GET", `/staff/orders/${orderId}`, { staff: admin, params: { orderId } });
    expect(staffView.body).toMatchObject({ hasThirdParty: true, complaintPayoutHoldActive: false, shopperChoiceState: null, isDeliveryOverridden: false });
    expect(staffView.body.vendorSlices).toHaveLength(2);
    for (const slice of staffView.body.vendorSlices as Json[]) expect(slice.stop).toMatchObject({ fulfillmentSequence: 1, pickupCodeAttempts: 0, pickupCodeLocked: false });
    expect(staffView.body.fulfillments).toHaveLength(1);
    const detail = await call(staffVendor.GET, "GET", `/staff/vendors/${pilot.sellerId}`, { staff: admin, params: { sellerId: pilot.sellerId } });
    expect(detail.body).toMatchObject({ visibleToShoppers: true, payoutDestinationVersion: 1, payoutDestinationVerifiedAt: null });

    // The shop's own money: nothing yet, then an earning, a reserved payout and a correction.
    await call(vendorMoney.GET, "GET", "/vendor/money", { status: 401 });
    await call(vendorMoney.GET, "GET", `/vendor/money?sellerId=${pilot.sellerId}`, { vendor: pilot.session, status: 422 });
    await call(vendorMoney.GET, "GET", `/vendor/money?expectedSellerId=${randomUUID()}`, { vendor: pilot.session, status: 409 });
    const nothing = await call(vendorMoney.GET, "GET", `/vendor/money?expectedSellerId=${pilot.sellerId}`, { vendor: pilot.session });
    expect(nothing.body).toMatchObject({ balances: { maturedRwf: 0, pendingRwf: 0, totalRwf: 0 }, payoutDestination: null, recentEntries: [], recentPayouts: [] });
    const delivered = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 20_000n, lines: [{ quantity: 1, unitPriceRwf: 20_000n }] }], state: "DISPATCHED", paid: true });
    await transaction(async (tx) => {
      await lockOrderAggregate(tx, delivered.orderId);
      await postDeliveryEarnings(tx, delivered.orderId, now());
    });
    advanceSeconds(169 * 3_600);
    const earnerId = delivered.sellerIds[0]!;
    await db().seller.update({
      where: { id: earnerId },
      data: {
        payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField("0788 123 457"), payoutDestinationMasked: "0788 ••• 457", payoutAccountHolderName: "Test Owner",
        payoutDestinationVersion: 1, payoutAccountUpdatedAt: new Date(now().getTime() - 72 * 3_600_000), payoutDestinationVerifiedAt: now(),
      },
    });
    const earner = `${(await db().sellerMembership.findFirstOrThrow({ where: { sellerId: earnerId } })).authUserId}:aal2`;
    await call(staffPayouts.POST, "POST", "/staff/payouts", { staff: finance, status: 201, body: { sellerId: earnerId } });
    await transaction((tx) => postLedgerEntry(tx, {
      sellerId: earnerId, type: "MANUAL_ADJUSTMENT", amountRwf: -30_000n, availableAt: now(), dedupeKey: `adjustment:contract-${randomUUID()}`, note: "Synthetic correction",
    }));
    const money = await call(vendorMoney.GET, "GET", "/vendor/money", { vendor: earner });
    expect(money.body.balances).toEqual({ maturedRwf: -30_000, pendingRwf: 0, totalRwf: -30_000 });
    expect((money.body.recentEntries as Json[]).map((entry) => entry.type).sort()).toEqual(["EARNING", "MANUAL_ADJUSTMENT", "PAYOUT_DEBIT"]);
    expect(money.body.recentPayouts).toHaveLength(1);
    expect(money.body.payoutDestination).toMatchObject({ method: "MTN_MOMO_RWA", destinationMasked: "0788 ••• 457" });
    expect(money.res.headers.get("cache-control")).toMatch(/^private, no-store/);
    expectConformance();
  });

  it("Neza knowledge entries, their counters and the marketplace setting conform (CC-56)", async () => {
    // Every CC-56 operation answers here at least once. The CHECK constraints, the audit rows,
    // replays and the read plan are proved in phase2-m3c-schema-knowledge.test.ts.
    const admin = await staffHeader("ADMIN");
    const ops = await staffHeader("OPERATIONS");
    const finance = await staffHeader("FINANCE");

    // The setting is off by default; a PUT that leaves it out keeps it, and ADMIN can switch it on.
    const current = await call(settingsRoute.GET, "GET", "/staff/settings", { staff: admin });
    expect(current.body.nezaMarketplaceEnabled).toBe(false);
    const { version: _v, publicationBlocks: _p, nezaMarketplaceEnabled: _n, ...editable } = current.body;
    const kept = await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      staff: admin,
      body: { expectedVersion: current.body.version, settings: { ...editable, dispatchHours: "Synthetic hours" }, reason: "Synthetic CC-56 contract check" },
    });
    expect(kept.body.nezaMarketplaceEnabled).toBe(false);
    const switched = await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      staff: admin,
      body: { expectedVersion: kept.body.version, settings: { ...editable, dispatchHours: "Synthetic hours", nezaMarketplaceEnabled: true }, reason: "Synthetic CC-56 contract check" },
    });
    expect(switched.body.nezaMarketplaceEnabled).toBe(true);

    const draft = {
      slug: "delivery-times", locale: "en", topic: "DELIVERY",
      title: "When orders arrive", body: "Orders placed before the cut-off time arrive the same day in Kigali.\nLater orders arrive the next morning.",
      ctaHref: "/delivery", ctaLabel: "Delivery details",
    };
    await call(nezaKnowledge.POST, "POST", "/staff/neza-knowledge", { status: 401, body: draft });
    await call(nezaKnowledge.POST, "POST", "/staff/neza-knowledge", { staff: finance, status: 403, body: draft });
    await call(nezaKnowledge.POST, "POST", "/staff/neza-knowledge", { staff: ops, status: 422, body: { ...draft, title: "See https://example.test" } });
    const created = await call(nezaKnowledge.POST, "POST", "/staff/neza-knowledge", { staff: ops, status: 201, body: draft });
    expect(created.body).toMatchObject({ ...draft, status: "DRAFT", version: 1, publishedAt: null, archivedAt: null, createdByName: "Contract OPERATIONS", publishedByName: null });
    expect(created.res.headers.get("cache-control")).toMatch(/^private, no-store/);
    await call(nezaKnowledge.POST, "POST", "/staff/neza-knowledge", { staff: admin, status: 409, body: draft });
    const french = await call(nezaKnowledge.POST, "POST", "/staff/neza-knowledge", {
      staff: admin, status: 201,
      body: { slug: "delivery-times", locale: "fr", topic: "DELIVERY", title: "Quand arrivent les commandes", body: "Les commandes passées avant l'heure limite arrivent le jour même à Kigali." },
    });
    expect(french.body).toMatchObject({ ctaHref: null, ctaLabel: null, createdByName: "Contract ADMIN" });

    const entryId = String(created.body.id);
    const params = { entryId };
    const reason = "Synthetic CC-56 contract check";
    const edited = await call(nezaKnowledgeEntry.PATCH, "PATCH", `/staff/neza-knowledge/${entryId}`, {
      staff: admin, params, body: { expectedVersion: 1, reason, title: "When your order arrives", ctaHref: null, ctaLabel: null },
    });
    expect(edited.body).toMatchObject({ title: "When your order arrives", ctaHref: null, ctaLabel: null, version: 2, status: "DRAFT", updatedByName: "Contract ADMIN" });
    await call(nezaKnowledgeEntry.PATCH, "PATCH", `/staff/neza-knowledge/${entryId}`, { staff: admin, status: 409, params, body: { expectedVersion: 1, reason, topic: "FAQ" } });
    await call(nezaKnowledgeEntry.PATCH, "PATCH", `/staff/neza-knowledge/${entryId}`, { staff: admin, status: 422, params, body: { expectedVersion: 2, reason } });
    const unknownId = randomUUID();
    await call(nezaKnowledgeEntry.PATCH, "PATCH", `/staff/neza-knowledge/${unknownId}`, { staff: admin, status: 404, params: { entryId: unknownId }, body: { expectedVersion: 1, reason, topic: "FAQ" } });

    const published = await call(nezaKnowledgePublish.POST, "POST", `/staff/neza-knowledge/${entryId}/publish`, { staff: ops, params, body: { expectedVersion: 2, reason } });
    expect(published.body).toMatchObject({ status: "PUBLISHED", version: 3, publishedByName: "Contract OPERATIONS", archivedAt: null });
    expect(published.body.publishedAt).toEqual(expect.any(String));
    await call(nezaKnowledgePublish.POST, "POST", `/staff/neza-knowledge/${entryId}/publish`, { staff: ops, status: 409, params, body: { expectedVersion: 3, reason } });
    await call(nezaKnowledgePublish.POST, "POST", `/staff/neza-knowledge/${entryId}/publish`, { staff: finance, status: 403, params, body: { expectedVersion: 3, reason } });

    const page = await call(nezaKnowledge.GET, "GET", "/staff/neza-knowledge?locale=en&status=PUBLISHED&topic=DELIVERY&limit=1", { staff: ops });
    expect((page.body.items as Json[]).map((item) => item.id)).toEqual([entryId]);
    expect(page.body.nextCursor).toBeNull();
    const firstPage = await call(nezaKnowledge.GET, "GET", "/staff/neza-knowledge?limit=1", { staff: admin });
    expect(firstPage.body.items).toHaveLength(1);
    expect(firstPage.body.nextCursor).toEqual(expect.any(String));
    const secondPage = await call(nezaKnowledge.GET, "GET", `/staff/neza-knowledge?limit=1&cursor=${String(firstPage.body.nextCursor)}`, { staff: admin });
    expect(secondPage.body.items).toHaveLength(1);
    expect(secondPage.body.nextCursor).toBeNull();
    expect(page.res.headers.get("cache-control")).toMatch(/^private, no-store/);
    await call(nezaKnowledge.GET, "GET", "/staff/neza-knowledge?unknown=1", { staff: admin, status: 422 });
    // A cursor that names no entry is 404, as the description says.
    await call(nezaKnowledge.GET, "GET", `/staff/neza-knowledge?cursor=${unknownId}`, { staff: admin, status: 404 });
    await call(nezaKnowledge.GET, "GET", "/staff/neza-knowledge", { staff: finance, status: 403 });
    await call(nezaKnowledge.GET, "GET", "/staff/neza-knowledge", { status: 401 });

    const archived = await call(nezaKnowledgeArchive.POST, "POST", `/staff/neza-knowledge/${entryId}/archive`, { staff: admin, params, body: { expectedVersion: 3, reason } });
    expect(archived.body).toMatchObject({ status: "ARCHIVED", version: 4 });
    expect(archived.body.archivedAt).toEqual(expect.any(String));
    expect(archived.body.publishedAt).toEqual(expect.any(String));
    await call(nezaKnowledgeArchive.POST, "POST", `/staff/neza-knowledge/${entryId}/archive`, { staff: admin, status: 409, params, body: { expectedVersion: 4, reason } });
    await call(nezaKnowledgeArchive.POST, "POST", `/staff/neza-knowledge/${entryId}/archive`, { staff: admin, status: 422, params, body: { expectedVersion: 4 } });
    await call(nezaKnowledgeArchive.POST, "POST", "/staff/neza-knowledge/not-an-id/archive", { staff: admin, status: 404, params: { entryId: "not-an-id" }, body: { expectedVersion: 4, reason } });

    // Counters: the four events CC-56 adds are counted and read back as codes and numbers only.
    await recordMetric({ event: "ZERO_MATCH_CATEGORY", locale: "en", topic: "skincare" });
    await recordMetric({ event: "NOT_SURE", locale: "en" });
    await recordMetric({ event: "HANDOVER", locale: "fr" });
    await recordMetric({ event: "VENDOR_ONBOARDING", locale: "en" });
    await recordMetric({ event: "VENDOR_ONBOARDING", locale: "en" });
    const counters = await call(nezaKnowledgeCounters.GET, "GET", "/staff/neza-knowledge/counters", { staff: ops });
    const totals = Object.fromEntries((counters.body.totals as Json[]).map((row) => [row.event, row.count]));
    expect(totals).toMatchObject({ ZERO_MATCH_CATEGORY: 1, NOT_SURE: 1, HANDOVER: 1, VENDOR_ONBOARDING: 2, MESSAGE_ANSWERED: 0 });
    expect(counters.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ event: "ZERO_MATCH_CATEGORY", locale: "en", topic: "skincare", count: 1 })]));
    expect(counters.body.truncated).toBe(false);
    expect(counters.res.headers.get("cache-control")).toMatch(/^private, no-store/);
    const day = String(counters.body.to);
    const filtered = await call(nezaKnowledgeCounters.GET, "GET", `/staff/neza-knowledge/counters?from=${day}&to=${day}&locale=en&event=VENDOR_ONBOARDING`, { staff: admin });
    expect(filtered.body).toMatchObject({ from: day, to: day, totals: [{ event: "VENDOR_ONBOARDING", count: 2 }] });
    await call(nezaKnowledgeCounters.GET, "GET", "/staff/neza-knowledge/counters?from=2026-01-01&to=2026-12-01", { staff: admin, status: 422 });
    await call(nezaKnowledgeCounters.GET, "GET", "/staff/neza-knowledge/counters", { staff: finance, status: 403 });
    await call(nezaKnowledgeCounters.GET, "GET", "/staff/neza-knowledge/counters", { status: 401 });
    expectConformance();
  });

  it("shopper accounts, order claims, reorder and shop statements conform (CC-57)", async () => {
    // Every CC-57 operation answers here at least once. What each one does and refuses is proved in the
    // phase2-m4a tests; this one holds their answers to the published contract.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter() });
    const shopper = new TestBrowser();
    /** One request from this browser, checked against the contract. A 204 and a file have no JSON to check. */
    const ask = async (
      route: unknown, method: string, pathWithQuery: string,
      opts: { status?: number; body?: unknown; params?: Record<string, string>; browser?: TestBrowser; headers?: Record<string, string> } = {},
    ) => {
      const { status = 200, browser = shopper, ...rest } = opts;
      const answer = await browser.call(route, method, pathWithQuery, rest);
      expect(answer.status, `${method} ${pathWithQuery} ${JSON.stringify(answer.body)}`).toBe(status);
      expect(answer.headers.get("cache-control"), pathWithQuery).toMatch(/^private, no-store/);
      const pathname = new URL(`${origin()}/api/v1${pathWithQuery}`).pathname;
      if (answer.body !== null) {
        validate(method, pathname, answer.status, answer.body);
        return answer;
      }
      const { template, op } = operationFor(method, pathname);
      const documented = op.responses[String(status)];
      const type = (answer.headers.get("content-type") ?? "").split(";")[0]!;
      checked.add(`${method} ${template}`);
      expect(documented, `${method} ${template} ${status}`).toBeDefined();
      expect(Object.keys(documented?.content ?? {}), `${method} ${template}`).toEqual(type ? [type] : []);
      return answer;
    };

    // Off: every account route is a plain 404, and Google stays 404 when only accounts are on.
    await ask(accountSession.GET, "GET", "/account/session", { status: 404 });
    await ask(accountCodes.POST, "POST", "/account/codes", { status: 404, body: {} });
    const admin = await staffHeader("ADMIN");
    const off = await call(settingsRoute.GET, "GET", "/staff/settings", { staff: admin });
    expect(off.body.shopperAccountsEnabled).toBe(false);
    await setShopperAccountsForTests(true);
    await ask(accountGoogle.POST, "POST", "/account/google/intent", { status: 404, body: { turnstileToken: "test-pass" } });
    process.env.SHOPPER_GOOGLE_SIGN_IN = "on";
    resetServerEnvForTests();
    try {
      const intent = await ask(accountGoogle.POST, "POST", "/account/google/intent", { body: { turnstileToken: "test-pass" } });
      expect(intent.body.status).toBe("READY");
    } finally {
      delete process.env.SHOPPER_GOOGLE_SIGN_IN;
      resetServerEnvForTests();
    }

    // Sign in with a code.
    const email = shopperAddress("contract");
    expect((await ask(accountSession.GET, "GET", "/account/session")).body).toEqual({ customer: null });
    await ask(accountCodes.POST, "POST", "/account/codes", { status: 422, body: { email: "not an address", turnstileToken: "test-pass" } });
    const issued = await ask(accountCodes.POST, "POST", "/account/codes", { status: 202, body: { email, turnstileToken: "test-pass" } });
    const code = await shopperCode(email);
    const refused = await ask(accountSession.POST, "POST", "/account/session", { status: 401, body: { codeId: issued.body.codeId, code: wrongCode(code) } });
    expect(refused.body.reason).toBe("PROOF_REJECTED");
    await ask(accountSession.POST, "POST", "/account/session", { body: { codeId: issued.body.codeId, code } });
    expect((await ask(accountSession.GET, "GET", "/account/session")).body.customer).toEqual({ email, displayName: null });

    // Profile, addresses and favourites.
    await ask(accountProfile.GET, "GET", "/account/profile");
    expect((await ask(accountProfile.PATCH, "PATCH", "/account/profile", { body: { displayName: "Demo Shopper" } })).body).toEqual({ email, displayName: "Demo Shopper", googleConnected: false });
    const address = { label: "Home", recipient: { name: "Demo Recipient", phone: "+250788555111", landmark: "Near the market" }, destination: DEST_5KM };
    const saved = await ask(accountAddresses.POST, "POST", "/account/addresses", { status: 201, body: address });
    const addressId = String(saved.body.id);
    expect((await ask(accountAddresses.GET, "GET", "/account/addresses")).body.items).toHaveLength(1);
    await ask(accountAddress.PUT, "PUT", `/account/addresses/${addressId}`, { params: { addressId }, body: { ...address, label: "Office" } });
    await ask(accountAddress.DELETE, "DELETE", `/account/addresses/${addressId}`, { status: 204, params: { addressId } });
    await ask(accountAddress.DELETE, "DELETE", `/account/addresses/${addressId}`, { status: 404, params: { addressId } });
    const productId = shop.cleanser.productId;
    await ask(accountFavorite.PUT, "PUT", `/account/favorites/${productId}`, { status: 204, params: { productId } });
    expect((await ask(accountFavorites.GET, "GET", "/account/favorites")).body.items).toHaveLength(1);
    expect((await ask(accountFavorites.GET, "GET", "/account/favorites?view=ids")).body).toEqual({ productIds: [productId] });
    await ask(accountFavorite.DELETE, "DELETE", `/account/favorites/${productId}`, { status: 204, params: { productId } });

    // Two paid orders of one guest: saved from this browser, and with the code sent to the order's address.
    const guest = await newCustomer();
    shopper.cookies.set(GUEST_COOKIE, guest.token);
    const buyOne = async () => {
      await addToCart(guest, shop.cleanser.id, 1);
      const { attemptId } = await pay(guest, await readyCheckout(guest));
      await drainJobs();
      await settleAndDrain();
      const { orderId } = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
      return db().order.update({ where: { id: orderId }, data: { recipientEmail: shopperAddress("order") } });
    };
    const [first, second] = [await buyOne(), await buyOne()];
    expect((await ask(accountOrders.GET, "GET", "/account/orders")).body.onThisBrowser).toHaveLength(2);
    await ask(orderClaim.POST, "POST", `/orders/${first.id}/claim`, { params: { orderId: first.id } });
    await ask(orderClaim.POST, "POST", `/orders/${randomUUID()}/claim`, { status: 404, params: { orderId: randomUUID() } });
    const claim = await ask(claimCodes.POST, "POST", "/account/claim-codes", { status: 202, body: { reference: second.reference, phone: "+250788555111" } });
    const codeId = String(claim.body.codeId);
    const claimCode = await shopperCode(second.recipientEmail!);
    await ask(claimCodeVerify.POST, "POST", `/account/claim-codes/${codeId}/verify`, { status: 401, params: { codeId }, body: { code: wrongCode(claimCode) } });
    await ask(claimCodeVerify.POST, "POST", `/account/claim-codes/${codeId}/verify`, { params: { codeId }, body: { code: claimCode } });
    const history = await ask(accountOrders.GET, "GET", "/account/orders");
    expect((history.body.items as Json[]).map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
    await ask(accountOrders.GET, "GET", `/account/orders?cursor=${randomUUID()}`, { status: 404 });

    // Reorder: added, added with a difference, and left out all have the documented shape.
    const version = async () => Number((await call(cart.GET, "GET", "/cart", { cookies: { [GUEST_COOKIE]: guest.token } })).body.version);
    const again = await ask(orderReorder.POST, "POST", `/orders/${first.id}/reorder`, { params: { orderId: first.id }, body: { expectedVersion: await version() } });
    expect(again.body.added).toHaveLength(1);
    await db().variant.update({ where: { id: shop.cleanser.id }, data: { priceRwf: { increment: 500 } } });
    const dearer = await ask(orderReorder.POST, "POST", `/orders/${first.id}/reorder`, { params: { orderId: first.id }, body: { expectedVersion: await version() } });
    expect((dearer.body.adjusted as Json[]).map((line) => line.reason)).toEqual(["PRICE_CHANGED"]);
    await db().product.update({ where: { id: productId }, data: { publishState: "ARCHIVED" } });
    const gone = await ask(orderReorder.POST, "POST", `/orders/${first.id}/reorder`, { params: { orderId: first.id }, body: { expectedVersion: await version() } });
    expect(gone.body.skipped).toHaveLength(1);
    await ask(orderReorder.POST, "POST", `/orders/${first.id}/reorder`, { status: 409, params: { orderId: first.id }, body: { expectedVersion: 9_999 } });

    // Deletion is refused while an order is on its way, and then ends the account and its session.
    await db().order.updateMany({ where: { id: { in: [first.id, second.id] } }, data: { state: "DISPATCHED" } });
    advanceSeconds(61);
    const proof = await ask(deletionCode.POST, "POST", "/account/deletion-code", { status: 202 });
    const deletion = { codeId: proof.body.codeId, code: await shopperCode(email), confirm: "DELETE" };
    await ask(accountDeletion.POST, "POST", "/account/deletion", { status: 409, body: deletion });
    await db().order.updateMany({ where: { id: { in: [first.id, second.id] } }, data: { state: "DELIVERED" } });
    advanceSeconds(61);
    const fresh = await ask(deletionCode.POST, "POST", "/account/deletion-code", { status: 202 });
    await ask(accountDeletion.POST, "POST", "/account/deletion", { status: 204, body: { codeId: fresh.body.codeId, code: await shopperCode(email), confirm: "DELETE" } });
    await ask(accountDeletion.POST, "POST", "/account/deletion", { status: 401, body: deletion });
    await ask(accountSession.DELETE, "DELETE", "/account/session", { status: 204 });
    await ask(accountSession.DELETE, "DELETE", "/account/session?everywhere=true", { status: 401 });
    await ask(accountSession.DELETE, "DELETE", "/account/session?everywhere=yes", { status: 422 });

    // The statements of a shop with one entry this month: for the shop itself and for Finance.
    const seller = await approvedVendor();
    await transaction((tx) => postLedgerEntry(tx, {
      sellerId: seller.sellerId, type: "MANUAL_ADJUSTMENT", amountRwf: 2_500n, availableAt: now(), dedupeKey: `adjustment:contract-${randomUUID()}`, note: "Synthetic correction",
    }));
    const asSeller = { headers: { "x-test-vendor": seller.session }, browser: new TestBrowser() };
    const months = await ask(vendorStatements.GET, "GET", "/vendor/statements", asSeller);
    const month = String((months.body.items as Json[])[0]!.month);
    const statement = await ask(vendorStatement.GET, "GET", `/vendor/statements/${month}`, { ...asSeller, params: { month } });
    expect(statement.body).toMatchObject({ month, isOpen: true, adjustmentsRwf: 2_500, closingRwf: 2_500 });
    await ask(vendorStatement.GET, "GET", "/vendor/statements/2020-01", { ...asSeller, status: 404, params: { month: "2020-01" } });
    await ask(vendorStatementCsv.GET, "GET", `/vendor/statements/${month}/csv`, { ...asSeller, params: { month } });
    const staffPath = `/staff/vendors/${seller.sellerId}/statements/${month}/csv`;
    const staffParams = { sellerId: seller.sellerId, month };
    const asStaff = async (role: "FINANCE" | "SUPPORT") => ({ headers: { "x-test-staff": await staffHeader(role) }, browser: new TestBrowser(), params: staffParams });
    await ask(staffStatementCsv.GET, "GET", staffPath, await asStaff("FINANCE"));
    await ask(staffStatementCsv.GET, "GET", staffPath, { ...(await asStaff("SUPPORT")), status: 403 });
    expectConformance();
  });

  /** One request, checked against the contract. `code` is the error's; a 204 has no body to check. */
  type Ask = { status?: number; code?: string; body?: unknown; params?: Record<string, string>; staff?: string; key?: string | null; origin?: string | null };
  const asker = (browser: TestBrowser) => async (route: unknown, method: string, pathWithQuery: string, opts: Ask = {}) => {
    const { status = 200, code, staff, ...rest } = opts;
    const answer = await browser.call(route, method, pathWithQuery, { ...rest, headers: staff ? { "x-test-staff": staff } : {} });
    const where = `${method} ${pathWithQuery} ${JSON.stringify(answer.body)}`;
    expect(answer.status, where).toBe(status);
    if (code) expect(answer.body.code, where).toBe(code);
    const pathname = new URL(`${origin()}/api/v1${pathWithQuery}`).pathname;
    if (answer.body !== null) {
      validate(method, pathname, answer.status, answer.body);
    } else {
      const { template, op } = operationFor(method, pathname);
      expect(op.responses[String(status)], `${method} ${template} ${status}`).toBeDefined();
      expect(op.responses[String(status)]!.content).toBeUndefined();
      checked.add(`${method} ${template}`);
    }
    return answer;
  };

  it("return requests conform for guests, private links, shoppers and staff (CC-58)", async () => {
    // What each operation does and refuses is proved in phase2-m4b-return-requests.test.ts; this holds the answers to
    // the published contract.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter() });
    const seller = { subtotalRwf: 3_000n, lines: [{ quantity: 3, unitPriceRwf: 1_000n }] };
    const { orderId, vendorOrderIds } = await seedThirdPartyOrder({ sellers: [seller], state: "DELIVERED", paid: true });
    const line = await db().orderLine.findFirstOrThrow({ where: { orderId } });
    const [ops, support, finance] = [await staffHeader("OPERATIONS"), await staffHeader("SUPPORT"), await staffHeader("FINANCE")];
    const linked = new TestBrowser();
    await openLink(linked, orderId);
    const ask = asker(linked);
    const visitor = asker(new TestBrowser());
    const path = `/orders/${orderId}/return-requests`;
    const params = { orderId };
    const body = { reason: "FAULTY", sealed: false, lines: [{ orderLineId: line.id, quantity: 1 }], details: "The pump is broken.\nSee the cap." };
    const switchTo = (on: boolean) => setShopperAccountsForTests(true, true, { return_requests_enabled: on, marketplace_enabled: true });

    // Off: 404 for everybody, before anything else is read.
    await switchTo(false);
    await ask(returnRequests.GET, "GET", path, { params, status: 404, code: "NOT_FOUND" });
    await ask(returnRequests.POST, "POST", path, { params, status: 404, body: {}, key: null });
    await visitor(staffReturnRequests.GET, "GET", "/staff/return-requests", { status: 404 });
    await switchTo(true);

    // Reading it: with the private link, with the account the order is saved to, and not at all.
    const options = await ask(returnRequests.GET, "GET", path, { params });
    expect(options.body).toMatchObject({ canAsk: true, lines: [{ requestableQuantity: 3, valueRwf: [1_000, 2_000, 3_000] }], requests: [] });
    expect(options.headers.get("cache-control")).toMatch(/^private, no-store/);
    const { browser, customer } = await account();
    await db().orderClaim.create({ data: { orderId, customerId: customer.customerId, proof: "ORDER_SESSION" } });
    await asker(browser)(returnRequests.GET, "GET", path, { params });
    // A guest: the browser the order was placed in, without a link or an account. It reads, asks and cancels.
    const { browser: placed, guest } = await guestBrowser();
    await db().order.update({ where: { id: orderId }, data: { guestSessionId: guest.id } });
    const askGuest = asker(placed);
    expect((await askGuest(returnRequests.GET, "GET", path, { params })).body).toMatchObject({ canAsk: true, requests: [] });
    const own = await askGuest(returnRequests.POST, "POST", path, { params, body: { reason: "FAULTY", sealed: false, lines: [{ orderLineId: line.id, quantity: 1 }], details: "" }, status: 201 });
    expect((await askGuest(returnRequestCancel.POST, "POST", `${path}/${String(own.body.id)}/cancel`, { params: { orderId, requestId: String(own.body.id) } })).body).toMatchObject({ state: "CANCELLED" });
    await visitor(returnRequests.GET, "GET", path, { params, status: 404 });

    // Asking.
    await ask(returnRequests.POST, "POST", path, { params, body, key: null, status: 400, code: "VALIDATION_ERROR" });
    await ask(returnRequests.POST, "POST", path, { params, body, origin: "https://elsewhere.example", status: 403, code: "FORBIDDEN" });
    await ask(returnRequests.POST, "POST", path, { params, body: { ...body, refundRwf: 1 }, status: 422, code: "VALIDATION_ERROR" });
    await ask(returnRequests.POST, "POST", path, { params, body: { ...body, lines: [{ orderLineId: line.id, quantity: 4 }] }, status: 422 });
    await ask(returnRequests.POST, "POST", path, { params, body: { ...body, reason: "CHANGE_OF_MIND" }, status: 409, code: "ACTION_NOT_ALLOWED" });
    await visitor(returnRequests.POST, "POST", path, { params, body, status: 404 });
    const sameKey = `contract-${randomUUID()}`;
    const first = await ask(returnRequests.POST, "POST", path, { params, body, key: sameKey, status: 201 });
    expect(first.body).toMatchObject({ state: "REQUESTED", staffMessage: null, estimate: { itemsRwf: 1_000 } });
    expect((await ask(returnRequests.POST, "POST", path, { params, body, key: sameKey, status: 201 })).body.id).toBe(first.body.id);
    await ask(returnRequests.POST, "POST", path, { params, body: { ...body, details: "" }, key: sameKey, status: 409, code: "IDEMPOTENCY_CONFLICT" });

    // Cancelling, also while the switch is off.
    const cancel = (id: unknown) => `${path}/${String(id)}/cancel`;
    const of = (id: unknown) => ({ orderId, requestId: String(id) });
    await switchTo(false);
    await ask(returnRequests.GET, "GET", path, { params });
    await ask(returnRequestCancel.POST, "POST", cancel(first.body.id), { params: of(first.body.id), key: null, status: 400 });
    await visitor(returnRequestCancel.POST, "POST", cancel(first.body.id), { params: of(first.body.id), status: 404 });
    expect((await ask(returnRequestCancel.POST, "POST", cancel(first.body.id), { params: of(first.body.id) })).body).toMatchObject({ state: "CANCELLED", estimate: null });
    await switchTo(true);

    // Staff: the list and each decision.
    const second = await ask(returnRequests.POST, "POST", path, { params, body: { ...body, lines: [{ orderLineId: line.id, quantity: 2 }] }, status: 201 });
    await visitor(staffReturnRequests.GET, "GET", "/staff/return-requests", { status: 401 });
    await visitor(staffReturnRequests.GET, "GET", "/staff/return-requests", { staff: finance, status: 403 });
    await visitor(staffReturnRequests.GET, "GET", "/staff/return-requests?state=OPEN", { staff: support, status: 422 });
    await visitor(staffReturnRequests.GET, "GET", `/staff/return-requests?cursor=${randomUUID()}`, { staff: support, status: 404 });
    const listed = await visitor(staffReturnRequests.GET, "GET", `/staff/return-requests?orderId=${orderId}&limit=1`, { staff: support });
    expect(listed.body).toMatchObject({ items: [{ id: own.body.id }], nextCursor: own.body.id });
    const closedOnes = await visitor(staffReturnRequests.GET, "GET", `/staff/return-requests?orderId=${orderId}&state=CANCELLED`, { staff: support });
    expect((closedOnes.body.items as { id: string }[]).map((item) => item.id)).toEqual([first.body.id, own.body.id]);
    const decision = `/staff/return-requests/${second.body.id}/decision`;
    const decide = (input: Record<string, unknown>, opts: Ask = {}) =>
      visitor(returnRequestDecision.POST, "POST", decision, { staff: ops, params: { requestId: second.body.id }, body: { message: "", expectedVersion: 1, ...input }, ...opts });
    await decide({ decision: "APPROVE" }, { staff: undefined, status: 401 });
    await decide({ decision: "APPROVE" }, { staff: support, status: 403 });
    await decide({ decision: "APPROVE" }, { key: null, status: 400 });
    await decide({ decision: "DECLINE" }, { status: 422 });
    await decide({ decision: "APPROVE", expectedVersion: 9 }, { status: 409, code: "VERSION_CONFLICT" });
    await decide({ decision: "CLOSE", message: "Not collected." }, { status: 409, code: "ACTION_NOT_ALLOWED" });
    const decisionKey = `contract-${randomUUID()}`;
    expect((await decide({ decision: "APPROVE", message: "We come tomorrow." }, { key: decisionKey })).body).toMatchObject({ state: "APPROVED", staffMessage: "We come tomorrow.", version: 2 });
    await decide({ decision: "APPROVE" }, { key: decisionKey, status: 409, code: "IDEMPOTENCY_CONFLICT" });

    // The return that answers it, one unit of two; then the rest is closed.
    const returnsPath = `/staff/orders/${orderId}/returns`;
    const recorded = { lines: [{ orderLineId: line.id, quantity: 1 }], reason: "FAULTY", sealed: false, disposition: "RETURN_TO_SELLER", collectionFeeRwf: 0, note: "Checked", returnRequestId: second.body.id };
    await visitor(orderReturns.POST, "POST", returnsPath, { staff: ops, params, body: { ...recorded, returnRequestId: randomUUID() }, status: 404 });
    await visitor(orderReturns.POST, "POST", returnsPath, { staff: ops, params, body: recorded, status: 201 });
    await ask(returnRequestCancel.POST, "POST", cancel(second.body.id), { params: of(second.body.id), status: 409, code: "ACTION_NOT_ALLOWED" });
    const closed = await decide({ decision: "CLOSE", message: "The second one was not there.", expectedVersion: (await db().returnRequest.findUniqueOrThrow({ where: { id: second.body.id } })).version });
    expect(closed.body).toMatchObject({ state: "DECLINED", estimate: null, lines: [{ quantity: 2, recordedQuantity: 1 }] });
    // What was recorded is for staff: the shopper hears of a refund once Finance has approved it (RF-17).
    const forStaff = await visitor(staffReturnRequests.GET, "GET", "/staff/return-requests?state=DECLINED", { staff: ops });
    expect(forStaff.body.items.find((r: { id: string }) => r.id === second.body.id).recordedRefundRwf).toBeGreaterThan(0);
    const forShopper = (await ask(returnRequests.GET, "GET", path, { params })).body.requests;
    expect(forShopper).toHaveLength(3);
    expect(JSON.stringify([forShopper, closed.body])).not.toContain("recordedRefundRwf");
    expect(vendorOrderIds).toHaveLength(1);
    expectConformance();
  });

  it("verified reviews conform for shoppers, visitors and staff (CC-58)", async () => {
    // What each operation does and refuses is proved in phase2-m4b-reviews.test.ts.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter() });
    const { orderId, vendorOrderIds, sellerIds } = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 3_000n, lines: [{ quantity: 1, unitPriceRwf: 3_000n }] }], state: "DELIVERED", paid: true });
    await db().seller.updateMany({ where: { id: { in: sellerIds } }, data: { visibleToShoppers: true } });
    const line = await db().orderLine.findFirstOrThrow({ where: { orderId }, include: { variant: { include: { product: { include: { seller: true } } } } } });
    const { slug, seller } = line.variant.product;
    const [ops, support, finance] = [await staffHeader("OPERATIONS"), await staffHeader("SUPPORT"), await staffHeader("FINANCE")];
    await setShopperAccountsForTests(true);
    const { browser, customer } = await account();
    await db().orderClaim.create({ data: { orderId, customerId: customer.customerId, proof: "ORDER_SESSION" } });
    const ask = asker(browser);
    const visitor = asker(new TestBrowser());
    const switchTo = (on: boolean) => setShopperAccountsForTests(true, true, { reviews_enabled: on, marketplace_enabled: true });
    const path = `/orders/${orderId}/reviews`;
    const target = { product: `${path}/products/${line.id}`, shop: `${path}/shops/${vendorOrderIds[0]!}` };
    const of = { product: { orderId, targetId: line.id }, shop: { orderId, targetId: vendorOrderIds[0]! } };
    const publicPaths = { product: `/catalog/products/${slug}/reviews`, shop: `/shops/${seller.slug!}/reviews` };
    const publicParams = { product: { slug }, shop: { slug: seller.slug! } };

    // Off: 404 for everybody, before anything else is read.
    await switchTo(false);
    await ask(orderReviews.GET, "GET", path, { params: { orderId }, status: 404, code: "NOT_FOUND" });
    await ask(productReview.PUT, "PUT", target.product, { params: of.product, body: {}, key: null, status: 404 });
    await visitor(productReviews.GET, "GET", publicPaths.product, { params: publicParams.product, status: 404 });
    await visitor(staffReviews.GET, "GET", "/staff/reviews", { status: 404 });
    await switchTo(true);

    // The shopper.
    const empty = await ask(orderReviews.GET, "GET", path, { params: { orderId } });
    expect(empty.body).toMatchObject({ products: [{ orderLineId: line.id, canReview: true, review: null, expectedVersion: null }], shops: [{ canReview: true }] });
    await visitor(orderReviews.GET, "GET", path, { params: { orderId }, status: 401, code: "UNAUTHORIZED" });
    await visitor(productReview.PUT, "PUT", target.product, { params: of.product, body: { stars: 5, expectedVersion: null }, status: 401 });
    const words = { stars: 4, body: "Soft and gentle.", displayName: "Aline", expectedVersion: null };
    const put = (body: unknown, opts: Ask = {}) => ask(productReview.PUT, "PUT", target.product, { params: of.product, body, ...opts });
    await put(words, { key: null, status: 400, code: "VALIDATION_ERROR" });
    await put({ ...words, stars: 6 }, { status: 422 });
    await put({ ...words, body: "Call me on 0788 555 111" }, { status: 422, code: "VALIDATION_ERROR" });
    const sameKey = `contract-${randomUUID()}`;
    const saved = await put(words, { key: sameKey });
    expect(saved.body).toMatchObject({ kind: "PRODUCT", ratingState: "COUNTED", textState: "PENDING", version: 1 });
    await put({ ...words, stars: 5 }, { key: sameKey, status: 409, code: "IDEMPOTENCY_CONFLICT" });
    await put(words, { status: 409, code: "VERSION_CONFLICT" });
    const shop = await ask(shopReview.PUT, "PUT", target.shop, { params: of.shop, body: { stars: 5, expectedVersion: null } });
    expect(shop.body).toMatchObject({ kind: "SHOP", body: null, displayName: null, textState: "NONE" });
    expect((await ask(orderReviews.GET, "GET", path, { params: { orderId } })).body.products[0].review.stars).toBe(4);
    const late = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 1_000n, lines: [{ quantity: 1, unitPriceRwf: 1_000n }] }], state: "PAID", paid: true });
    await db().orderClaim.create({ data: { orderId: late.orderId, customerId: customer.customerId, proof: "ORDER_SESSION" } });
    const undelivered = { orderId: late.orderId, targetId: late.vendorOrderIds[0]! };
    await ask(shopReview.PUT, "PUT", `/orders/${late.orderId}/reviews/shops/${undelivered.targetId}`, { params: undelivered, body: { stars: 5, expectedVersion: null }, status: 409, code: "ACTION_NOT_ALLOWED" });

    // Everybody: no words before staff have read them.
    const before = await visitor(productReviews.GET, "GET", publicPaths.product, { params: publicParams.product });
    expect(before.body).toMatchObject({ ratingCount: 1, ratingAverage: 4, items: [{ stars: 4, body: null, displayName: null, label: "Verified purchase" }], nextCursor: null });
    expect(before.headers.get("cache-control")).toBe("public, max-age=30, stale-while-revalidate=60");
    await visitor(shopReviews.GET, "GET", publicPaths.shop, { params: publicParams.shop });
    await visitor(shopReviews.GET, "GET", "/shops/no-such-shop/reviews", { params: { slug: "no-such-shop" }, status: 404 });
    await visitor(productReviews.GET, "GET", `${publicPaths.product}?cursor=${randomUUID()}`, { params: publicParams.product, status: 400, code: "VALIDATION_ERROR" });
    const reviewId = String(saved.body.reviewId);
    const reports = `/reviews/${reviewId}/reports`;
    const report = (opts: Ask = {}) => visitor(reviewReports.POST, "POST", reports, { params: { reviewId }, body: { reason: "LOOKS_FAKE" }, ...opts });
    await report({ key: null, status: 400 });
    await report({ body: { reason: "BECAUSE" }, status: 422 });
    const reportKey = `contract-${randomUUID()}`;
    expect((await report({ key: reportKey })).body).toEqual({ reviewId, kind: "PRODUCT", received: true });
    await report({ key: reportKey, body: { reason: "OTHER" }, status: 409, code: "IDEMPOTENCY_CONFLICT" });
    await visitor(reviewReports.POST, "POST", `/reviews/${randomUUID()}/reports`, { params: { reviewId: randomUUID() }, body: { reason: "OTHER" }, status: 404 });

    // Staff: the three lists and the decisions, KEEP for a reported review that nobody has decided on.
    await visitor(staffReviews.GET, "GET", "/staff/reviews", { status: 401 });
    await visitor(staffReviews.GET, "GET", "/staff/reviews", { staff: finance, status: 403 });
    await visitor(staffReviews.GET, "GET", "/staff/reviews?filter=NEW", { staff: ops, status: 422 });
    await visitor(staffReviews.GET, "GET", "/staff/reviews?cursor=nonsense", { staff: ops, status: 400, code: "VALIDATION_ERROR" });
    expect((await visitor(staffReviews.GET, "GET", "/staff/reviews", { staff: support })).body.items).toMatchObject([{ reviewId, openReports: 1, reportReasons: ["LOOKS_FAKE"] }]);
    expect((await visitor(staffReviews.GET, "GET", "/staff/reviews?filter=REPORTED", { staff: support })).body.items).toHaveLength(1);
    const firstPage = await visitor(staffReviews.GET, "GET", "/staff/reviews?filter=ALL&limit=1", { staff: support });
    expect(firstPage.body.nextCursor).toEqual(expect.any(String));
    await visitor(staffReviews.GET, "GET", `/staff/reviews?filter=ALL&limit=1&cursor=${firstPage.body.nextCursor}`, { staff: support });
    const decide = (decision: string, expectedVersion: number, opts: Ask = {}) =>
      visitor(staffReviewDecision.POST, "POST", `/staff/reviews/${reviewId}/decision`, { staff: ops, params: { reviewId }, body: { decision, reason: "Contract", expectedVersion }, ...opts });
    await decide("PUBLISH_TEXT", 1, { staff: undefined, status: 401 });
    await decide("PUBLISH_TEXT", 1, { staff: finance, status: 403 });
    await decide("PUBLISH_TEXT", 1, { key: null, status: 400 });
    await decide("PUBLISH_TEXT", 7, { status: 409, code: "VERSION_CONFLICT" });
    await decide("KEEP", 1, { status: 409, code: "ACTION_NOT_ALLOWED" });
    const decisionKey = `contract-${randomUUID()}`;
    expect((await decide("PUBLISH_TEXT", 1, { key: decisionKey })).body).toEqual({ reviewId, kind: "PRODUCT", ratingState: "COUNTED", textState: "PUBLISHED", version: 2 });
    await decide("HIDE_TEXT", 1, { key: decisionKey, status: 409, code: "IDEMPOTENCY_CONFLICT" });
    expect((await visitor(productReviews.GET, "GET", publicPaths.product, { params: publicParams.product })).body.items).toMatchObject([{ body: "Soft and gentle.", displayName: "Aline" }]);
    // Held, as for somebody with a shop here, and reported.
    await db().productReview.update({ where: { id: reviewId }, data: { ratingState: "HELD", textState: "PENDING", flag: "SELLER" } });
    await db().reviewReport.create({ data: { productReviewId: reviewId, reason: "OTHER", reporterHash: "contract-reporter" } });
    expect((await visitor(staffReviews.GET, "GET", "/staff/reviews?filter=REPORTED", { staff: ops })).body.items[0]).toMatchObject({ flag: "SELLER", decisions: expect.arrayContaining(["KEEP"]) });
    expect((await decide("KEEP", 2)).body).toMatchObject({ ratingState: "HELD", textState: "PENDING", version: 2 });

    // Removing.
    await ask(productReview.DELETE, "DELETE", target.product, { params: of.product, key: null, status: 400 });
    await visitor(shopReview.DELETE, "DELETE", target.shop, { params: of.shop, status: 401 });
    await ask(productReview.DELETE, "DELETE", target.product, { params: of.product, status: 204 });
    await ask(shopReview.DELETE, "DELETE", target.shop, { params: of.shop, status: 204 });
    await ask(shopReview.DELETE, "DELETE", `/orders/${late.orderId}/reviews/shops/${undelivered.targetId}`, { params: undelivered, status: 404 });
    expect((await ask(orderReviews.GET, "GET", path, { params: { orderId } })).body.products[0]).toMatchObject({ review: null, expectedVersion: 3 });
    expect((await visitor(staffReviews.GET, "GET", "/staff/reviews?filter=ALL", { staff: ops })).body.items).toHaveLength(2);
    expectConformance();
  });

  it("a shop moves its pickup address with a code and Operations confirms it (CC-60)", async () => {
    // The rules (one waiting request, the code bound to the address, the version bump) are in
    // phase2-pickup-address.test.ts; here every operation answers over HTTP in the contract's shape.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter({ persist: false }) });
    const shopA = await approvedVendor();
    const shopB = await approvedVendor();
    const ops = await staffHeader("OPERATIONS");
    const support = await staffHeader("SUPPORT");
    const address = { label: "Kimironko stall", addressText: "Kimironko market, row C, stall 12", lat: -1.9488, lng: 30.1256 };
    const staffPath = `/staff/vendors/${shopA.sellerId}/pickup-address`;
    const sellerParams = { sellerId: shopA.sellerId };

    await call(vendorPickupAddress.GET, "GET", "/vendor/pickup-address", { status: 401 });
    const before = await call(vendorPickupAddress.GET, "GET", "/vendor/pickup-address", { vendor: shopA.session });
    expect(before.body).toMatchObject({ current: { version: 1 }, pending: null, lastDecision: null });
    const version = (before.body.current as Json).version as number;
    await call(vendorPickupAddress.GET, "GET", `/vendor/pickup-address?expectedSellerId=${shopB.sellerId}`, { vendor: shopA.session, status: 409 });

    // The code: only for a complete, new address inside the delivery area.
    const stepUp = (body: Json, status?: number) => call(vendorStepUp.POST, "POST", "/vendor/step-up", { vendor: shopA.session, status, body });
    await stepUp({ action: "VENDOR_PICKUP_ADDRESS" }, 422);
    await stepUp({ action: "VENDOR_ONBOARDING_SUBMIT", address }, 422);
    await stepUp({ action: "VENDOR_PICKUP_ADDRESS", expectedVersion: version, address: { ...address, lat: -2.5967, lng: 29.7394 } }, 422);
    await stepUp({ action: "VENDOR_PICKUP_ADDRESS", expectedVersion: version + 1, address }, 409);
    const issued = await stepUp({ action: "VENDOR_PICKUP_ADDRESS", expectedVersion: version, address });
    expect(Object.keys(issued.body).sort()).toEqual(["challengeId", "expiresAt"]);
    const { code } = await vendorCode(issued.body.challengeId as string);
    const request = { expectedVersion: version, address, stepUp: { challengeId: issued.body.challengeId, code } };

    // The request: refused without the right code, then made once.
    await call(vendorPickupAddress.POST, "POST", "/vendor/pickup-address", { vendor: shopA.session, status: 401, body: { ...request, address: { ...address, lat: -1.95 } } });
    await call(vendorPickupAddress.POST, "POST", "/vendor/pickup-address", { vendor: shopA.session, status: 422, body: { ...request, extra: true } });
    await call(vendorPickupAddress.POST, "POST", "/vendor/pickup-address", { status: 401, body: request });
    const made = await call(vendorPickupAddress.POST, "POST", "/vendor/pickup-address", { vendor: shopA.session, status: 201, body: request, idempotencyKey: "contract-pickup-1" });
    expect(made.body).toMatchObject({ state: "PENDING", addressText: address.addressText, decisionNote: null, decidedAt: null });
    const again = await call(vendorPickupAddress.POST, "POST", "/vendor/pickup-address", { vendor: shopA.session, status: 201, body: request, idempotencyKey: "contract-pickup-1" });
    expect(again.body.id).toBe(made.body.id);
    const changeId = made.body.id as string;
    const waiting = await call(vendorPickupAddress.GET, "GET", "/vendor/pickup-address", { vendor: shopA.session });
    expect(waiting.body).toMatchObject({ current: { version }, pending: { id: changeId } });
    await call(vendorPickupAddress.GET, "GET", "/vendor/pickup-address", { vendor: shopB.session }).then((other) => expect(other.body).toMatchObject({ pending: null }));

    // Operations sees it, and a shop cannot see or decide another's.
    const seen = await call(staffPickupAddress.GET, "GET", staffPath, { staff: support, params: sellerParams });
    expect(seen.body).toMatchObject({ openOrders: 0, pending: { id: changeId, baseVersion: version, stale: false, version: 1 } });
    await call(staffPickupAddress.GET, "GET", staffPath, { params: sellerParams, status: 401 });
    await call(staffPickupAddress.GET, "GET", `/staff/vendors/${randomUUID()}/pickup-address`, { staff: ops, params: { sellerId: randomUUID() }, status: 404 });
    const decisionPath = `${staffPath}/${changeId}/decision`;
    const decisionParams = { sellerId: shopA.sellerId, changeId };
    const approve = { decision: "APPROVE", expectedVersion: 1, reason: "Checked the pin on the map and by phone" };
    await call(staffPickupAddressDecision.POST, "POST", decisionPath, { staff: support, params: decisionParams, status: 403, body: approve });
    await call(staffPickupAddressDecision.POST, "POST", decisionPath, { staff: ops, params: decisionParams, status: 422, body: { ...approve, reason: "" } });
    await call(staffPickupAddressDecision.POST, "POST", `/staff/vendors/${shopB.sellerId}/pickup-address/${changeId}/decision`, {
      staff: ops, params: { sellerId: shopB.sellerId, changeId }, status: 404, body: approve,
    });
    await call(staffPickupAddressDecision.POST, "POST", decisionPath, { staff: ops, params: decisionParams, status: 409, body: { ...approve, expectedVersion: 2 } });

    // Another shop cannot withdraw it; the owner can, and may ask again.
    const cancelBody = { changeId, expectedVersion: 1 };
    await call(vendorPickupAddressCancel.POST, "POST", "/vendor/pickup-address/cancel", { vendor: shopB.session, status: 404, body: cancelBody });
    await call(vendorPickupAddressCancel.POST, "POST", "/vendor/pickup-address/cancel", { vendor: shopA.session, status: 409, body: { ...cancelBody, expectedVersion: 5 } });
    expect((await call(vendorPickupAddressCancel.POST, "POST", "/vendor/pickup-address/cancel", { vendor: shopA.session, body: cancelBody })).body).toMatchObject({ id: changeId, state: "CANCELLED" });
    await call(vendorPickupAddressCancel.POST, "POST", "/vendor/pickup-address/cancel", { vendor: shopA.session, status: 409, body: { ...cancelBody, expectedVersion: 2 } });

    advanceSeconds(61);
    const second = await stepUp({ action: "VENDOR_PICKUP_ADDRESS", expectedVersion: version, address });
    const next = await call(vendorPickupAddress.POST, "POST", "/vendor/pickup-address", {
      vendor: shopA.session, status: 201,
      body: { expectedVersion: version, address, stepUp: { challengeId: second.body.challengeId, code: (await vendorCode(second.body.challengeId as string)).code } },
    });
    const nextId = next.body.id as string;
    const confirmed = await call(staffPickupAddressDecision.POST, "POST", `${staffPath}/${nextId}/decision`, {
      staff: ops, params: { sellerId: shopA.sellerId, changeId: nextId }, body: approve,
    });
    expect(confirmed.body).toMatchObject({
      current: { addressText: address.addressText, version: version + 1 }, pending: null, lastDecision: { id: nextId, state: "APPROVED", decisionNote: approve.reason },
    });
    expect((await call(vendorPickupAddress.GET, "GET", "/vendor/pickup-address", { vendor: shopA.session })).body).toMatchObject({
      current: { version: version + 1 }, pending: null, lastDecision: { state: "APPROVED" },
    });
    await call(staffPickupAddressDecision.POST, "POST", `${staffPath}/${nextId}/decision`, {
      staff: ops, params: { sellerId: shopA.sellerId, changeId: nextId }, status: 409, body: { ...approve, expectedVersion: 2 },
    });
    expectConformance();
  });

  it("the owner pauses the shop and opens it again (CC-61)", async () => {
    // The rules (the owner's mark, paid orders going on, the notices, the photo sync) are in
    // phase2-shop-pause.test.ts; here both operations answer over HTTP in the contract's shape.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter({ persist: false }) });
    await setMarketplaceForTests(true);
    const shopA = await approvedVendor();
    const shopB = await approvedVendor();
    const slug = (await db().seller.update({ where: { id: shopA.sellerId }, data: { name: "Pause Corner", visibleToShoppers: true } })).slug!;
    const path = "/vendor/shop-status";
    const post = (body: Json, opts: { vendor?: string | null; status?: number; idempotencyKey?: string } = {}) =>
      call(vendorShopStatus.POST, "POST", path, { vendor: opts.vendor === undefined ? shopA.session : opts.vendor ?? undefined, status: opts.status, idempotencyKey: opts.idempotencyKey, body });
    const publicStatus = async () => (await call(shopBySlug.GET, "GET", `/shops/${slug}`, { params: { slug } })).body.status;

    await call(vendorShopStatus.GET, "GET", path, { status: 401 });
    const open = await call(vendorShopStatus.GET, "GET", path, { vendor: shopA.session });
    expect(open.body).toMatchObject({ state: "OPEN" });
    const version = open.body.version as number;
    await call(vendorShopStatus.GET, "GET", `${path}?expectedSellerId=${shopB.sellerId}`, { vendor: shopA.session, status: 409 });
    expect(await publicStatus()).toBe("OPEN");

    // Refused: no session, an unknown state, an unknown field, another shop, a stale version, a shop that is already open.
    await post({ expectedVersion: version, state: "PAUSED" }, { vendor: null, status: 401 });
    await post({ expectedVersion: version, state: "CLOSED" }, { status: 422 });
    await post({ expectedVersion: version, state: "PAUSED", extra: true }, { status: 422 });
    await post({ expectedVersion: version, state: "PAUSED", expectedSellerId: shopB.sellerId }, { status: 409 });
    await post({ expectedVersion: version + 1, state: "PAUSED" }, { status: 409 });
    await post({ expectedVersion: version, state: "OPEN" }, { status: 409 });
    expect(await publicStatus()).toBe("OPEN");

    // Paused once, however often the request is repeated; shoppers see a paused shop.
    const paused = await call(vendorShopStatus.POST, "POST", path, { vendor: shopA.session, idempotencyKey: "contract-pause-1", body: { expectedVersion: version, state: "PAUSED" } });
    expect(paused.body).toEqual({ state: "PAUSED", version: version + 1 });
    const repeated = await call(vendorShopStatus.POST, "POST", path, { vendor: shopA.session, idempotencyKey: "contract-pause-1", body: { expectedVersion: version, state: "PAUSED" } });
    expect(repeated.body).toEqual(paused.body);
    expect((await call(vendorShopStatus.GET, "GET", path, { vendor: shopA.session })).body).toEqual(paused.body);
    await post({ expectedVersion: version + 1, state: "PAUSED" }, { status: 409 });
    expect(await publicStatus()).toBe("PAUSED");
    expect((await call(vendorShopStatus.GET, "GET", path, { vendor: shopB.session })).body).toMatchObject({ state: "OPEN" });

    // Opened again.
    const reopened = await post({ expectedVersion: version + 1, state: "OPEN" });
    expect(reopened.body).toEqual({ state: "OPEN", version: version + 2 });
    expect(await publicStatus()).toBe("OPEN");

    // A pause BeautyBOX set stays until BeautyBOX opens the shop; a suspended shop has no access at all.
    await db().seller.update({ where: { id: shopA.sellerId }, data: { isPaused: true, pauseReason: "Complaint", ownerPausedAt: null, version: { increment: 1 } } });
    await post({ expectedVersion: version + 3, state: "OPEN" }, { status: 409 });
    await db().seller.update({ where: { id: shopA.sellerId }, data: { status: "SUSPENDED" } });
    await call(vendorShopStatus.GET, "GET", path, { vendor: shopA.session, status: 403 });
    await post({ expectedVersion: version + 3, state: "OPEN" }, { status: 403 });
    expectConformance();
  });

  it("the owner closes the shop with the typed word and a code (CC-62)", async () => {
    // The rules (each blocker, the effects, the payout minimum, staff unable to reopen) are in
    // phase2-shop-close.test.ts; here every operation answers over HTTP in the contract's shape.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter({ persist: false }) });
    await setMarketplaceForTests(true);
    const shopA = await approvedVendor();
    const shopB = await approvedVendor();
    const slug = (await db().seller.update({ where: { id: shopA.sellerId }, data: { name: "Closing Corner", visibleToShoppers: true } })).slug!;
    const path = "/vendor/close-shop";
    const stepUp = (body: Json, opts: { vendor?: string; status?: number } = {}) =>
      call(vendorStepUp.POST, "POST", "/vendor/step-up", { vendor: opts.vendor ?? shopA.session, status: opts.status, body });
    const publicShop = (status: number) => call(shopBySlug.GET, "GET", `/shops/${slug}`, { params: { slug }, status });

    // What stands in the way: nothing for a quiet shop, an order still to finish for the other.
    await call(vendorCloseShop.GET, "GET", path, { status: 401 });
    const quiet = await call(vendorCloseShop.GET, "GET", path, { vendor: shopA.session });
    expect(quiet.body).toMatchObject({ balanceRwf: 0, blockers: [] });
    const version = quiet.body.version as number;
    await call(vendorCloseShop.GET, "GET", `${path}?expectedSellerId=${shopB.sellerId}`, { vendor: shopA.session, status: 409 });
    await seedThirdPartyOrder({ sellers: [{ sellerId: shopB.sellerId, subtotalRwf: 3_000n, lines: [{ quantity: 1, unitPriceRwf: 3_000n }] }], state: "PAID", paid: true });
    const busy = await call(vendorCloseShop.GET, "GET", path, { vendor: shopB.session });
    expect((busy.body.blockers as Json[]).map((b) => b.code)).toEqual(["ACTIVE_ORDERS"]);
    const busyVersion = busy.body.version as number;
    const refused = await stepUp({ action: "VENDOR_CLOSE_SHOP", expectedVersion: busyVersion }, { vendor: shopB.session, status: 409 });
    expect(JSON.stringify(refused.body)).toContain("You cannot close your shop yet.");
    expect(await db().stepUpChallenge.count({ where: { sellerId: shopB.sellerId, action: "VENDOR_CLOSE_SHOP" } })).toBe(0);

    // The code: only for this shop at its current version, with nothing else sent.
    await stepUp({ action: "VENDOR_CLOSE_SHOP" }, { status: 422 });
    await stepUp({ action: "VENDOR_CLOSE_SHOP", expectedVersion: version, extra: true }, { status: 422 });
    await stepUp({ action: "VENDOR_ONBOARDING_SUBMIT", expectedVersion: version }, { status: 422 });
    await stepUp({ action: "VENDOR_CLOSE_SHOP", expectedVersion: version + 1 }, { status: 409 });
    const issued = await stepUp({ action: "VENDOR_CLOSE_SHOP", expectedVersion: version });
    expect(Object.keys(issued.body).sort()).toEqual(["challengeId", "expiresAt"]);
    const { code } = await vendorCode(issued.body.challengeId as string);
    const request = { expectedVersion: version, confirm: "CLOSE", stepUp: { challengeId: issued.body.challengeId, code } };

    // The closing: refused without the word, the right code or the right version, then done once.
    const close = (body: Json, opts: { vendor?: string | null; status?: number; idempotencyKey?: string } = {}) =>
      call(vendorCloseShop.POST, "POST", path, { vendor: opts.vendor === undefined ? shopA.session : opts.vendor ?? undefined, status: opts.status, idempotencyKey: opts.idempotencyKey, body });
    await close(request, { vendor: null, status: 401 });
    await close({ ...request, confirm: "close" }, { status: 422 });
    await close({ ...request, extra: true }, { status: 422 });
    await close({ ...request, expectedSellerId: shopB.sellerId }, { status: 409 });
    await close({ ...request, stepUp: { ...request.stepUp, code: code === "000000" ? "111111" : "000000" } }, { status: 401 });
    await close({ ...request, expectedVersion: version + 1 }, { status: 401 });
    await publicShop(200);

    // Closed once, however often the request is repeated, also from the session the closing has just ended.
    const closed = await close(request, { idempotencyKey: "contract-close-1" });
    expect(closed.body).toEqual({ state: "CLOSED", version: version + 1 });
    const repeated = await close(request, { idempotencyKey: "contract-close-1" });
    expect(repeated.body).toEqual(closed.body);
    await close(request, { idempotencyKey: "contract-close-2", status: 403 });

    // Shoppers no longer find the shop. The owner reads the money and statements and nothing else.
    await publicShop(404);
    await call(vendorMoney.GET, "GET", "/vendor/money", { vendor: shopA.session });
    await call(vendorStatements.GET, "GET", "/vendor/statements", { vendor: shopA.session });
    // Two-step verification still works for the closed shop's owner, so they can sign in to read it.
    await call(vendorMfa.GET, "GET", "/vendor/mfa", { vendor: shopA.session });
    await call(vendorShopStatus.GET, "GET", "/vendor/shop-status", { vendor: shopA.session, status: 403 });
    await call(vendorCloseShop.GET, "GET", path, { vendor: shopA.session, status: 403 });
    await stepUp({ action: "VENDOR_CLOSE_SHOP", expectedVersion: version + 1 }, { status: 403 });
    expect((await call(vendorCloseShop.GET, "GET", path, { vendor: shopB.session })).body).toMatchObject({ version: busyVersion });
    expectConformance();
  });

  it("the owner of an approved or closed shop changes the payout account with a code (CC-66)", async () => {
    // The rules (who may, what a change does to payouts, the notices, the audit, a closed shop being paid) are in
    // phase2-payout-account.test.ts; here every operation answers over HTTP in the contract's shape.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter({ persist: false }) });
    const shopA = await approvedVendor();
    const shopB = await approvedVendor();
    const path = "/vendor/payout-account";
    const ACTION = "VENDOR_PAYOUT_DESTINATION";
    const payout = { method: "BANK_TRANSFER", destination: "RW00 1234 5678 9012", accountHolderName: "Closing Corner Ltd" };
    const momo = { method: "MTN_MOMO_RWA", destination: "0788 123 457", accountHolderName: "Closing Corner Ltd" };
    const stepUp = (body: Json, opts: { vendor?: string; status?: number } = {}) =>
      call(vendorStepUp.POST, "POST", "/vendor/step-up", { vendor: opts.vendor ?? shopA.session, status: opts.status, body });
    const change = (body: Json, opts: { vendor?: string | null; status?: number; idempotencyKey?: string } = {}) =>
      call(vendorPayoutAccount.POST, "POST", path, { vendor: opts.vendor === undefined ? shopA.session : opts.vendor ?? undefined, status: opts.status, idempotencyKey: opts.idempotencyKey, body });

    // Reading: nothing saved yet, and only for the shop the session belongs to.
    await call(vendorPayoutAccount.GET, "GET", path, { status: 401 });
    const empty = await call(vendorPayoutAccount.GET, "GET", path, { vendor: shopA.session });
    expect(empty.body).toMatchObject({ shopStatus: "APPROVED", account: null, payoutsWaitUntil: null });
    const version = empty.body.version as number;
    await call(vendorPayoutAccount.GET, "GET", `${path}?expectedSellerId=${shopB.sellerId}`, { vendor: shopA.session, status: 409 });

    // The code: only for one exact account at the shop's current version.
    await stepUp({ action: ACTION, expectedVersion: version }, { status: 422 });
    await stepUp({ action: ACTION, payout }, { status: 422 });
    await stepUp({ action: ACTION, expectedVersion: version, payout: { ...payout, destination: "12" } }, { status: 422 });
    await stepUp({ action: ACTION, expectedVersion: version, payout, address: {} }, { status: 422 });
    await stepUp({ action: "VENDOR_CLOSE_SHOP", expectedVersion: version, payout }, { status: 422 });
    await stepUp({ action: ACTION, expectedVersion: version + 1, payout }, { status: 409 });
    expect(await db().stepUpChallenge.count({ where: { sellerId: shopA.sellerId } })).toBe(0);
    const issued = await stepUp({ action: ACTION, expectedVersion: version, payout });
    expect(Object.keys(issued.body).sort()).toEqual(["challengeId", "expiresAt"]);
    const { code } = await vendorCode(issued.body.challengeId as string);
    const request = { expectedVersion: version, payout, stepUp: { challengeId: issued.body.challengeId, code } };

    // The change: refused without the right code, account or shop, then done once.
    await change(request, { vendor: null, status: 401 });
    await change({ ...request, extra: true }, { status: 422 });
    await change({ ...request, expectedSellerId: shopB.sellerId }, { status: 409 });
    await change({ ...request, stepUp: { ...request.stepUp, code: code === "000000" ? "111111" : "000000" } }, { status: 401 });
    await change({ ...request, payout: { ...payout, accountHolderName: "Somebody Else" } }, { status: 401 });
    const changed = await change(request, { idempotencyKey: "contract-payout-1" });
    expect(changed.body).toMatchObject({
      version: version + 1, shopStatus: "APPROVED",
      account: { method: "BANK_TRANSFER", destinationMasked: "••••9012", accountHolderName: "Closing Corner Ltd", verifiedAt: null },
    });
    expect(changed.body.payoutsWaitUntil).toEqual(expect.any(String));
    expect(JSON.stringify(changed.body)).not.toContain("RW00123456789012");
    const repeated = await change(request, { idempotencyKey: "contract-payout-1" });
    expect(repeated.body).toEqual(changed.body);
    await change(request, { idempotencyKey: "contract-payout-2", status: 401 });

    // A closed shop: its owner still reads and changes the account, and may ask for no other code.
    await db().seller.update({ where: { id: shopA.sellerId }, data: { status: "CLOSED", visibleToShoppers: false } });
    const closed = await call(vendorPayoutAccount.GET, "GET", path, { vendor: shopA.session });
    expect(closed.body).toMatchObject({ version: version + 1, shopStatus: "CLOSED", account: { destinationMasked: "••••9012" } });
    advanceSeconds(61);
    await stepUp({ action: "VENDOR_CLOSE_SHOP", expectedVersion: version + 1 }, { status: 403 });
    await stepUp({ action: "VENDOR_ONBOARDING_SUBMIT" }, { status: 403 });
    const again = await stepUp({ action: ACTION, expectedVersion: version + 1, payout: momo });
    const next = { expectedVersion: version + 1, payout: momo, stepUp: { challengeId: again.body.challengeId, code: (await vendorCode(again.body.challengeId as string)).code } };
    const corrected = await change(next);
    expect(corrected.body).toMatchObject({ version: version + 2, shopStatus: "CLOSED", account: { method: "MTN_MOMO_RWA", destinationMasked: "+250 7•• ••• 457", verifiedAt: null } });

    // A shop that is still applying gives its account in the application, not here.
    await db().seller.update({ where: { id: shopB.sellerId }, data: { status: "DRAFT" } });
    await call(vendorPayoutAccount.GET, "GET", path, { vendor: shopB.session, status: 403 });
    await stepUp({ action: ACTION, expectedVersion: 1, payout }, { vendor: shopB.session, status: 403 });
    await change({ ...request, expectedVersion: 1 }, { vendor: shopB.session, status: 403 });
    expectConformance();
  });

  it("the owner of a closed shop applies for a new shop and still reads the closed one (CC-67)", async () => {
    // The rules (what stands in the way, what is and is not carried over, two-step verification, who may read an
    // earlier shop) are in phase2-returning-seller.test.ts; here every operation answers over HTTP in the contract's shape.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter({ persist: false }) });
    const admin = await staffHeader("ADMIN");
    const current = await call(settingsRoute.GET, "GET", "/staff/settings", { staff: admin });
    const { version: settingsVersion, publicationBlocks: _blocks, ...editable } = current.body;
    await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      staff: admin, body: { expectedVersion: settingsVersion, settings: { ...editable, vendorSignupEnabled: true }, reason: "Synthetic returning seller contract check" },
    });
    const owner = await approvedVendor();
    const other = await approvedVendor();
    const path = "/vendor/new-shop";
    const start = (body: Json, opts: { vendor?: string; status?: number; idempotencyKey?: string } = {}) =>
      call(vendorNewShop.POST, "POST", path, { vendor: opts.vendor ?? owner.session, status: opts.status ?? 201, idempotencyKey: opts.idempotencyKey, body });

    // Only the owner of a closed shop.
    await call(vendorNewShop.GET, "GET", path, { status: 401 });
    await call(vendorNewShop.GET, "GET", path, { vendor: owner.session, status: 403 });
    await start({ closedSellerId: owner.sellerId }, { status: 403 });
    await db().seller.update({ where: { id: owner.sellerId }, data: { status: "CLOSED", visibleToShoppers: false, pauseReason: "Closed by the shop" } });
    await call(vendorNewShop.GET, "GET", `${path}?expectedSellerId=${other.sellerId}`, { vendor: owner.session, status: 409 });

    // Money owed stands in the way, and is named.
    await transaction((tx) => postLedgerEntry(tx, {
      sellerId: owner.sellerId, type: "MANUAL_ADJUSTMENT", amountRwf: 2_500n, availableAt: now(), dedupeKey: `adjustment:contract-${randomUUID()}`, note: "Synthetic correction",
    }));
    const blocked = await call(vendorNewShop.GET, "GET", path, { vendor: owner.session });
    expect(blocked.body).toMatchObject({ closedSellerId: owner.sellerId, blockers: [{ code: "BALANCE_OWED_TO_SHOP" }] });
    await start({ closedSellerId: owner.sellerId }, { status: 409 });
    await transaction((tx) => postLedgerEntry(tx, {
      sellerId: owner.sellerId, type: "MANUAL_ADJUSTMENT", amountRwf: -2_500n, availableAt: now(), dedupeKey: `adjustment:contract-${randomUUID()}`, note: "Synthetic correction",
    }));
    const ready = await call(vendorNewShop.GET, "GET", path, { vendor: owner.session });
    expect(ready.body).toEqual({ closedSellerId: owner.sellerId, blockers: [] });

    // Starting: strict input, one application however often the request is repeated.
    await start({ closedSellerId: owner.sellerId, name: "New" }, { status: 422 });
    await start({ closedSellerId: other.sellerId }, { status: 409 });
    const started = await start({ closedSellerId: owner.sellerId }, { idempotencyKey: "contract-new-shop-1" });
    const newSellerId = String(started.body.sellerId);
    expect(newSellerId).not.toBe(owner.sellerId);
    const repeated = await start({ closedSellerId: owner.sellerId }, { idempotencyKey: "contract-new-shop-1" });
    expect(repeated.body).toEqual(started.body);
    await start({ closedSellerId: owner.sellerId }, { status: 409 });

    // The earlier shop's money and statements, for the same sign-in only.
    const former = `formerSellerId=${owner.sellerId}`;
    const money = await call(vendorMoney.GET, "GET", `/vendor/money?${former}&expectedSellerId=${newSellerId}`, { vendor: owner.session });
    expect(money.body).toMatchObject({ balances: { totalRwf: 0 } });
    const months = await call(vendorStatements.GET, "GET", `/vendor/statements?${former}`, { vendor: owner.session });
    const month = String((months.body.items as Json[])[0]!.month);
    const statement = await call(vendorStatement.GET, "GET", `/vendor/statements/${month}?${former}`, { vendor: owner.session, params: { month } });
    expect(statement.body).toMatchObject({ month, closingRwf: 0 });
    await call(vendorMoney.GET, "GET", `/vendor/money?${former}`, { vendor: other.session, status: 404 });
    await call(vendorStatements.GET, "GET", `/vendor/statements?formerSellerId=${other.sellerId}`, { vendor: owner.session, status: 404 });
    await call(vendorStatement.GET, "GET", `/vendor/statements/${month}?formerSellerId=${randomUUID()}`, { vendor: owner.session, status: 404, params: { month } });
    await call(vendorMoney.GET, "GET", "/vendor/money?formerSellerId=nope", { vendor: owner.session, status: 422 });
    await call(vendorMoney.GET, "GET", "/vendor/money", { vendor: owner.session, status: 403 });

    // What staff read on both shops, and where two-step verification is reset.
    const ops = await staffHeader("OPERATIONS");
    const application = await call(staffVendor.GET, "GET", `/staff/vendors/${newSellerId}`, { staff: ops, params: { sellerId: newSellerId } });
    expect(application.body).toMatchObject({ status: "DRAFT", laterShop: null, earlierShops: [{ sellerId: owner.sellerId, closedByShop: true, closeReason: null }] });
    const closedDetail = await call(staffVendor.GET, "GET", `/staff/vendors/${owner.sellerId}`, { staff: ops, params: { sellerId: owner.sellerId } });
    expect(closedDetail.body).toMatchObject({ status: "CLOSED", earlierShops: [], laterShop: { sellerId: newSellerId, status: "DRAFT" } });
    await call(staffVendorMfa.POST, "POST", `/staff/vendors/${owner.sellerId}/mfa-reset`, { staff: admin, status: 409, params: { sellerId: owner.sellerId }, body: { reason: "Lost authenticator." } });
    expectConformance();
  });

  it("BeautyBOX agrees that the owner of a shop it closed applies for a new shop (CC-68)", async () => {
    // The rules (who needs the agreement, who gives it, until when it can be taken back, the e-mails and the audit)
    // are in phase2-returning-seller.test.ts; here the operation answers over HTTP in the contract's shape.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter({ persist: false }) });
    await setMarketplaceForTests(true);
    const admin = await staffHeader("ADMIN");
    const ops = await staffHeader("OPERATIONS");
    const current = await call(settingsRoute.GET, "GET", "/staff/settings", { staff: admin });
    const { version: settingsVersion, publicationBlocks: _blocks, ...editable } = current.body;
    await call(settingsRoute.PUT, "PUT", "/staff/settings", {
      staff: admin, body: { expectedVersion: settingsVersion, settings: { ...editable, vendorSignupEnabled: true }, reason: "Synthetic new shop agreement contract check" },
    });
    const owner = await approvedVendor();
    const ownClosed = await approvedVendor();
    const trading = await approvedVendor();
    type As = { staff?: string | null; status?: number; idempotencyKey?: string };
    const consent = (id: string, body: Json, as: As = {}) =>
      call(staffVendorNewShopConsent.POST, "POST", `/staff/vendors/${id}/new-shop-consent`, {
        staff: as.staff === undefined ? admin : as.staff ?? undefined, params: { sellerId: id }, status: as.status, idempotencyKey: as.idempotencyKey, body,
      });
    const detail = (id: string, staff: string) => call(staffVendor.GET, "GET", `/staff/vendors/${id}`, { staff, params: { sellerId: id } });
    const allow = (expectedVersion: number): Json => ({ expectedVersion, action: "ALLOW", reason: "The owner settled the complaint." });
    const withdraw = (expectedVersion: number): Json => ({ expectedVersion, action: "WITHDRAW", reason: "Agreed by mistake." });
    const apply = (status: number) => call(vendorNewShop.POST, "POST", "/vendor/new-shop", { vendor: owner.session, status, body: { closedSellerId: owner.sellerId } });

    // An administrator closes the first shop at once; the owner of the second closes it themselves.
    const before = (await detail(owner.sellerId, admin)).body.version as number;
    const closed = await call(staffVendorClose.POST, "POST", `/staff/vendors/${owner.sellerId}/close`, {
      staff: admin, params: { sellerId: owner.sellerId }, body: { expectedVersion: before, basis: "FRAUD", reason: "The shop sold a product the agreement does not allow.", confirm: "CLOSE" },
    });
    const version = closed.body.version as number;
    expect(closed.body).toMatchObject({ status: "CLOSED", newShopConsent: { allowedAt: null } });
    await db().seller.update({ where: { id: ownClosed.sellerId }, data: { status: "CLOSED", visibleToShoppers: false, pauseReason: "Closed by the shop" } });
    expect((await detail(ownClosed.sellerId, ops)).body.newShopConsent).toBeNull();
    expect((await detail(trading.sellerId, ops)).body.newShopConsent).toBeNull();

    // The owner is told what stands in the way, and is refused.
    const blocked = await call(vendorNewShop.GET, "GET", "/vendor/new-shop", { vendor: owner.session });
    expect(blocked.body).toMatchObject({ closedSellerId: owner.sellerId, blockers: [{ code: "NEEDS_BEAUTYBOX_AGREEMENT" }] });
    await apply(403);

    // Refused: no session, the wrong role, an unknown shop, BeautyBOX's own shop, a malformed body, a stale version,
    // nothing to take back, a shop its owner closed, and a shop that is trading.
    await consent(owner.sellerId, allow(version), { staff: null, status: 401 });
    await consent(owner.sellerId, allow(version), { staff: ops, status: 403 });
    await consent(randomUUID(), allow(version), { status: 404 });
    await consent(shop.seller.id, allow(version), { status: 404 });
    await consent(owner.sellerId, { ...allow(version), action: "APPROVE" }, { status: 422 });
    await consent(owner.sellerId, { ...allow(version), extra: true }, { status: 422 });
    await consent(owner.sellerId, { ...allow(version), reason: "" }, { status: 422 });
    await consent(owner.sellerId, allow(version + 1), { status: 409 });
    await consent(owner.sellerId, withdraw(version), { status: 409 });
    await consent(ownClosed.sellerId, allow((await detail(ownClosed.sellerId, admin)).body.version as number), { status: 409 });
    await consent(trading.sellerId, allow((await detail(trading.sellerId, admin)).body.version as number), { status: 409 });

    // Agreed once, however often the request is repeated; then taken back, and agreed again.
    const agreed = await consent(owner.sellerId, allow(version), { idempotencyKey: "contract-new-shop-consent-1" });
    expect(agreed.body).toMatchObject({ sellerId: owner.sellerId, status: "CLOSED", version: version + 1 });
    expect(agreed.body.newShopConsent).toEqual({ allowedAt: expect.any(String), ownerClosedUnderNoticeAt: null });
    const repeated = await consent(owner.sellerId, allow(version), { idempotencyKey: "contract-new-shop-consent-1" });
    expect(repeated.body).toEqual(agreed.body);
    await consent(owner.sellerId, allow(version + 1), { status: 409 });
    const back = await consent(owner.sellerId, withdraw(version + 1));
    expect(back.body).toMatchObject({ version: version + 2, newShopConsent: { allowedAt: null } });
    await apply(403);
    await consent(owner.sellerId, allow(version + 2));

    // The owner applies, and from then on the agreement cannot be changed.
    const started = await apply(201);
    const application = await detail(String(started.body.sellerId), ops);
    expect(application.body).toMatchObject({ status: "DRAFT", newShopConsent: null, earlierShops: [{ sellerId: owner.sellerId, closedByShop: false }] });
    await consent(owner.sellerId, withdraw(version + 3), { status: 409 });
    expectConformance();
  });

  it("BeautyBOX gives a shop notice and closes it (CC-63)", async () => {
    // The rules (the 14 days, the four reasons for closing at once, what stops it, the notices, the audit, what
    // Finance can do afterwards) are in phase2-staff-close.test.ts; here both operations answer over HTTP in the
    // contract's shape.
    setAdaptersForTests({ sms, email: new FakeEmailAdapter({ persist: false }) });
    await setMarketplaceForTests(true);
    const shopA = await approvedVendor();
    const shopB = await approvedVendor();
    const shopC = await approvedVendor();
    const admin = await staffHeader("ADMIN");
    const ops = await staffHeader("OPERATIONS");
    const finance = await staffHeader("FINANCE");
    type As = { staff?: string | null; status?: number; idempotencyKey?: string };
    const notice = (id: string, body: Json, as: As = {}) =>
      call(staffVendorCloseNotice.POST, "POST", `/staff/vendors/${id}/close-notice`, {
        staff: as.staff === undefined ? admin : as.staff ?? undefined, params: { sellerId: id }, status: as.status, idempotencyKey: as.idempotencyKey, body,
      });
    const close = (id: string, body: Json, as: As = {}) =>
      call(staffVendorClose.POST, "POST", `/staff/vendors/${id}/close`, {
        staff: as.staff === undefined ? admin : as.staff ?? undefined, params: { sellerId: id }, status: as.status, idempotencyKey: as.idempotencyKey, body,
      });
    const detail = (id: string, staff: string) => call(staffVendor.GET, "GET", `/staff/vendors/${id}`, { staff, params: { sellerId: id } });
    const giveBody = (expectedVersion: number): Json => ({ expectedVersion, action: "GIVE", reason: "Repeated breaches of the agreement." });
    const withdrawBody = (expectedVersion: number): Json => ({ expectedVersion, action: "WITHDRAW", reason: "The shop put it right." });
    const closeBody = (expectedVersion: number, basis = "FRAUD"): Json => ({ expectedVersion, basis, reason: "The shop sold a product the agreement does not allow.", confirm: "CLOSE" });

    // What staff see: the administrator sees what closing would meet; Operations and Finance see nothing of it.
    const opened = await detail(shopA.sellerId, admin);
    const version = opened.body.version as number;
    expect(opened.body.close).toMatchObject({ canClose: true, blockers: [], warnings: [], notice: null, balanceRwf: 0 });
    expect((await detail(shopA.sellerId, ops)).body.close).toBeNull();
    expect((await detail(shopA.sellerId, finance)).body.close).toBeNull();

    // Notice refused: no session, the wrong role, an unknown shop, BeautyBOX's own shop, a malformed body, a stale
    // version, and a withdrawal when none was given.
    await notice(shopA.sellerId, giveBody(version), { staff: null, status: 401 });
    await notice(shopA.sellerId, giveBody(version), { staff: ops, status: 403 });
    await notice(shopA.sellerId, giveBody(version), { staff: finance, status: 403 });
    await notice(randomUUID(), giveBody(version), { status: 404 });
    await notice(shop.seller.id, giveBody(version), { status: 404 });
    await notice(shopA.sellerId, { ...giveBody(version), action: "CLOSE" }, { status: 422 });
    await notice(shopA.sellerId, { ...giveBody(version), extra: true }, { status: 422 });
    await notice(shopA.sellerId, { ...giveBody(version), reason: "" }, { status: 422 });
    await notice(shopA.sellerId, giveBody(version + 1), { status: 409 });
    await notice(shopA.sellerId, withdrawBody(version), { status: 409 });

    // Given once, however often the request is repeated; a second notice is refused.
    const given = await notice(shopA.sellerId, giveBody(version), { idempotencyKey: "contract-close-notice-1" });
    expect(given.body).toMatchObject({ sellerId: shopA.sellerId, status: "APPROVED", version: version + 1, close: { canClose: true, notice: { periodOver: false } } });
    const repeated = await notice(shopA.sellerId, giveBody(version), { idempotencyKey: "contract-close-notice-1" });
    expect(repeated.body).toEqual(given.body);
    await notice(shopA.sellerId, giveBody(version + 1), { status: 409 });

    // Closing refused: no session, the wrong role, an unknown shop, BeautyBOX's own shop, a malformed body, a stale
    // version, and "with notice" while the 14 days have not run.
    await close(shopA.sellerId, closeBody(version + 1), { staff: null, status: 401 });
    await close(shopA.sellerId, closeBody(version + 1), { staff: ops, status: 403 });
    await close(randomUUID(), closeBody(1), { status: 404 });
    await close(shop.seller.id, closeBody(1), { status: 404 });
    await close(shopA.sellerId, { ...closeBody(version + 1), confirm: "close" }, { status: 422 });
    await close(shopA.sellerId, { ...closeBody(version + 1), basis: "BECAUSE" }, { status: 422 });
    await close(shopA.sellerId, { ...closeBody(version + 1), extra: true }, { status: 422 });
    await close(shopA.sellerId, closeBody(version + 2), { status: 409 });
    await close(shopA.sellerId, closeBody(version + 1, "NOTICE"), { status: 409 });

    // Withdrawn, then BeautyBOX has no notice to close on; a shop with an order still to finish cannot be closed.
    const withdrawn = await notice(shopA.sellerId, withdrawBody(version + 1));
    expect(withdrawn.body).toMatchObject({ version: version + 2, close: { notice: null } });
    await close(shopA.sellerId, closeBody(version + 2, "NOTICE"), { status: 409 });
    await seedThirdPartyOrder({ sellers: [{ sellerId: shopB.sellerId, subtotalRwf: 3_000n, lines: [{ quantity: 1, unitPriceRwf: 3_000n }] }], state: "PAID", paid: true });
    const busy = await detail(shopB.sellerId, admin);
    expect(busy.body.close).toMatchObject({ canClose: false, blockers: [{ code: "ACTIVE_ORDERS" }] });
    const busyRefused = await close(shopB.sellerId, closeBody(busy.body.version as number), { status: 409 });
    expect(JSON.stringify(busyRefused.body)).toContain("still to finish");

    // Closed at once, once, however often the request is repeated; a closed shop cannot be closed again.
    const closed = await close(shopA.sellerId, closeBody(version + 2, "SERIOUS_BREACH"), { idempotencyKey: "contract-close-1" });
    expect(closed.body).toMatchObject({ sellerId: shopA.sellerId, status: "CLOSED", isPaused: false, version: version + 3, close: null });
    expect(String(closed.body.pauseReason)).toContain("Closed by BeautyBOX (A serious breach of the agreement)");
    const closedAgain = await close(shopA.sellerId, closeBody(version + 2, "SERIOUS_BREACH"), { idempotencyKey: "contract-close-1" });
    expect(closedAgain.body).toEqual(closed.body);
    await close(shopA.sellerId, closeBody(version + 3), { status: 409 });
    await notice(shopA.sellerId, giveBody(version + 3), { status: 409 });
    expect((await detail(shopA.sellerId, admin)).body).toMatchObject({ status: "CLOSED", close: null });

    // Closed with notice: given, then 14 days later closed on the strength of it.
    const noticeVersion = (await detail(shopC.sellerId, admin)).body.version as number;
    await notice(shopC.sellerId, giveBody(noticeVersion));
    await close(shopC.sellerId, closeBody(noticeVersion + 1, "NOTICE"), { status: 409 });
    advanceSeconds(14 * 24 * 3_600);
    expect((await detail(shopC.sellerId, admin)).body.close).toMatchObject({ notice: { periodOver: true } });
    const byNotice = await close(shopC.sellerId, closeBody(noticeVersion + 1, "NOTICE"));
    expect(byNotice.body).toMatchObject({ status: "CLOSED", close: null });
    expectConformance();
  });

  it("covers every implemented operation", () => {
    // Operations not yet implemented are listed explicitly so the gap stays visible.
    // The provider callback has its own signed-body tests (payments.test.ts); its wire format
    // belongs to the provider, not this contract.
    const NOT_YET = ["POST /callbacks/pawapay"];
    const all = Object.entries(contract.paths).flatMap(([p, ops]) =>
      Object.keys(ops)
        .filter((m) => m !== "parameters")
        .map((m) => `${m.toUpperCase()} ${p}`),
    );
    const missing = all.filter(
      (op) => !checked.has(op) && !NOT_YET.includes(op),
    );
    expect(missing).toEqual([]);
  });
});
