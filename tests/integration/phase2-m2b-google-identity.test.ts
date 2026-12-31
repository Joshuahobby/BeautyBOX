import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { TEST_OAUTH_CODE, TEST_VENDOR_COOKIE } from "@/adapters/auth/test";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { now } from "@/modules/shared/clock";
import { identityEmailHash } from "@/modules/shared/personas";
import { OAUTH_INTENT_COOKIE } from "@/modules/vendors/oauth";
import { db } from "@/server/db";
import { resetServerEnvForTests } from "@/server/env";
import { rateLimit } from "@/server/http/rate-limit";
import { vendorPageAccess } from "@/server/vendor-page";
import * as signupRoute from "@/app/api/v1/vendor/signup/route";
import * as intentRoute from "@/app/api/v1/vendor/oauth/intent/route";
import * as callbackRoute from "@/app/vendor/auth/callback/route";
import * as onboardingRoute from "@/app/api/v1/vendor/onboarding/route";
import * as submitRoute from "@/app/api/v1/vendor/onboarding/submit/route";
import * as stepUpRoute from "@/app/api/v1/vendor/step-up/route";
import * as stepUpActiveRoute from "@/app/api/v1/vendor/step-up/active/route";
import * as vendorMfaRoute from "@/app/api/v1/vendor/mfa/route";
import * as kycIntents from "@/app/api/v1/vendor/kyc/upload-intents/route";
import * as kycContent from "@/app/api/v1/vendor/kyc/[docId]/content/route";
import * as kycFinalize from "@/app/api/v1/vendor/kyc/[docId]/finalize/route";
import * as mediaIntents from "@/app/api/v1/vendor/media/upload-intents/route";
import * as mediaContent from "@/app/api/v1/vendor/media/[uploadId]/content/route";
import * as mediaFinalize from "@/app/api/v1/vendor/media/[uploadId]/finalize/route";
import * as productsRoute from "@/app/api/v1/vendor/products/route";
import * as productRoute from "@/app/api/v1/vendor/products/[productId]/route";
import * as productStockRoute from "@/app/api/v1/vendor/products/[productId]/stock/route";
import * as productDraftsRoute from "@/app/api/v1/vendor/products/drafts/route";
import * as offersRoute from "@/app/api/v1/vendor/promotions/offers/route";
import * as endOfferRoute from "@/app/api/v1/vendor/promotions/offers/[offerId]/end/route";
import * as bundlesRoute from "@/app/api/v1/vendor/promotions/bundles/route";
import * as endBundleRoute from "@/app/api/v1/vendor/promotions/bundles/[bundleId]/end/route";
import * as pushRoute from "@/app/api/v1/vendor/push/route";
import * as pushStatusRoute from "@/app/api/v1/vendor/push/status/route";
import * as vendorOrdersRoute from "@/app/api/v1/vendor/orders/route";
import * as vendorOrderRoute from "@/app/api/v1/vendor/orders/[vendorOrderId]/route";
import * as vendorOrderAcceptRoute from "@/app/api/v1/vendor/orders/[vendorOrderId]/accept/route";
import * as vendorOrderReadyRoute from "@/app/api/v1/vendor/orders/[vendorOrderId]/ready/route";
import * as vendorOrderPickupCodeRoute from "@/app/api/v1/vendor/orders/[vendorOrderId]/pickup-code/route";
import * as vendorOrderCancelRoute from "@/app/api/v1/vendor/orders/[vendorOrderId]/cancel/route";
import * as vendorMoneyRoute from "@/app/api/v1/vendor/money/route";
import * as vendorStatementsRoute from "@/app/api/v1/vendor/statements/route";
import * as vendorStatementRoute from "@/app/api/v1/vendor/statements/[month]/route";
import * as vendorStatementCsvRoute from "@/app/api/v1/vendor/statements/[month]/csv/route";
import * as pickupAddressRoute from "@/app/api/v1/vendor/pickup-address/route";
import * as pickupAddressCancelRoute from "@/app/api/v1/vendor/pickup-address/cancel/route";
import * as shopStatusRoute from "@/app/api/v1/vendor/shop-status/route";
import * as closeShopRoute from "@/app/api/v1/vendor/close-shop/route";
import * as payoutAccountRoute from "@/app/api/v1/vendor/payout-account/route";
import * as newShopRoute from "@/app/api/v1/vendor/new-shop/route";
import * as staffMe from "@/app/api/v1/staff/me/route";
import * as staffList from "@/app/api/v1/staff/vendors/route";
import * as staffMfaReset from "@/app/api/v1/staff/vendors/[sellerId]/mfa-reset/route";
import * as staffSettings from "@/app/api/v1/staff/settings/route";
import { advanceSeconds, ownerQuery, resetDatabase, seedShop } from "./harness";

// Phase 2 M2b Task 5, Review Focus 3: seller Google sign-in and identity isolation (DR-162). Google is
// a seller's first factor only when the switch is on, the session's providers are Google (and at most
// an e-mail identity) and the shop's membership was created through Google. No automatic linking:
// a password seller whose Google identity Supabase linked is refused, and nothing about them changes.

const page = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({
  headers: async () => page.headers,
  cookies: async () => ({ getAll: () => [] }),
}));

const logged = vi.hoisted(() => [] as Array<{ event: string; fields: Record<string, unknown> }>);
vi.mock("@/server/log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/log")>();
  return {
    ...actual,
    logEvent: (level: Parameters<typeof actual.logEvent>[0], event: string, fields: Record<string, unknown> = {}) => {
      logged.push({ event, fields });
      return actual.logEvent(level, event, fields);
    },
  };
});

