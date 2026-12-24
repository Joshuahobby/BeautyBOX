import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_OAUTH_CODE, TEST_VENDOR_COOKIE, TestVendorOAuthExchanger } from "@/adapters/auth/test";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { consumeCode, issueCode, issueSilentCode, verifyCode, type CodePurpose } from "@/modules/customers/codes";
import { GOOGLE_CONNECT_COOKIE, SHOPPER_OAUTH_INTENT_COOKIE } from "@/modules/customers/google";
import { ACCOUNT_COOKIE, endCustomerSessions, isStaffIdentity, lockCustomer, openCustomerSession, resolveCustomer } from "@/modules/customers/identity";
import { runCustomerHousekeeping } from "@/modules/ops/housekeeping";
import { now } from "@/modules/shared/clock";
import { identityEmailHash } from "@/modules/shared/personas";
import { grantStaffMembership, setStaffRole } from "@/modules/staff/members";
import { issueVendorOAuthIntent } from "@/modules/vendors/oauth";
import { registerGoogleVendorAccount } from "@/modules/vendors/onboarding";
import { newOpaqueToken } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { resetServerEnvForTests } from "@/server/env";
import { CODE_BROWSER_COOKIE, requireCustomer } from "@/server/http/customer";
import { LIMITS, rateLimit } from "@/server/http/rate-limit";
import * as codesRoute from "@/app/api/v1/account/codes/route";
import * as sessionRoute from "@/app/api/v1/account/session/route";
import * as intentRoute from "@/app/api/v1/account/google/intent/route";
import * as orderRoute from "@/app/api/v1/orders/[orderId]/route";
import * as callbackRoute from "@/app/login/google/callback/route";
import * as staffMe from "@/app/api/v1/staff/me/route";
import * as staffSettings from "@/app/api/v1/staff/settings/route";
import * as onboardingRoute from "@/app/api/v1/vendor/onboarding/route";
import * as ordersRoute from "@/app/api/v1/vendor/orders/route";
import { advanceSeconds, expectDomainError, key, ownerQuery, resetDatabase, seedShop, startFreshRateLimitWindow } from "./harness";
import { account, guestBrowser, placeOrder } from "./account-order-helpers";
import { askCode, enterCode, setShopperAccountsForTests, shopperAddress, shopperCode, shopperMail, signIn, TestBrowser, useUp, wrongCode } from "./customer-helpers";
import { call, signUp, staffIdentity } from "./vendor-helpers";

// Phase 2 M4a Task 1, DR-199: shopper sign-in owned by the app. A bb_account session is never a seller
// or staff session, a code proves one address in one browser once, and Google never links by itself.

const logged = vi.hoisted(() => [] as string[]);
vi.mock("@/server/log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/log")>();
  return {
    ...actual,
    logEvent: (level: Parameters<typeof actual.logEvent>[0], event: string, fields: Record<string, unknown> = {}) => {
      logged.push(JSON.stringify({ event, fields }));
      return actual.logEvent(level, event, fields);
    },
  };
});

const REJECTED = { code: "UNAUTHORIZED", reason: "PROOF_REJECTED" };

let shop: Awaited<ReturnType<typeof seedShop>>;

function google(value: "on" | "off") {
  vi.stubEnv("SHOPPER_GOOGLE_SIGN_IN", value);
  resetServerEnvForTests();
}