type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type CallOptions = { vendor?: string; staff?: string; body?: unknown; params?: Record<string, string>; headers?: Record<string, string> };

const origin = () => process.env.APP_ORIGIN!;
const USE_PASSWORD = "Sign in with your e-mail and password.";

async function call(handler: unknown, method: string, url: string, opts: CallOptions = {}) {
  const headers: Record<string, string> = { origin: origin(), ...opts.headers };
  if (opts.vendor) headers["x-test-vendor"] = opts.vendor;
  if (opts.staff) headers["x-test-staff"] = opts.staff;
  if (method !== "GET") {
    headers["content-type"] ??= "application/json";
    headers["idempotency-key"] ??= `test-${randomUUID()}`;
  }
  const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const response = await (handler as Handler)(
    new NextRequest(url.startsWith("http") ? url : `${origin()}/api/v1${url}`, { method, headers, body }),
    { params: Promise.resolve(opts.params ?? {}) },
  );
  const text = await response.text();
  const isJson = (response.headers.get("content-type") ?? "").includes("json");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, response, body: (isJson && text ? JSON.parse(text) : null) as Record<string, any> };
}

function googleSwitch(value: "on" | "off") {
  vi.stubEnv("VENDOR_GOOGLE_SIGN_IN", value);
  resetServerEnvForTests();
}

let adminHeader: string | null = null;
async function admin() {
  if (adminHeader) return adminHeader;
  const authUserId = randomUUID();
  await db().staffMember.create({ data: { authUserId, email: `admin-${authUserId.slice(0, 6)}@example.test`, displayName: "Admin", role: "ADMIN" } });
  adminHeader = `${authUserId}:aal2`;
  return adminHeader;
}

async function sellerApplications(open: boolean) {
  const staff = await admin();
  const current = (await call(staffSettings.GET, "GET", "/staff/settings", { staff })).body;
  const { version, publicationBlocks: _blocks, ...editable } = current;
  const saved = await call(staffSettings.PUT, "PUT", "/staff/settings", {
    staff, body: { expectedVersion: version, settings: { ...editable, vendorSignupEnabled: open }, reason: "Seller applications" },
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}

type Seller = { email: string; authUserId: string; sellerId: string; membershipId: string };

async function passwordSeller(name = "Password Shop"): Promise<Seller> {
  const email = `${name.toLowerCase().replace(/\W+/g, "-")}-${randomUUID().slice(0, 6)}@example.test`;
  const response = await call(signupRoute.POST, "POST", "/vendor/signup", {
    body: { email, password: "correct horse 9 staple", displayName: name, turnstileToken: "test-pass" },
  });
  expect(response.status).toBe(201);
  const membership = await db().sellerMembership.findFirstOrThrow({ where: { email } });
  return { email, authUserId: membership.authUserId, sellerId: membership.sellerId, membershipId: membership.id };
}

const googleSession = (authUserId: string, aal: "aal1" | "aal2" = "aal1", providers = "email,google") =>
  `${authUserId}:${aal}:${aal === "aal2" ? "oauth,totp" : "oauth"}:${providers}`;

async function intent(purpose: "signin" | "signup", token = "test-pass") {
  const result = await call(intentRoute.POST, "POST", "/vendor/oauth/intent", { body: { purpose, turnstileToken: token } });
  const cookie = result.response.headers.getSetCookie().find((line) => line.startsWith(`${OAUTH_INTENT_COOKIE}=`));
  return { ...result, cookie: cookie?.split(";")[0]?.slice(OAUTH_INTENT_COOKIE.length + 1) ?? null, setCookie: cookie ?? "" };
}

type Callback = { session: string; email?: string; verified?: boolean; name?: string; intent?: string | null; code?: string | null; query?: string; attempt?: string; at?: string };

async function callback(opts: Callback) {
  const headers: Record<string, string> = { "x-test-vendor": opts.session };
  if (opts.email) headers["x-test-vendor-google-email"] = opts.email;
  if (opts.verified === false) headers["x-test-vendor-google-verified"] = "false";
  if (opts.at) headers["x-test-vendor-auth-at"] = opts.at;
  if (opts.name) headers["x-test-vendor-google-name"] = opts.name;
  if (opts.intent) headers.cookie = `${OAUTH_INTENT_COOKIE}=${opts.intent}`;
  const code = opts.code === undefined ? TEST_OAUTH_CODE : opts.code;
  const query = [`attempt=${opts.attempt ?? opts.intent?.split(".")[3] ?? ""}`, code === null ? null : `code=${encodeURIComponent(code)}`, opts.query].filter(Boolean).join("&");
  const result = await call(callbackRoute.GET, "GET", `${origin()}/vendor/auth/callback${query ? `?${query}` : ""}`, { headers });
  const location = result.response.headers.get("location");
  const target = location ? new URL(location) : null;
  const setCookies = result.response.headers.getSetCookie();
  const session = setCookies.find((line) => line.startsWith(`${TEST_VENDOR_COOKIE}=`));
  return {
    ...result,
    redirect: target ? `${target.pathname}${target.search}` : null,
    origin: target?.origin ?? null,
    signedIn: Boolean(session && !/^[^=]+=;/.test(session) && !/max-age=0/i.test(session)),
    clearsIntent: setCookies.some((line) => line.startsWith(`${OAUTH_INTENT_COOKIE}=;`) && /max-age=0/i.test(line)),
  };
}

async function googleSignUp(name = "Google Shop", email = `google-${randomUUID().slice(0, 6)}@example.test`) {
  const authUserId = randomUUID();
  const { cookie } = await intent("signup");
  const done = await callback({ session: googleSession(authUserId), email, name, intent: cookie });
  expect(done.redirect).toBe("/sell");
  const membership = await db().sellerMembership.findFirstOrThrow({ where: { authUserId, supersededAt: null } });
  return { email, authUserId, sellerId: membership.sellerId, membershipId: membership.id, done };
}

/** Every row this seller's identity and two-step state live in, for "nothing changed" checks. */
async function snapshot(seller: { sellerId: string; membershipId: string }) {
  const [membership, shop, audits, challenges, enrolments] = await Promise.all([
    ownerQuery("SELECT to_jsonb(m) AS row FROM commerce.seller_memberships m WHERE id = $1", [seller.membershipId]),
    ownerQuery("SELECT to_jsonb(s) AS row FROM commerce.sellers s WHERE id = $1", [seller.sellerId]),
    ownerQuery("SELECT count(*)::int AS n FROM commerce.audit_events WHERE entity_id IN ($1, $2)", [seller.sellerId, seller.membershipId]),
    ownerQuery("SELECT count(*)::int AS n FROM commerce.step_up_challenges WHERE seller_id = $1", [seller.sellerId]),
    ownerQuery("SELECT count(*)::int AS n FROM commerce.vendor_push_enrollments WHERE seller_id = $1", [seller.sellerId]),
  ]);
  return {
    membership: membership.rows[0].row, seller: shop.rows[0].row,
    audits: audits.rows[0].n, challenges: challenges.rows[0].n, enrolments: enrolments.rows[0].n,
  };
}

const sellerCount = async () => (await ownerQuery("SELECT count(*)::int AS n FROM commerce.sellers WHERE type = 'THIRD_PARTY'")).rows[0].n as number;

const id = () => randomUUID();
const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/synthetic-google-test", keys: { p256dh: "x".repeat(87), auth: "y".repeat(22) } };

/** Every seller route that needs a signed-in seller, called the way the seller app calls it. */
const VENDOR_ROUTES: [file: string, handler: unknown, method: string, url: string, opts?: CallOptions][] = [
  ["onboarding/route.ts", onboardingRoute.GET, "GET", "/vendor/onboarding"],
  ["onboarding/route.ts", onboardingRoute.PUT, "PUT", "/vendor/onboarding", { body: { expectedVersion: 1, onboardingStep: 1, shopName: "Changed" } }],
  ["onboarding/submit/route.ts", submitRoute.POST, "POST", "/vendor/onboarding/submit", { body: {} }],
  ["step-up/route.ts", stepUpRoute.POST, "POST", "/vendor/step-up", { body: { purpose: "VENDOR_SUBMIT" } }],
  ["step-up/active/route.ts", stepUpActiveRoute.GET, "GET", "/vendor/step-up/active"],
  ["mfa/route.ts", vendorMfaRoute.GET, "GET", "/vendor/mfa"],
  ["mfa/route.ts", vendorMfaRoute.POST, "POST", "/vendor/mfa", { body: {} }],
  ["kyc/upload-intents/route.ts", kycIntents.POST, "POST", "/vendor/kyc/upload-intents", { body: {} }],
  ["kyc/[docId]/content/route.ts", kycContent.PUT, "PUT", "/vendor/kyc/x/content", { params: { docId: id() }, headers: { "content-type": "application/pdf" } }],
  ["kyc/[docId]/finalize/route.ts", kycFinalize.POST, "POST", "/vendor/kyc/x/finalize", { params: { docId: id() }, body: {} }],
  ["media/upload-intents/route.ts", mediaIntents.POST, "POST", "/vendor/media/upload-intents", { body: {} }],
  ["media/[uploadId]/content/route.ts", mediaContent.PUT, "PUT", "/vendor/media/x/content", { params: { uploadId: id() }, headers: { "content-type": "image/png" } }],
  ["media/[uploadId]/finalize/route.ts", mediaFinalize.POST, "POST", "/vendor/media/x/finalize", { params: { uploadId: id() }, body: {} }],
  ["products/route.ts", productsRoute.GET, "GET", "/vendor/products"],
  ["products/route.ts", productsRoute.POST, "POST", "/vendor/products", { body: {} }],
  ["products/[productId]/route.ts", productRoute.GET, "GET", "/vendor/products/x", { params: { productId: id() } }],
  ["products/[productId]/route.ts", productRoute.PATCH, "PATCH", "/vendor/products/x", { params: { productId: id() }, body: {} }],
  ["products/[productId]/stock/route.ts", productStockRoute.POST, "POST", "/vendor/products/x/stock", { params: { productId: id() }, body: {} }],
  ["products/drafts/route.ts", productDraftsRoute.GET, "GET", "/vendor/products/drafts"],
  ["products/drafts/route.ts", productDraftsRoute.PUT, "PUT", "/vendor/products/drafts", { body: {} }],
  ["promotions/offers/route.ts", offersRoute.POST, "POST", "/vendor/promotions/offers", { body: {} }],
  ["promotions/offers/[offerId]/end/route.ts", endOfferRoute.POST, "POST", "/vendor/promotions/offers/x/end", { params: { offerId: id() }, body: {} }],
  ["promotions/bundles/route.ts", bundlesRoute.POST, "POST", "/vendor/promotions/bundles", { body: {} }],
  ["promotions/bundles/[bundleId]/end/route.ts", endBundleRoute.POST, "POST", "/vendor/promotions/bundles/x/end", { params: { bundleId: id() }, body: {} }],
  ["push/route.ts", pushRoute.POST, "POST", "/vendor/push", { body: { subscription } }],
  ["push/route.ts", pushRoute.DELETE, "DELETE", "/vendor/push", { body: { endpoint: subscription.endpoint } }],
  ["push/status/route.ts", pushStatusRoute.POST, "POST", "/vendor/push/status", { body: { subscription } }],
  ["orders/route.ts", vendorOrdersRoute.GET, "GET", "/vendor/orders"],
  ["orders/[vendorOrderId]/route.ts", vendorOrderRoute.GET, "GET", "/vendor/orders/x", { params: { vendorOrderId: id() } }],
  ["orders/[vendorOrderId]/accept/route.ts", vendorOrderAcceptRoute.POST, "POST", "/vendor/orders/x/accept", { params: { vendorOrderId: id() }, body: { expectedOrderVersion: 1 } }],
  ["orders/[vendorOrderId]/ready/route.ts", vendorOrderReadyRoute.POST, "POST", "/vendor/orders/x/ready", { params: { vendorOrderId: id() }, body: { expectedOrderVersion: 1 } }],
  ["orders/[vendorOrderId]/pickup-code/route.ts", vendorOrderPickupCodeRoute.POST, "POST", "/vendor/orders/x/pickup-code", { params: { vendorOrderId: id() }, body: { code: "0000" } }],
  ["orders/[vendorOrderId]/cancel/route.ts", vendorOrderCancelRoute.POST, "POST", "/vendor/orders/x/cancel", { params: { vendorOrderId: id() }, body: { expectedOrderVersion: 1, reason: "Out of stock" } }],
  ["money/route.ts", vendorMoneyRoute.GET, "GET", "/vendor/money"],
  ["statements/route.ts", vendorStatementsRoute.GET, "GET", "/vendor/statements"],
  ["statements/[month]/route.ts", vendorStatementRoute.GET, "GET", "/vendor/statements/2026-01", { params: { month: "2026-01" } }],
  ["statements/[month]/csv/route.ts", vendorStatementCsvRoute.GET, "GET", "/vendor/statements/2026-01/csv", { params: { month: "2026-01" } }],
  ["pickup-address/route.ts", pickupAddressRoute.GET, "GET", "/vendor/pickup-address"],
  ["pickup-address/route.ts", pickupAddressRoute.POST, "POST", "/vendor/pickup-address", { body: {} }],
  ["pickup-address/cancel/route.ts", pickupAddressCancelRoute.POST, "POST", "/vendor/pickup-address/cancel", { body: {} }],
  ["shop-status/route.ts", shopStatusRoute.GET, "GET", "/vendor/shop-status"],
  ["shop-status/route.ts", shopStatusRoute.POST, "POST", "/vendor/shop-status", { body: {} }],
  ["close-shop/route.ts", closeShopRoute.GET, "GET", "/vendor/close-shop"],
  ["close-shop/route.ts", closeShopRoute.POST, "POST", "/vendor/close-shop", { body: {} }],
  ["payout-account/route.ts", payoutAccountRoute.GET, "GET", "/vendor/payout-account"],
  ["payout-account/route.ts", payoutAccountRoute.POST, "POST", "/vendor/payout-account", { body: {} }],
  ["new-shop/route.ts", newShopRoute.GET, "GET", "/vendor/new-shop"],
  ["new-shop/route.ts", newShopRoute.POST, "POST", "/vendor/new-shop", { body: { closedSellerId: id() } }],
];
/** Routes a signed-out visitor may call: sign-up, the Google intent and the public app settings. */
const PUBLIC_VENDOR_ROUTES = ["signup/route.ts", "oauth/intent/route.ts", "app/route.ts"];

async function everyVendorRoute(session: string, headers?: Record<string, string>) {
  const results: { label: string; status: number; message: string | undefined }[] = [];
  for (const [file, handler, method, url, opts] of VENDOR_ROUTES) {
    const result = await call(handler, method, url, { ...opts, vendor: session, headers: { ...opts?.headers, ...headers } });
    results.push({ label: `${method} ${file}`, status: result.status, message: result.body?.message });
  }
  return results;
}

async function pageRedirect() {
  try {
    await vendorPageAccess({ allowDraft: true, allowPending: true });
    return null;
  } catch (error) {
    return String((error as { digest?: string }).digest ?? error);
  }
}

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  adminHeader = null;
  page.headers = new Headers();
  setAdaptersForTests({ authAdmin: new FakeAuthAdminAdapter(), email: new FakeEmailAdapter() });
  googleSwitch("on");
  await sellerApplications(true);
});