beforeEach(async () => {
  logged.length = 0;
  await resetDatabase();
  setAdaptersForTests({ email: new FakeEmailAdapter() });
  shop = await seedShop();
  startFreshRateLimitWindow(3600);
  await setShopperAccountsForTests(true, true, { vendor_signup_enabled: true });
});
afterEach(() => {
  setAdaptersForTests({});
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

const address = shopperAddress;
const whoAmI = (browser: TestBrowser) => browser.call(sessionRoute.GET, "GET", "/account/session");

describe("signing in with an e-mailed code", () => {
  it("signs in with an e-mailed code and creates one account per address", async () => {
    const local = randomUUID().slice(0, 8);
    const first = await signIn(` A-${local}@Example.test`);
    expect(first.done.status, JSON.stringify(first.done.body)).toBe(200);
    expect(first.done.body).toEqual({ customer: { email: `a-${local}@example.test`, displayName: null } });
    expect(first.done.headers.get("cache-control")).toMatch(/^private, no-store/);
    expect((await whoAmI(first.browser)).body).toEqual(first.done.body);

    const second = await signIn(`a-${local}@example.test`);
    expect(second.done.status).toBe(200);
    expect(await db().customerProfile.count()).toBe(1);
    expect(await db().customerSession.count({ where: { revokedAt: null } })).toBe(2);

    // The cookie is opaque, HttpOnly and lasts 30 days; the database holds only its keyed hash.
    const cookie = first.done.setCookies.find((line) => line.startsWith(`${ACCOUNT_COOKIE}=`))!;
    expect(cookie).toMatch(/; Path=\/;.*HttpOnly.*SameSite=lax/i);
    const token = first.browser.cookies.get(ACCOUNT_COOKIE)!;
    const session = await db().customerSession.findFirstOrThrow({ orderBy: { createdAt: "asc" } });
    expect(session).toMatchObject({ method: "EMAIL_CODE" });
    expect(session.tokenHash).not.toBe(token);
    expect(session.expiresAt.getTime() - now().getTime()).toBeGreaterThan(30 * 86_400_000 - 120_000);

    // Audited without personal data, and neither the code nor the address reaches a log.
    const audits = await db().auditEvent.findMany({ where: { action: { startsWith: "CUSTOMER_" } } });
    expect(audits.map((row) => row.action).sort()).toEqual([
      "CUSTOMER_ACCOUNT_CREATED", "CUSTOMER_CODE_ISSUED", "CUSTOMER_CODE_ISSUED", "CUSTOMER_SIGNED_IN", "CUSTOMER_SIGNED_IN",
    ]);
    expect(JSON.stringify(audits)).not.toContain("example.test");
    expect(logged.join()).not.toContain("example.test");
  });

  it("opens one account when the same new address signs in from two browsers at once", async () => {
    const email = address();
    const [one, two] = [new TestBrowser(), new TestBrowser()];
    const first = await askCode(one, email);
    const firstCode = await shopperCode(email);
    const second = await askCode(two, email);
    const secondCode = await shopperCode(email);
    const done = await Promise.all([enterCode(one, first.body.codeId, firstCode), enterCode(two, second.body.codeId, secondCode)]);
    expect(done.map((r) => r.status)).toEqual([200, 200]);
    expect(await db().customerProfile.count()).toBe(1);
  });

  it("answers the same 202 body for a new, known, staff and seller address", async () => {
    const known = address("known");
    expect((await signIn(known)).done.status).toBe(200);
    const staff = await staffIdentity("SUPPORT");
    const seller = await signUp("Seller Who Shops");
    startFreshRateLimitWindow(900);
    const answers = [];
    for (const email of [address("new"), known, staff.email, seller.email]) {
      const { status, body, setCookies } = await askCode(new TestBrowser(), email);
      answers.push({ status, body: { ...body, codeId: typeof body.codeId, expiresAt: typeof body.expiresAt }, cookies: setCookies.map((line) => line.split("=")[0]) });
      expect((await shopperMail(email)).length).toBeGreaterThan(0);
    }
    expect(answers[0]).toEqual({
      status: 202,
      body: { codeId: "string", expiresAt: "string", resendAfterSeconds: 60, message: "Check your inbox for a 6-digit code. If it is not there, look in Spam or Promotions." },
      cookies: [CODE_BROWSER_COOKIE],
    });
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it("refuses a wrong, expired, used, other-purpose or other-browser code", async () => {
    const email = address();
    const browser = new TestBrowser();
    const { body } = await askCode(browser, email);
    const code = await shopperCode(email);

    const wrong = await enterCode(browser, body.codeId, wrongCode(code));
    const unknown = await enterCode(browser, randomUUID(), code);
    const otherPurpose = await verifyCode({ codeId: body.codeId, code, purpose: "DELETE_ACCOUNT", browserToken: browser.cookies.get(CODE_BROWSER_COOKIE)! }).catch((e) => e);
    const stranger = new TestBrowser();
    const noCookie = await enterCode(stranger, body.codeId, code);
    stranger.cookies.set(CODE_BROWSER_COOKIE, newOpaqueToken());
    const otherBrowser = await enterCode(stranger, body.codeId, code);
    for (const refused of [wrong, unknown, noCookie, otherBrowser]) {
      expect(refused.status).toBe(401);
      expect(refused.body).toMatchObject(REJECTED);
      expect(refused.setCookies.some((line) => line.startsWith(`${ACCOUNT_COOKIE}=`))).toBe(false);
    }
    expect(otherPurpose).toMatchObject(REJECTED);
    // Only the wrong guess in the right browser counted.
    expect(await db().customerCode.findUniqueOrThrow({ where: { id: body.codeId } })).toMatchObject({ attempts: 1, consumedAt: null });

    expect((await enterCode(browser, body.codeId, code)).status).toBe(200);
    const used = await enterCode(browser, body.codeId, code);
    expect(used.status).toBe(401);
    expect(used.body).toMatchObject(REJECTED);

    const later = await askCode(browser, address("later"));
    const laterCode = await shopperCode((await db().customerCode.findUniqueOrThrow({ where: { id: later.body.codeId } })).email);
    advanceSeconds(601);
    const expired = await enterCode(browser, later.body.codeId, laterCode);
    expect(expired.status).toBe(401);
    expect(expired.body).toMatchObject(REJECTED);
    expect(await db().customerProfile.count()).toBe(1);
  });

  it("locks a code after 5 wrong attempts, also under 10 parallel guesses", async () => {
    const email = address();
    const browser = new TestBrowser();
    const { body } = await askCode(browser, email);
    const code = await shopperCode(email);
    const guesses = await Promise.all(Array.from({ length: 10 }, (_, i) => enterCode(browser, body.codeId, wrongCode(code, i + 1))));
    expect(guesses.map((r) => r.status)).toEqual(Array(10).fill(401));
    expect((await db().customerCode.findUniqueOrThrow({ where: { id: body.codeId } })).attempts).toBe(5);
    const right = await enterCode(browser, body.codeId, code);
    expect(right.status).toBe(401);
    expect(right.body).toMatchObject(REJECTED);
    expect(await db().customerProfile.count()).toBe(0);
  });

  it("lets the right code open one session when it is sent twice at once", async () => {
    const email = address();
    const browser = new TestBrowser();
    const { body } = await askCode(browser, email);
    const code = await shopperCode(email);
    const both = await Promise.all([enterCode(browser, body.codeId, code), enterCode(browser, body.codeId, code)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
    expect(await db().customerSession.count()).toBe(1);
  });

  it("tells a staff address to use another e-mail only after the right code", async () => {
    const staff = await staffIdentity("OPERATIONS");
    const browser = new TestBrowser();
    const { body } = await askCode(browser, staff.email);
    const code = await shopperCode(staff.email);
    expect((await enterCode(browser, body.codeId, wrongCode(code))).body).toMatchObject(REJECTED);
    const refused = await enterCode(browser, body.codeId, code);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: "FORBIDDEN", message: "This address belongs to a BeautyBOX staff account. Use another e-mail address to shop with an account." });
    expect(browser.cookies.has(ACCOUNT_COOKIE)).toBe(false);
    expect(await db().customerProfile.count()).toBe(0);
    expect(await db().customerSession.count()).toBe(0);
    // The proof is spent all the same.
    expect((await enterCode(browser, body.codeId, code)).status).toBe(401);
  });

  it("lets a seller have a shopper account too, with neither session standing in for the other", async () => {
    const seller = await signUp("Seller With Account");
    const { done, browser } = await signIn(seller.email);
    expect(done.status).toBe(200);
    expect((await browser.call(sessionRoute.DELETE, "DELETE", "/account/session")).status).toBe(204);
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: seller.aal1 })).status).toBe(200);
  });
});