afterEach(() => {
  setAdaptersForTests({});
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

it("checks every seller route that needs a signed-in seller", () => {
  const root = path.resolve("src/app/api/v1/vendor");
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "route.ts") found.push(path.relative(root, full).replaceAll("\\", "/"));
    }
  };
  walk(root);
  const listed = new Set([...VENDOR_ROUTES.map(([file]) => file), ...PUBLIC_VENDOR_ROUTES]);
  expect(found.sort()).toEqual([...listed].sort());
});

describe("a password seller with a linked Google identity", () => {
  it("is refused on every seller page and route, and nothing about them changes", async () => {
    const seller = await passwordSeller();
    const before = await snapshot(seller);
    // Supabase linked Google to the same account (same authUserId, both identities).
    const linked = googleSession(seller.authUserId);
    for (const result of await everyVendorRoute(linked)) {
      expect(result, result.label).toMatchObject({ status: 403, message: USE_PASSWORD });
    }
    for (const result of await everyVendorRoute(googleSession(seller.authUserId, "aal2"))) {
      expect(result, result.label).toMatchObject({ status: 403, message: USE_PASSWORD });
    }
    page.headers = new Headers({ "x-test-vendor": linked });
    expect(await pageRedirect()).toContain("/vendor/sign-in?error=use-password");

    // Through the Google callback, for sign-in and for sign-up: refused, signed out, no shop created.
    for (const purpose of ["signin", "signup"] as const) {
      const { cookie } = await intent(purpose);
      const done = await callback({ session: linked, email: seller.email, intent: cookie });
      expect(done.redirect, purpose).toBe("/vendor/sign-in?error=use-password");
      expect(done.signedIn, purpose).toBe(false);
    }
    expect(await sellerCount()).toBe(1);
    expect(await snapshot(seller)).toEqual(before);

    // The same seller signing in with the password still works.
    page.headers = new Headers({ "x-test-vendor": `${seller.authUserId}:aal1` });
    expect(await pageRedirect()).toBeNull();
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: `${seller.authUserId}:aal1` })).status).toBe(200);
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: `${seller.authUserId}:aal1:password:email,google` })).status).toBe(200);
  });

  it("counts a membership from before sign-up methods were recorded as a password account", async () => {
    const seller = await passwordSeller("Legacy Shop");
    await ownerQuery("UPDATE commerce.seller_memberships SET signup_method = NULL WHERE id = $1", [seller.membershipId]);
    const before = await snapshot(seller);
    for (const result of await everyVendorRoute(googleSession(seller.authUserId))) {
      expect(result, result.label).toMatchObject({ status: 403, message: USE_PASSWORD });
    }
    expect(await snapshot(seller)).toEqual(before);
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: `${seller.authUserId}:aal1` })).status).toBe(200);
  });
});