describe("limits and checks before a code is sent", () => {
  it("limits codes to 3 per address and 60 per network address in 15 minutes", async () => {
    const email = address();
    for (let i = 0; i < 3; i++) expect((await askCode(new TestBrowser(), email)).status).toBe(202);
    const fourth = await askCode(new TestBrowser(), email.toUpperCase());
    expect(fourth.status).toBe(429);
    expect(Number(fourth.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await shopperMail(email)).toHaveLength(3);

    // The first and the last are real requests, so one request counts once.
    expect((await askCode(new TestBrowser("203.0.113.9"), address("n1"))).status).toBe(202);
    await useUp("customerCodeAddress", "ip:203.0.113.9", 58);
    expect((await askCode(new TestBrowser("203.0.113.9"), address("n10"))).status).toBe(202);
    expect((await askCode(new TestBrowser("203.0.113.9"), address("n11"))).status).toBe(429);
    expect((await askCode(new TestBrowser("203.0.113.10"), address("n12"))).status).toBe(202);
    startFreshRateLimitWindow(900);
    expect((await askCode(new TestBrowser(), email)).status).toBe(202);
  });

  it("makes one browser wait a minute for another code to the same address, and ends the earlier code", async () => {
    const email = address();
    const browser = new TestBrowser();
    const first = await askCode(browser, email);
    const firstCode = await shopperCode(email);
    const tooSoon = await askCode(browser, email);
    expect(tooSoon.status).toBe(429);
    advanceSeconds(61);
    const second = await askCode(browser, email);
    expect(second.status).toBe(202);
    expect((await enterCode(browser, first.body.codeId, firstCode)).body).toMatchObject(REJECTED);
    expect((await enterCode(browser, second.body.codeId, await shopperCode(email))).status).toBe(200);
  });

  it("stops guessing at one address after 15 tries in an hour, whatever browser they come from", async () => {
    const email = address();
    for (let round = 0; round < 3; round++) {
      const browser = new TestBrowser();
      const { body } = await askCode(browser, email);
      const code = await shopperCode(email);
      for (let i = 0; i < 5; i++) expect((await enterCode(browser, body.codeId, wrongCode(code, i + 1))).status).toBe(401);
    }
    advanceSeconds(900);
    const browser = new TestBrowser();
    const { body } = await askCode(browser, email);
    expect(body.codeId).toBeTruthy();
    expect((await enterCode(browser, body.codeId, await shopperCode(email))).status).toBe(429);
  });

  it("refuses a code request without a passed shopper_login security check", async () => {
    const email = address();
    expect((await askCode(new TestBrowser(), email, { turnstileToken: "forged" })).status).toBe(403);
    expect((await askCode(new TestBrowser(), email, { turnstileToken: undefined })).status).toBe(422);
    const verify = vi.fn(async () => false);
    setAdaptersForTests({ turnstile: { verify } });
    const browser = new TestBrowser();
    expect((await askCode(browser, email)).status).toBe(403);
    expect(verify).toHaveBeenCalledWith({ token: "test-pass", expectedAction: "shopper_login", remoteIp: browser.ip });
    setAdaptersForTests({});
    expect(await db().customerCode.count()).toBe(0);
    expect(await shopperMail(email)).toEqual([]);
  });

  it("refuses another site, a missing Idempotency-Key and unknown fields", async () => {
    const body = { email: address(), turnstileToken: "test-pass" };
    const post = (opts: object) => new TestBrowser().call(codesRoute.POST, "POST", "/account/codes", { body, ...opts });
    expect((await post({ origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ origin: null })).status).toBe(403);
    expect((await post({ key: null })).status).toBe(400);
    expect((await post({ body: { ...body, next: "https://evil.example" } })).status).toBe(422);
    expect((await post({ body: { ...body, email: "not an address" } })).status).toBe(422);
    const session = (opts: object) => new TestBrowser().call(sessionRoute.POST, "POST", "/account/session", { body: { codeId: randomUUID(), code: "123456" }, ...opts });
    expect((await session({ origin: "https://evil.example" })).status).toBe(403);
    expect((await session({ key: null })).status).toBe(400);
    expect(await db().customerCode.count()).toBe(0);
  });

  it("says when no code can be sent, and tells the shopper to look when the answer was lost", async () => {
    const failed = await askCode(new TestBrowser(), "fail@example.test");
    expect(failed.status).toBe(503);
    expect(failed.body).toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(failed.setCookies).toEqual([]);
    expect((await db().customerCode.findFirstOrThrow({ where: { email: "fail@example.test" } })).expiresAt.getTime()).toBeLessThanOrEqual(now().getTime());
    const lost = await askCode(new TestBrowser(), "unknown@example.test");
    expect(lost.status).toBe(202);
    expect(lost.body.message).toMatch(/^Check your inbox/);

    await setShopperAccountsForTests(true, false);
    const off = await askCode(new TestBrowser(), address());
    expect(off.status).toBe(503);
    expect(await db().customerCode.count()).toBe(2);
    expect(logged.join()).not.toMatch(/example\.test|\d{6}@/);
  });
});

describe("codes for other purposes", () => {
  const browserToken = newOpaqueToken();
  const proveAndConsume = async (codeId: string, code: string, purpose: CodePurpose, sessionId?: string) =>
    transaction(async (tx) => consumeCode(tx, await verifyCode({ codeId, code, purpose, browserToken, sessionId })));

  it("carries the account through and is spent in the caller's own transaction", async () => {
    const email = address();
    const { id: customerId } = await db().customerProfile.create({ data: { email } });
    const sessionId = randomUUID();
    const issued = await issueCode({ purpose: "DELETE_ACCOUNT", email, browserToken, customerId, sessionId });
    expect(issued.resendAfterSeconds).toBe(60);
    const proof = await verifyCode({ codeId: issued.codeId, code: await shopperCode(email), purpose: "DELETE_ACCOUNT", browserToken, sessionId });
    // A change that rolls back leaves the proof unspent.
    await expect(transaction(async (tx) => { await consumeCode(tx, proof); throw new Error("rolled back"); })).rejects.toThrow("rolled back");
    expect(await transaction((tx) => consumeCode(tx, proof))).toEqual({ email, customerId, orderId: null });
    await expectDomainError(transaction((tx) => consumeCode(tx, proof)), "UNAUTHORIZED");
    // Nothing a request could send is a proof.
    await expectDomainError(transaction((tx) => consumeCode(tx, { id: issued.codeId } as never)), "UNAUTHORIZED");
  });

  it("answers a claim request the same whether or not anything was sent, and a silent code never verifies", async () => {
    const own = address("own");
    const { id: customerId } = await db().customerProfile.create({ data: { email: own } });
    const sessionId = randomUUID();
    const silent = await issueSilentCode({ purpose: "CLAIM_ORDER", email: own, browserToken, customerId, sessionId });
    expect(Object.keys(silent).sort()).toEqual(["codeId", "expiresAt", "resendAfterSeconds"]);
    expect(await shopperMail(own)).toEqual([]);
    await expectDomainError(proveAndConsume(silent.codeId, "123456", "CLAIM_ORDER", sessionId), "UNAUTHORIZED");
    // A failed delivery to the order's own address would reveal that the order was found.
    advanceSeconds(61);
    const undeliverable = await issueCode({ purpose: "CLAIM_ORDER", email: "fail@example.test", browserToken, customerId, sessionId });
    expect(Object.keys(undeliverable).sort()).toEqual(Object.keys(silent).sort());
    // The wait and the limit follow the asking account, never the address behind the order.
    await expectDomainError(issueCode({ purpose: "CLAIM_ORDER", email: address(), browserToken, customerId, sessionId }), "RATE_LIMITED");
  });
});

describe("the shopper session", () => {
  it("ends on sign-out, on expiry and when the account is deleted, and never signs anyone in while the switch is off", async () => {
    const { browser } = await signIn(address());
    const token = browser.cookies.get(ACCOUNT_COOKIE)!;
    const customer = (await resolveCustomer(token))!;
    expect(customer).toMatchObject({ displayName: null });
    for (const bad of [null, undefined, "", "short", "x".repeat(200), newOpaqueToken()]) expect(await resolveCustomer(bad)).toBeNull();
    await setShopperAccountsForTests(false);
    expect(await resolveCustomer(token)).toBeNull();
    await setShopperAccountsForTests(true);

    const out = await browser.call(sessionRoute.DELETE, "DELETE", "/account/session");
    expect(out.status).toBe(204);
    expect(out.headers.get("cache-control")).toMatch(/^private, no-store/);
    expect(browser.cookies.has(ACCOUNT_COOKIE)).toBe(false);
    expect(await resolveCustomer(token)).toBeNull();
    // Signing out twice is not an error, and a signed-out browser hears nobody.
    expect((await browser.call(sessionRoute.DELETE, "DELETE", "/account/session")).status).toBe(204);
    expect((await whoAmI(browser)).body).toEqual({ customer: null });

    const again = await transaction((tx) => openCustomerSession(tx, customer.customerId, "EMAIL_CODE"));
    expect(await resolveCustomer(again.token)).toMatchObject({ customerId: customer.customerId });
    advanceSeconds(30 * 86_400);
    expect(await resolveCustomer(again.token)).toBeNull();

    const last = await transaction((tx) => openCustomerSession(tx, customer.customerId, "EMAIL_CODE"));
    await db().customerProfile.update({ where: { id: customer.customerId }, data: { email: null, deletedAt: now() } });
    expect(await resolveCustomer(last.token)).toBeNull();
    expect(await transaction((tx) => lockCustomer(tx, customer.customerId))).toBeNull();
  });

  it("ends every session of one account, or only the one named, and leaves other accounts alone", async () => {
    const [one, two] = await Promise.all([address(), address()].map((email) => db().customerProfile.create({ data: { email } })));
    const open = (id: string) => transaction((tx) => openCustomerSession(tx, id, "EMAIL_CODE"));
    const [a, b, c, other] = [await open(one!.id), await open(one!.id), await open(one!.id), await open(two!.id)];
    const named = (await resolveCustomer(a.token))!.sessionId;
    const foreign = (await resolveCustomer(other.token))!.sessionId;
    expect(await transaction((tx) => endCustomerSessions(tx, one!.id, { sessionId: foreign }))).toBe(0);
    expect(await transaction((tx) => endCustomerSessions(tx, one!.id, { sessionId: named }))).toBe(1);
    expect(await resolveCustomer(b.token)).not.toBeNull();
    expect(await transaction((tx) => endCustomerSessions(tx, one!.id))).toBe(2);
    expect(await resolveCustomer(c.token)).toBeNull();
    expect(await resolveCustomer(other.token)).not.toBeNull();
  });

  it("starts a new session on every sign-in and ends the one the browser held", async () => {
    const { browser } = await signIn(address());
    const before = browser.cookies.get(ACCOUNT_COOKIE)!;
    advanceSeconds(61);
    expect((await signIn(address(), browser)).done.status).toBe(200);
    expect(browser.cookies.get(ACCOUNT_COOKIE)).not.toBe(before);
    expect(await resolveCustomer(before)).toBeNull();
    // A planted value is never adopted.
    const planted = newOpaqueToken();
    const victim = new TestBrowser();
    victim.cookies.set(ACCOUNT_COOKIE, planted);
    expect((await signIn(address(), victim)).done.status).toBe(200);
    expect(victim.cookies.get(ACCOUNT_COOKIE)).not.toBe(planted);
    expect(await resolveCustomer(planted)).toBeNull();
  });

  it("lets a shopper sign out although the shared network used up its requests", async () => {
    const { browser } = await signIn(address());
    const token = browser.cookies.get(ACCOUNT_COOKIE)!;
    for (let i = 0; i <= LIMITS.account.limit; i++) await rateLimit("account", "ip:" + browser.ip).catch(() => null);
    expect((await browser.call(sessionRoute.DELETE, "DELETE", "/account/session")).status).toBe(204);
    expect(await resolveCustomer(token)).toBeNull();
  });

  it("gives requireCustomer's callers the shopper, 401 SESSION_ENDED for a guest and 404 while the switch is off", async () => {
    const { browser } = await signIn(address());
    const request = (token?: string) =>
      new NextRequest(`${process.env.APP_ORIGIN}/api/v1/account/session`, { headers: token ? { cookie: `${ACCOUNT_COOKIE}=${token}` } : {} });
    const token = browser.cookies.get(ACCOUNT_COOKIE)!;
    expect(await requireCustomer(request(token))).toEqual(await resolveCustomer(token));
    for (const guest of [undefined, newOpaqueToken()]) {
      expect(await expectDomainError(requireCustomer(request(guest)), "UNAUTHORIZED")).toMatchObject({ httpStatus: 401, reason: "SESSION_ENDED" });
    }
    await setShopperAccountsForTests(false);
    for (const anyone of [undefined, token]) expect(await expectDomainError(requireCustomer(request(anyone)), "NOT_FOUND")).toMatchObject({ httpStatus: 404 });
  });

  it("never accepts bb_account on /vendor or /staff APIs", async () => {
    const seller = await signUp("Also A Shopper");
    const { browser } = await signIn(seller.email);
    expect(browser.cookies.has(ACCOUNT_COOKIE)).toBe(true);
    for (const [handler, url] of [[onboardingRoute.GET, "/vendor/onboarding"], [ordersRoute.GET, "/vendor/orders"], [staffMe.GET, "/staff/me"]] as const) {
      expect((await browser.call(handler, "GET", url)).status, url).toBe(401);
    }
  });

  it("still refuses a Supabase otp session on /vendor", async () => {
    const seller = await signUp("Otp Seller");
    const refused = await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: `${seller.authUserId}:aal1:otp:email` });
    expect([401, 403]).toContain(refused.status);
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: seller.aal1 })).status).toBe(200);
  });

  it("deletes codes a day after they expire and sessions 30 days after they end", async () => {
    const { browser } = await signIn(address());
    await signIn(address());
    await browser.call(sessionRoute.DELETE, "DELETE", "/account/session");
    expect(await runCustomerHousekeeping()).toEqual({ customerCodesDeleted: 0, customerSessionsDeleted: 0 });
    advanceSeconds(86_400 + 601);
    expect(await runCustomerHousekeeping()).toEqual({ customerCodesDeleted: 2, customerSessionsDeleted: 0 });
    advanceSeconds(29 * 86_400);
    expect(await runCustomerHousekeeping()).toEqual({ customerCodesDeleted: 0, customerSessionsDeleted: 1 });
    advanceSeconds(30 * 86_400);
    expect(await runCustomerHousekeeping()).toEqual({ customerCodesDeleted: 0, customerSessionsDeleted: 1 });
    expect(await db().customerProfile.count()).toBe(2);
  });

  it("deletes at most 500 codes and 500 sessions in one run, and never a live session", async () => {
    const { browser } = await signIn(address());
    const { customerId } = (await resolveCustomer(browser.cookies.get(ACCOUNT_COOKIE)!))!;
    await ownerQuery(
      `INSERT INTO commerce.customer_sessions (customer_id, token_hash, method, expires_at, revoked_at)
       SELECT $1, 'old-' || i, 'EMAIL_CODE', $2::timestamptz + CASE WHEN i % 2 = 0 THEN interval '0' ELSE interval '90 days' END,
              CASE WHEN i % 2 = 0 THEN NULL ELSE $2::timestamptz END FROM generate_series(1, 1100) i`,
      [customerId, new Date(now().getTime() - 31 * 86_400_000)],
    );
    await ownerQuery(
      `INSERT INTO commerce.customer_codes (purpose, email, browser_hash, code_mac, expires_at)
       SELECT 'SIGN_IN', 'old@example.test', 'b', 'm', $1 FROM generate_series(1, 700)`,
      [new Date(now().getTime() - 2 * 86_400_000)],
    );
    expect(await runCustomerHousekeeping()).toEqual({ customerCodesDeleted: 500, customerSessionsDeleted: 500 });
    expect(await runCustomerHousekeeping()).toEqual({ customerCodesDeleted: 200, customerSessionsDeleted: 500 });
    expect(await runCustomerHousekeeping()).toEqual({ customerCodesDeleted: 0, customerSessionsDeleted: 100 });
    expect(await db().customerSession.count()).toBe(1);
    expect(await resolveCustomer(browser.cookies.get(ACCOUNT_COOKIE)!)).toMatchObject({ customerId });
  });
});

describe("continuing with Google", () => {
  type Google = { email: string; subject?: string; verified?: boolean; name?: string; session?: string; attempt?: string; code?: string | null; query?: string };

  async function intent(browser: TestBrowser) {
    const result = await browser.call(intentRoute.POST, "POST", "/account/google/intent", { body: { turnstileToken: "test-pass" } });
    return { ...result, attempt: result.body?.attempt as string };
  }
  async function returnFromGoogle(browser: TestBrowser, opts: Google) {
    const code = opts.code === undefined ? TEST_OAUTH_CODE : opts.code;
    const query = [`attempt=${opts.attempt ?? ""}`, code === null ? null : `code=${encodeURIComponent(code)}`, opts.query].filter(Boolean).join("&");
    const result = await browser.call(callbackRoute.GET, "GET", `/login/google/callback?${query}`, {
      origin: null,
      headers: {
        "x-test-vendor": opts.session ?? `${randomUUID()}:aal1:oauth:google`,
        "x-test-vendor-google-email": opts.email,
        "x-test-vendor-google-subject": opts.subject ?? `google-${opts.email}`,
        ...(opts.verified === false ? { "x-test-vendor-google-verified": "false" } : {}),
        ...(opts.name ? { "x-test-vendor-google-name": opts.name } : {}),
      },
    });
    return { ...result, location: result.headers.get("location")?.replace(process.env.APP_ORIGIN!, "") ?? null };
  }
  async function continueWithGoogle(browser: TestBrowser, opts: Google) {
    const { attempt } = await intent(browser);
    return returnFromGoogle(browser, { attempt, ...opts });
  }
  const connect = (browser: TestBrowser) =>
    browser.call(codesRoute.POST, "POST", "/account/codes", { body: { purpose: "CONNECT_GOOGLE", turnstileToken: "test-pass" } });

  beforeEach(() => google("on"));

  it("opens an account for a new, verified Google address and finds it again by the Google account", async () => {
    const [email, authUserId] = [address("google"), randomUUID()];
    const browser = new TestBrowser();
    const done = await continueWithGoogle(browser, { email: email.toUpperCase(), subject: "sub-1", name: "  Amina  Shopper ", session: `${authUserId}:aal1:oauth:google` });
    expect(done.status).toBe(303);
    expect(done.location).toBe("/account");
    expect(done.headers.get("cache-control")).toMatch(/^private, no-store/);
    expect(await db().customerProfile.findFirstOrThrow()).toMatchObject({ email, googleSubject: "sub-1", supabaseUserId: authUserId, displayName: "Amina Shopper" });
    expect((await whoAmI(browser)).body).toEqual({ customer: { email, displayName: "Amina Shopper" } });
    expect(await db().customerSession.findFirstOrThrow()).toMatchObject({ method: "GOOGLE" });
    // The same Google account with a new address stays the same shopper account.
    const later = new TestBrowser();
    expect((await continueWithGoogle(later, { email: address("renamed"), subject: "sub-1" })).location).toBe("/account");
    expect(await db().customerProfile.count()).toBe(1);
  });

  it("closes the previous account's orders in this browser when Google signs somebody else in", async () => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, [{ variantId: shop.cleanser.id, quantity: 1 }]);
    const { customer } = await account(browser);
    await db().orderClaim.create({ data: { orderId: order.id, customerId: customer.customerId, proof: "GUEST_SESSION" } });
    const open = () => browser.call(orderRoute.GET, "GET", `/orders/${order.id}`, { params: { orderId: order.id } });
    expect((await open()).status).toBe(200);
    expect((await continueWithGoogle(browser, { email: address("google") })).location).toBe("/account");
    expect((await open()).status).toBe(404);
    expect(await db().orderClaim.findFirstOrThrow()).toMatchObject({ customerId: customer.customerId, revokedAt: null });
  });

  it.each(["Google", "the connect code"])("closes them too when %s signs somebody else in after the session ended elsewhere", async (way) => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, [{ variantId: shop.cleanser.id, quantity: 1 }]);
    const { customer } = await account(browser);
    await db().orderClaim.create({ data: { orderId: order.id, customerId: customer.customerId, proof: "GUEST_SESSION" } });
    await transaction((tx) => endCustomerSessions(tx, customer.customerId));
    const open = () => browser.call(orderRoute.GET, "GET", `/orders/${order.id}`, { params: { orderId: order.id } });
    expect((await open()).status).toBe(200);
    const email = address("google");
    if (way === "Google") {
      expect((await continueWithGoogle(browser, { email })).location).toBe("/account");
    } else {
      await signIn(email);
      expect((await continueWithGoogle(browser, { email })).location).toBe("/login?connect=google");
      // Nobody has signed in yet.
      expect((await open()).status).toBe(200);
      const sent = await connect(browser);
      expect((await enterCode(browser, sent.body.codeId, await shopperCode(email), { purpose: "CONNECT_GOOGLE" })).status).toBe(200);
    }
    expect((await open()).status).toBe(404);
    expect((await whoAmI(browser)).body.customer).toMatchObject({ email });
  });

  it("asks for one code before connecting Google to an existing address", async () => {
    const email = address();
    await signIn(email);
    const authUserId = randomUUID();
    const browser = new TestBrowser();
    const asked = await continueWithGoogle(browser, { email, subject: "sub-2", session: `${authUserId}:aal1:oauth:google` });
    expect(asked.location).toBe("/login?connect=google");
    expect(browser.cookies.has(ACCOUNT_COOKIE)).toBe(false);
    expect(browser.cookies.has(GOOGLE_CONNECT_COOKIE)).toBe(true);
    expect(browser.cookies.get(GOOGLE_CONNECT_COOKIE)).not.toContain("sub-2");
    expect(await db().customerProfile.findFirstOrThrow()).toMatchObject({ googleSubject: null, supabaseUserId: null });

    const sent = await connect(browser);
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    const code = await shopperCode(email);
    // Not a sign-in code, and useless in a browser that did not come from Google.
    expect((await enterCode(browser, sent.body.codeId, code)).body).toMatchObject(REJECTED);
    const copied = new TestBrowser();
    copied.cookies.set(CODE_BROWSER_COOKIE, browser.cookies.get(CODE_BROWSER_COOKIE)!);
    expect((await enterCode(copied, sent.body.codeId, code, { purpose: "CONNECT_GOOGLE" })).body).toMatchObject(REJECTED);
    expect((await enterCode(browser, sent.body.codeId, wrongCode(code), { purpose: "CONNECT_GOOGLE" })).body).toMatchObject(REJECTED);
    expect((await db().customerProfile.findFirstOrThrow()).googleSubject).toBeNull();

    const done = await enterCode(browser, sent.body.codeId, code, { purpose: "CONNECT_GOOGLE" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await db().customerProfile.findFirstOrThrow()).toMatchObject({ email, googleSubject: "sub-2", supabaseUserId: authUserId });
    expect(browser.cookies.has(GOOGLE_CONNECT_COOKIE)).toBe(false);
    expect(await db().auditEvent.count({ where: { action: "CUSTOMER_GOOGLE_CONNECTED" } })).toBe(1);
    // From now on Google alone is enough.
    expect((await continueWithGoogle(new TestBrowser(), { email, subject: "sub-2" })).location).toBe("/account");
  });

  it("refuses a connect code without a Google return in this browser, or with a changed one", async () => {
    const browser = new TestBrowser();
    expect((await connect(browser)).body).toMatchObject(REJECTED);
    browser.cookies.set(GOOGLE_CONNECT_COOKIE, "v1.a.b.c");
    expect((await connect(browser)).body).toMatchObject(REJECTED);
    const email = address();
    await signIn(email);
    await continueWithGoogle(browser, { email });
    advanceSeconds(601);
    expect((await connect(browser)).body).toMatchObject(REJECTED);
    expect(await db().customerCode.count({ where: { purpose: "CONNECT_GOOGLE" } })).toBe(0);
  });

  it("discards the Supabase session after a Google sign-in", async () => {
    const discarded = vi.fn();
    const seen: string[][] = [];
    const exchange = TestVendorOAuthExchanger.prototype.exchange;
    vi.spyOn(TestVendorOAuthExchanger.prototype, "exchange").mockImplementation(async function (this: TestVendorOAuthExchanger, code, input) {
      seen.push(input.cookies.getAll().map((cookie) => cookie.name));
      input.cookies.setAll?.([
        { name: "sb-ref-auth-token.0", value: "new-session", options: { path: "/" } },
        { name: "sb-ref-auth-token-code-verifier", value: "", options: { path: "/", maxAge: 0 } },
      ]);
      const session = await exchange.call(this, code, input);
      return session && { ...session, discard: async () => { discarded(); await session.discard(); } };
    });
    const signedIn = address();
    const existing = address("existing");
    await signIn(existing);
    const staff = await staffIdentity("SUPPORT");
    for (const [email, location] of [[signedIn, "/account"], [existing, "/login?connect=google"], [staff.email, "/login?error=staff-address"]] as const) {
      const browser = new TestBrowser();
      // A seller is signed in in the same browser: that session is neither read, replaced nor ended.
      browser.cookies.set(TEST_VENDOR_COOKIE, "seller-session");
      browser.cookies.set("sb-ref-auth-token.0", "seller-session");
      browser.cookies.set("sb-ref-auth-token-code-verifier", "verifier");
      discarded.mockClear();
      const done = await continueWithGoogle(browser, { email });
      expect(done.location).toBe(location);
      expect(discarded).toHaveBeenCalledTimes(1);
      expect(seen.at(-1)).toEqual(["sb-ref-auth-token-code-verifier"]);
      expect(browser.cookies.get(TEST_VENDOR_COOKIE)).toBe("seller-session");
      expect(browser.cookies.get("sb-ref-auth-token.0")).toBe("seller-session");
      expect(browser.cookies.has("sb-ref-auth-token-code-verifier")).toBe(false);
      expect(done.setCookies.join()).not.toMatch(/new-session|bb_test_vendor|auth-token\.0/);
    }
  });

  it("refuses an unverified address, another provider, a used intent and a seller's intent, and leads only to fixed paths", async () => {
    const email = address();
    const refusals: [Partial<Google>, string][] = [
      [{ verified: false }, "/login?error=not-allowed"],
      [{ session: `${randomUUID()}:aal1:otp:email` }, "/login?error=not-allowed"],
      [{ session: `${randomUUID()}:aal1:oauth:github` }, "/login?error=not-allowed"],
      [{ code: "forged" }, "/login?error=not-allowed"],
      [{ attempt: "other" }, "/login?error=restart"],
      [{ code: null, query: "error=access_denied" }, "/login?error=cancelled"],
      [{ code: null, query: "error=server_error&error_description=secret-text" }, "/login?error=unavailable"],
    ];
    for (const [over, location] of refusals) {
      const browser = new TestBrowser();
      expect((await continueWithGoogle(browser, { email, ...over })).location, JSON.stringify(over)).toBe(location);
      expect(browser.cookies.has(ACCOUNT_COOKIE)).toBe(false);
    }
    const browser = new TestBrowser();
    const { attempt } = await intent(browser);
    const first = await returnFromGoogle(browser, { email, attempt, query: "next=https://evil.example&redirect_to=//evil.example" });
    expect(first.location).toBe("/account");
    expect(first.headers.get("location")).toBe(`${process.env.APP_ORIGIN}/account`);
    expect((await returnFromGoogle(browser, { email, attempt })).location).toBe("/login?error=restart");

    const seller = issueVendorOAuthIntent("signin");
    const mixed = new TestBrowser();
    mixed.cookies.set(SHOPPER_OAUTH_INTENT_COOKIE, seller);
    expect((await returnFromGoogle(mixed, { email, attempt: seller.split(".")[3] })).location).toBe("/login?error=restart");
    expect(logged.join()).not.toMatch(/secret-text|example\.test/);
  });

  it("needs the security check and the Google switch", async () => {
    const forged = await new TestBrowser().call(intentRoute.POST, "POST", "/account/google/intent", { body: { turnstileToken: "forged" } });
    expect(forged.status).toBe(403);
    expect(forged.setCookies).toEqual([]);
    const ready = await intent(new TestBrowser());
    expect(ready.status).toBe(200);
    expect(ready.setCookies.join()).toMatch(/Path=\/login\/google;.*HttpOnly.*SameSite=lax/i);
    google("off");
    expect((await intent(new TestBrowser())).status).toBe(404);
    expect((await returnFromGoogle(new TestBrowser(), { email: address() })).status).toBe(404);
  });

  it("never replaces another Google account that is already connected", async () => {
    const [email, authUserId] = [address(), randomUUID()];
    await db().customerProfile.create({ data: { email, googleSubject: "sub-first", supabaseUserId: authUserId } });
    const browser = new TestBrowser();
    expect((await continueWithGoogle(browser, { email, subject: "sub-other" })).location).toBe("/login?connect=google");
    const sent = await connect(browser);
    const refused = await enterCode(browser, sent.body.codeId, await shopperCode(email), { purpose: "CONNECT_GOOGLE" });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(browser.cookies.has(ACCOUNT_COOKIE)).toBe(false);
    expect(await db().customerProfile.findFirstOrThrow()).toMatchObject({ googleSubject: "sub-first", supabaseUserId: authUserId });
  });

  it("limits returns from Google by network address, before anything is exchanged", async () => {
    const exchange = vi.spyOn(TestVendorOAuthExchanger.prototype, "exchange");
    const browser = new TestBrowser();
    const { attempt } = await intent(browser);
    for (let i = 0; i < LIMITS.account.limit; i++) await rateLimit("account", "ip:" + browser.ip).catch(() => null);
    const refused = await returnFromGoogle(browser, { email: address(), attempt });
    expect(refused.status).toBe(303);
    expect(refused.location).toBe("/login?error=unavailable");
    expect(exchange).not.toHaveBeenCalled();
    expect(await db().customerProfile.count()).toBe(0);
  });

  it("does not open an account on a sign-in identity that is waiting to be deleted", async () => {
    const [email, authUserId] = [address(), randomUUID()];
    await db().identityDeletionReservation.create({ data: { supabaseUserId: authUserId, emailHash: identityEmailHash(email) } });
    expect((await continueWithGoogle(new TestBrowser(), { email, session: `${authUserId}:aal1:oauth:google` })).location).toBe("/login?error=unavailable");
    expect(await db().customerProfile.count()).toBe(0);
    // The address itself is free: an e-mailed code opens a new account without that identity.
    expect((await signIn(email)).done.status).toBe(200);
  });
});