describe("Google sign-up and sign-in", () => {
  it("directs each wrong first factor away from authenticator setup", async () => {
    const password = await passwordSeller();
    const google = await googleSignUp();
    for (const [vendor, reason] of [[googleSession(password.authUserId), "USE_PASSWORD"], [google.authUserId + ":aal1", "USE_GOOGLE"]] as const) {
      expect.soft(await call(vendorMfaRoute.GET, "GET", "/vendor/mfa", { vendor })).toMatchObject({ status: 403, body: { reason } });
    }
  });

  it("returns the membership method for a verified recovery session only", async () => {
    const google = await googleSignUp();
    const password = await passwordSeller();
    const method = (vendor?: string) => call(vendorMfaRoute.GET, "GET", "/vendor/mfa?purpose=password-reset", { vendor });
    expect(await method(google.authUserId + ":aal1:recovery")).toMatchObject({ status: 200, body: { method: "GOOGLE" } });
    expect(await method(password.authUserId + ":aal2:otp,totp")).toMatchObject({ status: 200, body: { method: "PASSWORD" } });
    expect((await method()).status).toBe(401);
    expect((await method(password.authUserId + ":aal1")).status).toBe(403);
  });

  it("offers the same help for a provider-only Google user and a taken email", async () => {
    const admin = new FakeAuthAdminAdapter();
    setAdaptersForTests({ authAdmin: admin });
    const email = "abandoned@example.test";
    const { authUserId } = await admin.createVendorUser({ email, password: "synthetic only" });
    const first = await callback({ session: googleSession(authUserId), email, intent: (await intent("signin")).cookie });
    expect(first.redirect).toBe("/vendor/sign-in?error=no-account");
    const apply = (email: string) => call(signupRoute.POST, "POST", "/vendor/signup", {
      body: { email, password: "correct horse 9 staple", displayName: "Shop", turnstileToken: "test-pass" },
    });
    const duplicate = await apply(email);
    expect(duplicate.status).toBe(409);
    expect(await sellerCount()).toBe(0);
    expect(duplicate.body.message).toMatch(/try Google again or contact BeautyBOX support/i);
    expect((await apply((await passwordSeller()).email)).body.message).toBe(duplicate.body.message);
  });

  it("creates a draft shop through Google that then signs in with Google only", async () => {
    const sellers = await sellerCount();
    const { authUserId, sellerId, email, done } = await googleSignUp("Amahoro Beauty");
    expect(done.signedIn).toBe(true);
    expect(done.clearsIntent).toBe(true);
    expect(await sellerCount()).toBe(sellers + 1);
    const membership = await db().sellerMembership.findFirstOrThrow({ where: { authUserId, supersededAt: null } });
    expect(membership).toMatchObject({ email, role: "OWNER", mfaState: "OPTIONAL", signupMethod: "GOOGLE", isActive: true });
    expect(await db().seller.findUniqueOrThrow({ where: { id: sellerId } })).toMatchObject({
      name: "Amahoro Beauty", type: "THIRD_PARTY", status: "DRAFT", contactEmail: email,
    });
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: googleSession(authUserId) })).status).toBe(200);

    const { cookie } = await intent("signin");
    expect((await callback({ session: googleSession(authUserId), email, intent: cookie })).redirect).toBe("/vendor");

    // No linking the other way either: a password session on a Google shop is refused.
    const password = await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: `${authUserId}:aal1:password:email,google` });
    expect(password).toMatchObject({ status: 403, body: { message: "Sign in with Google." } });
    page.headers = new Headers({ "x-test-vendor": `${authUserId}:aal1` });
    expect(await pageRedirect()).toContain("/vendor/sign-in?error=use-google");
  });

  it("names the shop from the e-mail when Google gives no usable name", async () => {
    const { sellerId } = await googleSignUp(" ", "nyota.salon@example.test");
    expect((await db().seller.findUniqueOrThrow({ where: { id: sellerId } })).name).toBe("nyota.salon");
  });

  it("sends a Google account without a shop to sign-in, and creates nothing", async () => {
    const sellers = await sellerCount();
    const { cookie } = await intent("signin");
    const done = await callback({ session: googleSession(randomUUID()), email: "nobody@example.test", intent: cookie });
    expect(done).toMatchObject({ redirect: "/vendor/sign-in?error=no-account", signedIn: false, clearsIntent: true });
    expect(await sellerCount()).toBe(sellers);
  });

  it("opens a shop only with a Google sign-in that is newer than the deletion of that identity", async () => {
    const sellers = await sellerCount();
    const email = `gone-${randomUUID().slice(0, 6)}@example.test`;
    const deletedAt = now();
    await db().identityDeletionReservation.create({ data: { emailHash: identityEmailHash(email), state: "DONE", updatedAt: deletedAt } });
    const attempt = async (at: string) =>
      callback({ session: googleSession(randomUUID()), email, at, intent: (await intent("signup")).cookie });
    expect(await attempt(String(deletedAt.getTime() - 1000))).toMatchObject({ redirect: "/vendor/sign-in?error=not-allowed", signedIn: false });
    // Without a time nobody can tell, so the seller starts again.
    logged.length = 0;
    expect(await attempt("no-time")).toMatchObject({ redirect: "/vendor/sign-in?error=restart", signedIn: false });
    expect(logged.map((line) => line.event)).toContain("vendor_oauth_time_missing");
    expect(JSON.stringify(logged)).not.toContain(email);
    expect(await sellerCount()).toBe(sellers);
    expect(await attempt(String(deletedAt.getTime() + 1000))).toMatchObject({ redirect: "/sell", signedIn: true });
    expect(await sellerCount()).toBe(sellers + 1);
  });

  it("refuses an e-mail that Google has not verified", async () => {
    const sellers = await sellerCount();
    const { cookie } = await intent("signup");
    const done = await callback({ session: googleSession(randomUUID()), email: "unverified@example.test", verified: false, intent: cookie });
    expect(done).toMatchObject({ redirect: "/vendor/sign-in?error=not-allowed", signedIn: false });
    const missing = await callback({ session: googleSession(randomUUID()), intent: (await intent("signup")).cookie });
    expect(missing).toMatchObject({ redirect: "/vendor/sign-in?error=not-allowed", signedIn: false });
    expect(await sellerCount()).toBe(sellers);
  });

  it("refuses Google sign-up while seller applications are closed", async () => {
    await sellerApplications(false);
    const refused = await intent("signup");
    expect(refused.status).toBe(403);
    expect(refused.cookie).toBeNull();
    // An intent made while applications were open does not outlive their closing.
    await sellerApplications(true);
    const { cookie } = await intent("signup");
    await sellerApplications(false);
    const sellers = await sellerCount();
    const done = await callback({ session: googleSession(randomUUID()), email: "closed@example.test", intent: cookie });
    expect(done).toMatchObject({ redirect: "/sell", signedIn: false });
    expect(await sellerCount()).toBe(sellers);
    // Signing in to an existing Google shop does not depend on applications being open.
    expect((await intent("signin")).status).toBe(200);
  });

  it("creates no shop for an e-mail already held by staff or another seller", async () => {
    const staffEmail = `staff-${randomUUID().slice(0, 6)}@example.test`;
    await db().staffMember.create({ data: { authUserId: randomUUID(), email: staffEmail, displayName: "Ops", role: "OPERATIONS" } });
    const seller = await passwordSeller("Taken Shop");
    const sellers = await sellerCount();
    for (const email of [staffEmail, staffEmail.toUpperCase(), seller.email, seller.email.toUpperCase()]) {
      const { cookie } = await intent("signup");
      const done = await callback({ session: googleSession(randomUUID()), email, intent: cookie });
      expect(done, email).toMatchObject({ redirect: "/vendor/sign-in?error=not-allowed", signedIn: false });
    }
    expect(await sellerCount()).toBe(sellers);
    expect(await db().sellerMembership.count({ where: { email: { equals: seller.email, mode: "insensitive" } } })).toBe(1);
  });
});