describe("staff, sellers and shoppers stay apart", () => {
  const PENDING = "This address is still being removed from an earlier account. Try again later.";
  const grant = (email: string, authUserId = randomUUID()) =>
    grantStaffMembership({ authUserId, email, displayName: "New Staff", role: "SUPPORT", reason: "Synthetic grant" });

  it("refuses a staff grant for an active shopper's e-mail, and a seller or staff grant for a PENDING deletion reservation", async () => {
    const email = address();
    await signIn(email);
    await expectDomainError(grant(email.toUpperCase()), "ACTION_NOT_ALLOWED");
    const linked = randomUUID();
    await db().customerProfile.create({ data: { email: address(), googleSubject: "g", supabaseUserId: linked } });
    await expectDomainError(grant(address(), linked), "ACTION_NOT_ALLOWED");

    // Switching a former staff member on again follows the same rule.
    const admin = await staffIdentity("ADMIN");
    const former = await db().staffMember.create({ data: { authUserId: randomUUID(), email: address(), displayName: "Former", role: "SUPPORT", isActive: false } });
    const reactivate = (expectedVersion: number) =>
      setStaffRole(admin, former.id, { expectedVersion, role: "SUPPORT", isActive: true, reason: "Back at work" }, key(), null);
    const shopper = await db().customerProfile.create({ data: { email: former.email } });
    await expectDomainError(reactivate(1), "ACTION_NOT_ALLOWED");
    await db().customerProfile.update({ where: { id: shopper.id }, data: { email: null, deletedAt: now() } });

    const [leaving, leavingUser] = [address("leaving"), randomUUID()];
    const reservation = await db().identityDeletionReservation.create({ data: { supabaseUserId: leavingUser, emailHash: identityEmailHash(leaving) } });
    const seller = (over: { email?: string; authUserId?: string }) =>
      registerGoogleVendorAccount({ authUserId: over.authUserId ?? randomUUID(), email: over.email ?? address(), displayName: "New Shop", provenAt: now() }, { requestId: null });
    // Staff read the reason; a person signing up as a seller hears only the general refusal.
    const GENERAL = "This account cannot be registered as a vendor.";
    for (const [attempt, message] of [
      [() => grant(leaving.toUpperCase()), PENDING], [() => grant(address(), leavingUser), PENDING],
      [() => seller({ email: leaving }), GENERAL], [() => seller({ authUserId: leavingUser }), GENERAL],
    ] as const) {
      expect(await expectDomainError(attempt(), "ACTION_NOT_ALLOWED")).toMatchObject({ message });
    }
    await db().identityDeletionReservation.update({ where: { id: reservation.id }, data: { supabaseUserId: null, state: "DONE" } });
    expect(await seller({ email: leaving, authUserId: leavingUser })).toBeTruthy();
    expect((await grant(address())).role).toBe("SUPPORT");
    expect((await reactivate(1)).isActive).toBe(true);
  });

  it("does not take an underscore or a percent sign in an address for a wildcard", async () => {
    const tail = `${randomUUID().slice(0, 8)}@example.test`;
    await grant(`acb-${tail}`);
    expect((await signIn(`a_b-${tail}`)).done.status).toBe(200);
    // The code form refuses a percent sign; Google could still send one.
    for (const [email, isStaff] of [[`a%-${tail}`, false], [`ACB-${tail}`, true]] as const) {
      expect(await transaction((tx) => isStaffIdentity(tx, { email }))).toBe(isStaff);
    }
    const seller = (email: string) => registerGoogleVendorAccount({ authUserId: randomUUID(), email, displayName: "New Shop", provenAt: now() }, { requestId: null });
    expect(await seller(`a_b-${tail}`)).toBeTruthy();
    // The address itself still counts, in any case, also when the stored one has capitals.
    await expectDomainError(seller(`ACB-${tail}`), "ACTION_NOT_ALLOWED");
    await expectDomainError(grant(`A_B-${tail}`), "ACTION_NOT_ALLOWED");
    await db().staffMember.create({ data: { authUserId: randomUUID(), email: `Old_Staff-${tail}`, displayName: "Old", role: "SUPPORT" } });
    await expectDomainError(seller(`old_staff-${tail}`), "ACTION_NOT_ALLOWED");
    expect((await signIn(`old_staff-${tail}`)).done.status).toBe(403);
  });

  it("never lets a staff grant and a first shopper sign-in both succeed for one address", async () => {
    for (let round = 0; round < 5; round++) {
      const email = address(`race${round}`);
      const browser = new TestBrowser();
      const { body } = await askCode(browser, email);
      const code = await shopperCode(email);
      const [granted, signedIn] = await Promise.all([grant(email).then(() => true, () => false), enterCode(browser, body.codeId, code)]);
      expect([granted, signedIn.status === 200].filter(Boolean)).toHaveLength(1);
      expect(signedIn.status).toBe(granted ? 403 : 200);
    }
  });
});