describe("identity isolation", () => {
  it("refuses a Google session for a staff member's account on every seller route and creates no seller", async () => {
    const staffUser = randomUUID();
    const staffEmail = `owner-${randomUUID().slice(0, 6)}@example.test`;
    await db().staffMember.create({ data: { authUserId: staffUser, email: staffEmail, displayName: "Owner", role: "ADMIN" } });
    // Supabase linked the staff member's Google identity to their staff account.
    for (const result of await everyVendorRoute(googleSession(staffUser))) {
      expect(result.status, result.label).toBe(403);
    }
    const sellers = await sellerCount();
    for (const purpose of ["signin", "signup"] as const) {
      const { cookie } = await intent(purpose);
      const done = await callback({ session: googleSession(staffUser), email: staffEmail, intent: cookie });
      expect(done, purpose).toMatchObject({ redirect: "/vendor/sign-in?error=not-allowed", signedIn: false });
    }
    expect(await sellerCount()).toBe(sellers);
  });

  it.each([
    ["a one-time code session", (uid: string) => `${uid}:aal1:otp:email`],
    ["a one-time code session with a code from the authenticator", (uid: string) => `${uid}:aal2:otp,totp:email,google`],
    ["Google linked with another provider", (uid: string) => googleSession(uid, "aal1", "email,google,github")],
    ["another provider than Google", (uid: string) => `${uid}:aal1:oauth:github`],
    ["no providers", (uid: string) => `${uid}:aal1:oauth`],
  ])("refuses %s on every seller route", async (_label, session) => {
    const { authUserId } = await googleSignUp();
    for (const result of await everyVendorRoute(session(authUserId))) {
      expect(result.status, result.label).toBe(401);
    }
    const { cookie } = await intent("signin");
    expect((await callback({ session: session(authUserId), email: "x@example.test", intent: cookie })).redirect).toBe("/vendor/sign-in?error=not-allowed");
  });

  it("refuses Google sessions everywhere while the switch is off", async () => {
    const { authUserId, sellerId, membershipId } = await googleSignUp();
    const before = await snapshot({ sellerId, membershipId });
    googleSwitch("off");
    for (const result of await everyVendorRoute(googleSession(authUserId))) {
      expect(result.status, result.label).toBe(401);
    }
    page.headers = new Headers({ "x-test-vendor": googleSession(authUserId) });
    expect(await pageRedirect()).toContain("/vendor/sign-in");
    expect((await intent("signin")).status).toBe(404);
    expect((await intent("signup")).status).toBe(404);
    const done = await callback({ session: googleSession(authUserId), email: "x@example.test", intent: "anything" });
    expect(done.status).toBe(404);
    expect(done.signedIn).toBe(false);
    expect(await snapshot({ sellerId, membershipId })).toEqual(before);
  });

  it("refuses a seller's Google session on staff routes", async () => {
    const { authUserId } = await googleSignUp();
    for (const session of [googleSession(authUserId), googleSession(authUserId, "aal2"), `${authUserId}:aal2:oauth,totp:google`]) {
      expect((await call(staffMe.GET, "GET", "/staff/me", { staff: session })).status, session).toBe(401);
      expect((await call(staffList.GET, "GET", "/staff/vendors", { staff: session })).status, session).toBe(401);
    }
    // A staff member's own Google session is refused on staff routes too: staff need the password.
    const staffUser = randomUUID();
    await db().staffMember.create({ data: { authUserId: staffUser, email: `ops-${staffUser.slice(0, 6)}@example.test`, displayName: "Ops", role: "ADMIN" } });
    expect((await call(staffMe.GET, "GET", "/staff/me", { staff: googleSession(staffUser, "aal2") })).status).toBe(401);
    expect((await call(staffMe.GET, "GET", "/staff/me", { staff: `${staffUser}:aal2` })).status).toBe(200);
  });

  it("never lets a Google session from before a two-step reset back in", async () => {
    const { authUserId, sellerId } = await googleSignUp();
    const enrolled = { "x-test-vendor-auth-at": String(now().getTime()) };
    const aal2 = googleSession(authUserId, "aal2");
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: aal2, body: {}, headers: enrolled })).body)
      .toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    advanceSeconds(5);
    const beforeReset = now();
    advanceSeconds(5);
    const reset = await call(staffMfaReset.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, {
      staff: await admin(), params: { sellerId }, body: { reason: "Lost authenticator." },
    });
    expect(reset.body).toEqual({ sellerId, mfaState: "RECOVERY_PENDING" });
    const stale = { "x-test-vendor-auth-at": String(beforeReset.getTime()) };
    for (const result of await everyVendorRoute(aal2, stale)) expect(result.status, result.label).toBe(403);
    // A password session cannot stand in for the Google one either.
    advanceSeconds(2);
    const fresh = { "x-test-vendor-auth-at": String(now().getTime()) };
    expect((await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: `${authUserId}:aal2`, body: {}, headers: fresh })).status).toBe(403);
    expect(await db().sellerMembership.findFirstOrThrow({ where: { authUserId, supersededAt: null } })).toMatchObject({ mfaState: "RECOVERY_PENDING" });

    const recovered = await call(vendorMfaRoute.POST, "POST", "/vendor/mfa", { vendor: aal2, body: {}, headers: fresh });
    expect(recovered.body).toEqual({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true });
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: aal2, headers: stale })).status).toBe(403);
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: aal2, headers: fresh })).status).toBe(200);
  });
});