describe("the shopperAccountsEnabled switch", () => {
  it("answers 404 on every account route while shopperAccountsEnabled is off", async () => {
    google("on");
    const signedIn = (await signIn(address())).browser;
    await setShopperAccountsForTests(false);
    const root = path.resolve("src/app/api/v1/account");
    const files = (fs.readdirSync(root, { recursive: true }) as string[]).filter((file) => path.basename(file) === "route.ts");
    expect(files.length).toBeGreaterThanOrEqual(3);
    let checked = 0;
    for (const file of files) {
      const handlers = (await import(/* @vite-ignore */ path.join(root, file))) as Record<string, unknown>;
      const segments = path.dirname(file).split(path.sep);
      const params = Object.fromEntries(segments.filter((s) => s.startsWith("[")).map((s) => [s.slice(1, -1), randomUUID()]));
      const url = `/account/${segments.map((s) => (s.startsWith("[") ? params[s.slice(1, -1)] : s)).join("/")}`;
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        if (!handlers[method]) continue;
        checked++;
        for (const browser of [signedIn, new TestBrowser()]) {
          const answer = await browser.call(handlers[method], method, url, { params, body: method === "GET" ? undefined : {} });
          expect(answer.status, `${method} ${url}`).toBe(404);
          expect(answer.setCookies, `${method} ${url}`).toEqual([]);
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(5);
    expect((await signedIn.call(callbackRoute.GET, "GET", "/login/google/callback?code=x&attempt=y")).status).toBe(404);
    expect(await ownerQuery("SELECT 1 FROM commerce.customer_codes WHERE purpose <> 'SIGN_IN'")).toMatchObject({ rowCount: 0 });
  });

  it("is kept when a save leaves it out, and is refused on a hosted shop without real e-mail and Cloudflare", async () => {
    await setShopperAccountsForTests(false);
    const admin = await staffIdentity("ADMIN");
    const staff = `${admin.authUserId}:aal2`;
    const save = async (change: Record<string, unknown>, leaveOut = false) => {
      const { version, publicationBlocks: _p, shopperAccountsEnabled, ...rest } = (await call(staffSettings.GET, "GET", "/staff/settings", { staff })).body;
      const settings = { ...rest, ...(leaveOut ? {} : { shopperAccountsEnabled }), ...change };
      return call(staffSettings.PUT, "PUT", "/staff/settings", { staff, body: { expectedVersion: version, settings, reason: "Shopper accounts" } });
    };
    expect((await save({}, true)).body.shopperAccountsEnabled).toBe(false);
    expect((await save({ shopperAccountsEnabled: true })).body.shopperAccountsEnabled).toBe(true);
    expect((await save({}, true)).body.shopperAccountsEnabled).toBe(true);
    expect((await save({ shopperAccountsEnabled: "yes" })).status).toBe(422);
    expect((await save({ shopperAccountsEnabled: false })).body.shopperAccountsEnabled).toBe(false);

    await ownerQuery("UPDATE commerce.deployment_profile SET environment = 'PRODUCTION', demo_data_allowed = false");
    const hosted = { checkoutEnabled: false, livePaymentsEnabled: false };
    const refused = async (change: Record<string, unknown> = {}) => {
      const result = await save({ ...hosted, shopperAccountsEnabled: true, ...change });
      expect(result.status).toBe(422);
      return (result.body.fieldErrors as { field: string; message: string }[]).filter((e) => e.field === "settings.shopperAccountsEnabled").map((e) => e.message);
    };
    const [EMAIL, CHECK] = ["Shopper accounts need customer e-mail to be on.", "Shopper accounts need the Cloudflare security check."];
    expect(await refused()).toEqual([EMAIL, CHECK]);
    setAdaptersForTests({ email: { provider: "RESEND", sendTransactional: async () => ({ kind: "ACCEPTED", providerMessageId: null }) } });
    expect(await refused()).toEqual([CHECK]);
    vi.stubEnv("TURNSTILE_PROVIDER", "cloudflare");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "test-only");
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "public");
    resetServerEnvForTests();
    expect(await refused({ notificationsEnabled: false })).toEqual([EMAIL]);
    expect((await save({ ...hosted, shopperAccountsEnabled: true })).body.shopperAccountsEnabled).toBe(true);
  });
});