describe("the intent and the callback", () => {
  it("returns 404 from the intent endpoint and the callback while the switch is off", async () => {
    googleSwitch("off");
    const result = await intent("signin");
    expect(result.status).toBe(404);
    expect(result.cookie).toBeNull();
    expect((await callback({ session: googleSession(randomUUID()), email: "x@example.test" })).status).toBe(404);
  });

  it("issues a short-lived, script-proof intent cookie only after the security check", async () => {
    const refused = await intent("signin", "wrong");
    expect(refused.status).toBe(403);
    expect(refused.cookie).toBeNull();
    const issued = await intent("signin");
    expect(issued.status).toBe(200);
    expect(issued.cookie).toMatch(/^v1\.signin\./);
    expect(issued.setCookie).toMatch(/HttpOnly/i);
    expect(issued.setCookie).toMatch(/SameSite=lax/i);
    expect(issued.setCookie).toMatch(/Max-Age=600/i);
    expect(issued.setCookie).toMatch(/Path=\/vendor\/auth/i);
    const invalid = await call(intentRoute.POST, "POST", "/vendor/oauth/intent", { body: { purpose: "admin", turnstileToken: "test-pass" } });
    expect(invalid.status).toBe(422);
    const crossSite = await call(intentRoute.POST, "POST", "/vendor/oauth/intent", {
      body: { purpose: "signin", turnstileToken: "test-pass" }, headers: { origin: "https://evil.example" },
    });
    expect(crossSite.status).toBe(403);
  });

  it("refuses the callback without a valid intent cookie, and signs nobody in", async () => {
    const { authUserId, email } = await googleSignUp();
    const { cookie } = await intent("signin");
    const [version, purpose, expires, nonce, mac] = cookie!.split(".");
    for (const [label, value] of [
      ["missing", null],
      ["garbage", "garbage"],
      ["changed purpose", [version, "signup", expires, nonce, mac].join(".")],
      ["changed expiry", [version, purpose, String(Number(expires) + 3600), nonce, mac].join(".")],
    ] as const) {
      const done = await callback({ session: googleSession(authUserId), email, intent: value });
      expect(done, label).toMatchObject({ status: 303, redirect: "/vendor/sign-in?error=restart", signedIn: false });
    }
    advanceSeconds(601);
    const expired = await callback({ session: googleSession(authUserId), email, intent: cookie });
    expect(expired).toMatchObject({ redirect: "/vendor/sign-in?error=restart", signedIn: false });
    // A code the provider does not accept signs nobody in either.
    const fresh = (await intent("signin")).cookie;
    expect(await callback({ session: googleSession(authUserId), email, intent: fresh, code: "not-a-code" }))
      .toMatchObject({ redirect: "/vendor/sign-in?error=not-allowed", signedIn: false });
    expect(await callback({ session: googleSession(authUserId), email, intent: fresh, code: null }))
      .toMatchObject({ redirect: "/vendor/sign-in?error=not-allowed", signedIn: false });
  });

  it.each(["cancel", "older first", "newer first"])("only the current Google tab can finish (%s)", async order => {
    const session = googleSession(randomUUID());
    const email = "two-tabs@example.test";
    const older = await intent("signin");
    const newer = await intent("signup");
    const finish = () => callback({ session, email, intent: newer.cookie, attempt: newer.body.attempt });
    if (order === "newer first") expect((await finish()).signedIn).toBe(true);
    const stale = await callback({ session, email, intent: order === "newer first" ? null : newer.cookie,
      attempt: older.body.attempt ?? "old", ...(order === "cancel" ? { code: null, query: "error=access_denied" } : {}) });
    expect(stale).toMatchObject({ redirect: "/vendor/sign-in?error=restart", clearsIntent: false, signedIn: false });
    expect(newer.body.attempt).toBeTruthy();
    expect(newer.body.attempt).not.toBe(older.body.attempt);
    if (order !== "newer first") expect(await finish()).toMatchObject({ redirect: "/sell", signedIn: true, clearsIntent: true });
    expect(await sellerCount()).toBe(1);
  });

  it("distinguishes unavailable provider signup from cancellation and logs only the code", async () => {
    const result = await callback({ session: googleSession(randomUUID()), intent: (await intent("signup")).cookie,
      code: null, query: "error=access_denied&error_code=signup_disabled&error_description=private-detail" });
    expect(result).toMatchObject({ redirect: "/vendor/sign-in?error=unavailable", signedIn: false });
    expect(logged.at(-1)?.fields.code).toBe("signup_disabled");
    expect(JSON.stringify(logged)).not.toContain("private-detail");
  });

  it("never redirects outside the fixed list", async () => {
    const { authUserId, email } = await googleSignUp();
    const allowed = ["/vendor/sign-in?error=restart", "/vendor", "/sell", "/vendor/sign-in?error=no-account", "/vendor/sign-in?error=not-allowed", "/vendor/sign-in?error=use-password", "/vendor/sign-in?error=cancelled", "/vendor/sign-in?error=unavailable"];
    for (const query of ["next=https://evil.example/x", "next=//evil.example", "redirect_to=https://evil.example", "next=/staff", "redirectTo=/vendor/settings"]) {
      const { cookie } = await intent("signin");
      const done = await callback({ session: googleSession(authUserId), email, intent: cookie, query });
      expect(done.redirect, query).toBe("/vendor");
      expect(done.origin, query).toBe(origin());
      const refused = await callback({ session: googleSession(authUserId), email, intent: null, query });
      expect(allowed, query).toContain(refused.redirect);
      expect(refused.origin, query).toBe(origin());
    }
    const hostile = await call(callbackRoute.GET, "GET", "https://evil.example/vendor/auth/callback?code=x", { headers: { host: "evil.example" } });
    expect(new URL(hostile.response.headers.get("location")!).origin).toBe(origin());
    expect(hostile.response.headers.get("cache-control")).toMatch(/no-store/);
  });

  it("sends a seller who cancels at Google to a calm cancelled notice, never a refusal", async () => {
    const { authUserId, email } = await googleSignUp();
    const query = "error=access_denied&error_description=The+user+denied+access";
    for (const [label, value] of [["with an intent", (await intent("signin")).cookie], ["without an intent", null]] as const) {
      const done = await callback({ session: googleSession(authUserId), email, intent: value, code: null, query });
      expect(done, label).toMatchObject({ status: 303, redirect: value ? "/vendor/sign-in?error=cancelled" : "/vendor/sign-in?error=restart", signedIn: false, clearsIntent: Boolean(value) });
      expect(done.origin, label).toBe(origin());
    }
    // A code with an error is not a cancel: the code is still checked against the intent as usual.
    const done = await callback({ session: googleSession(authUserId), email, intent: null, query });
    expect(done).toMatchObject({ redirect: "/vendor/sign-in?error=restart", signedIn: false });
  });

  it("logs the error code, and nothing else about the seller, when the callback fails", async () => {
    const email = `limited-${randomUUID().slice(0, 6)}@example.test`;
    for (let i = 0; i < 5; i += 1) await rateLimit("vendorSignup", "email:" + email);
    const { cookie } = await intent("signup");
    logged.length = 0;
    const done = await callback({ session: googleSession(randomUUID()), email, name: "Limited Shop", intent: cookie });
    expect(done).toMatchObject({ redirect: "/vendor/sign-in?error=unavailable", signedIn: false });
    const failure = logged.find((entry) => entry.event === "vendor_oauth_callback_failed");
    expect(failure?.fields).toEqual({ requestId: expect.any(String), code: "RATE_LIMITED" });
    expect(JSON.stringify(logged)).not.toContain(email);
    expect(await db().sellerMembership.count({ where: { email } })).toBe(0);
  });
});
