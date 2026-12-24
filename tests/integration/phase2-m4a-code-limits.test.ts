import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import type { EmailMessage, EmailSendResult } from "@/adapters/email/types";
import { issueCode, issueSilentCode, verifyCode, type IssuedCode } from "@/modules/customers/codes";
import { limitAddress } from "@/modules/customers/limit-keys";
import { newOpaqueToken } from "@/server/crypto";
import { db } from "@/server/db";
import { KNOWN_BROWSER_COOKIE } from "@/server/http/customer";
import { LIMITS } from "@/server/http/rate-limit";
import { advanceSeconds, expectDomainError, resetDatabase, seedShop, startFreshRateLimitWindow } from "./harness";
import { askCode, enterCode, setShopperAccountsForTests, shopperAddress as address, shopperCode, shopperMail, signIn, TestBrowser, useUp, wrongCode } from "./customer-helpers";

// Phase 2 M4a Task 1, DR-199: who a limit on shopper codes counts against, and when a claim code is sent.

// `after` works only inside a Next.js request. `scope.on` stands in for one and keeps the work for later.
const scope = vi.hoisted(() => ({ on: false, tasks: [] as (() => Promise<unknown>)[] }));
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: (task: () => Promise<unknown>) => (scope.on ? void scope.tasks.push(task) : actual.after(task)),
  };
});
const logged = vi.hoisted(() => [] as { event: string; fields: Record<string, unknown> }[]);
vi.mock("@/server/log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/log")>();
  return { ...actual, logEvent: (_level: string, event: string, fields: Record<string, unknown> = {}) => void logged.push({ event, fields }) };
});

beforeEach(async () => {
  logged.length = 0;
  scope.on = false;
  scope.tasks.length = 0;
  await resetDatabase();
  setAdaptersForTests({ email: new FakeEmailAdapter() });
  await seedShop();
  startFreshRateLimitWindow(3600);
  await setShopperAccountsForTests(true);
});
afterEach(() => setAdaptersForTests({}));

const customer = async (email = address()) => (await db().customerProfile.create({ data: { email } })).id;

/** A stranger spends everything an address allows: 3 codes, 15 wrong guesses. */
async function exhaust(email: string) {
  for (let i = 0; i < 3; i++) {
    const browser = new TestBrowser();
    const { body } = await askCode(browser, email);
    const code = await shopperCode(email);
    for (let n = 1; n <= 5; n++) expect((await enterCode(browser, body.codeId, wrongCode(code, n))).status).toBe(401);
  }
  expect((await askCode(new TestBrowser(), email)).status).toBe(429);
}

describe("a claim code is sent after the answer", () => {
  it("answers before the e-mail settles, for a matched and an unmatched order alike", async () => {
    let settle!: (result: EmailSendResult) => void;
    const sendTransactional = vi.fn((_: EmailMessage) => new Promise<EmailSendResult>((resolve) => { settle = resolve; }));
    setAdaptersForTests({ email: { provider: "FAKE", sendTransactional } });
    scope.on = true;
    const answers: IssuedCode[] = [];
    for (const issue of [issueCode, issueSilentCode]) {
      answers.push(await issue({ purpose: "CLAIM_ORDER", email: address(), browserToken: newOpaqueToken(), customerId: await customer(), sessionId: randomUUID() }));
    }
    expect(sendTransactional).not.toHaveBeenCalled();
    expect(Object.keys(answers[0]!).sort()).toEqual(Object.keys(answers[1]!).sort());
    // Only the matched order has something to send, and it is sent once the answer is out.
    expect(scope.tasks).toHaveLength(1);
    const sending = scope.tasks[0]!();
    expect(sendTransactional).toHaveBeenCalledTimes(1);
    settle({ kind: "FAILED", code: "REFUSED" });
    await sending;
    expect(logged).toEqual([{ event: "customer_code_not_confirmed", fields: { codeId: answers[0]!.codeId, purpose: "CLAIM_ORDER", outcome: "FAILED" } }]);
  });

  it("sends before returning when there is no request to answer, and sign-in codes always", async () => {
    const claimed = address("order");
    await issueCode({ purpose: "CLAIM_ORDER", email: claimed, browserToken: newOpaqueToken(), customerId: await customer(), sessionId: randomUUID() });
    expect(await shopperMail(claimed)).toHaveLength(1);
    scope.on = true;
    const email = address();
    expect((await askCode(new TestBrowser(), email)).status).toBe(202);
    expect(await shopperMail(email)).toHaveLength(1);
    expect(scope.tasks).toHaveLength(0);
  });
});

describe("a stranger cannot lock a shopper out", () => {
  it("leaves a browser that signed in before its own limits, with the same numbers", async () => {
    const email = address();
    const { browser, done } = await signIn(email);
    const cookie = done.setCookies.find((line) => line.startsWith(`${KNOWN_BROWSER_COOKIE}=`))!;
    expect(cookie).toMatch(/Path=\/api\/v1\/account;.*Max-Age=15552000;.*HttpOnly.*SameSite=lax/i);
    expect(decodeURIComponent(cookie)).not.toContain(email);
    startFreshRateLimitWindow(3600);
    await exhaust(email);

    // Three codes and fifteen guesses of its own, and no more.
    for (let i = 0; i < 3; i++) {
      const { status, body } = await askCode(browser, email);
      expect(status).toBe(202);
      expect(Object.keys(body).sort()).toEqual(["codeId", "expiresAt", "message", "resendAfterSeconds"]);
      const code = await shopperCode(email);
      for (let n = 1; n <= 5; n++) expect((await enterCode(browser, body.codeId, wrongCode(code, n))).status).toBe(401);
      advanceSeconds(61);
    }
    expect((await askCode(browser, email)).status).toBe(429);
    advanceSeconds(900);
    const { body } = await askCode(browser, email);
    expect((await enterCode(browser, body.codeId, await shopperCode(email))).status).toBe(429);

    startFreshRateLimitWindow(3600);
    await exhaust(email);
    const known = browser.cookies.get(KNOWN_BROWSER_COOKIE)!;
    const back = await signIn(email, browser);
    expect(back.done.status).toBe(200);
    // Renewed for another 180 days, with the same nonce: signing in again never buys a fresh allowance.
    const renewed = browser.cookies.get(KNOWN_BROWSER_COOKIE)!;
    expect(renewed).not.toBe(known);
    expect(renewed.split(".")[0]).toBe(known.split(".")[0]);
    expect(back.done.setCookies.find((line) => line.startsWith(`${KNOWN_BROWSER_COOKIE}=`))).toContain(`Max-Age=${180 * 86_400}`);
    advanceSeconds(61);
    expect((await askCode(browser, email)).status).toBe(202);
    advanceSeconds(61);
    expect((await askCode(browser, email)).status).toBe(202);
    advanceSeconds(61);
    expect((await askCode(browser, email)).status).toBe(429);
  });

  it("does not know a browser whose cookie is older than 180 days, whatever the browser says", async () => {
    const email = address();
    const { browser } = await signIn(email);
    const known = browser.cookies.get(KNOWN_BROWSER_COOKIE)!;
    const ask = async () => {
      startFreshRateLimitWindow(3600);
      await exhaust(email);
      const holder = new TestBrowser();
      holder.cookies.set(KNOWN_BROWSER_COOKIE, known);
      return (await askCode(holder, email)).status;
    };
    advanceSeconds(179 * 86_400);
    expect(await ask()).toBe(202);
    advanceSeconds(2 * 86_400);
    expect(await ask()).toBe(429);
  });

  it("ignores a cookie made for another address, and a changed one", async () => {
    const [one, two] = [address("one"), address("two")];
    const { browser } = await signIn(one);
    const known = browser.cookies.get(KNOWN_BROWSER_COOKIE)!;
    startFreshRateLimitWindow(3600);
    await exhaust(two);
    expect((await askCode(browser, two)).status).toBe(429);
    await exhaust(one);
    const [nonce, issued, mac] = known.split(".");
    for (const changed of [
      "", "x", nonce!, `${nonce}.${mac}`, `${newOpaqueToken(16)}.${issued}.${mac}`, `${nonce}.${issued}.${"A".repeat(mac!.length)}`,
      `${nonce}.${Number(issued) + 1}.${mac}`, `${nonce}.0${issued}.${mac}`, `${nonce}.x.${mac}`, `${known}.x`,
    ]) {
      const other = new TestBrowser();
      other.cookies.set(KNOWN_BROWSER_COOKIE, changed);
      expect((await askCode(other, one)).status, changed).toBe(429);
    }
    expect((await askCode(browser, one)).status).toBe(202);

    // Signing in to another address replaces the cookie; it never signs anybody in by itself.
    startFreshRateLimitWindow(3600);
    expect((await signIn(two, browser)).done.status).toBe(200);
    expect(browser.cookies.get(KNOWN_BROWSER_COOKIE)).not.toBe(known);
  });

  it("counts deletion codes and guesses against the session, not the address", async () => {
    const email = address();
    const customerId = await customer(email);
    await exhaust(email);
    const browserToken = newOpaqueToken();
    const sessionId = randomUUID();
    const issued = await issueCode({ purpose: "DELETE_ACCOUNT", email, browserToken, customerId, sessionId });
    await expect(verifyCode({ codeId: issued.codeId, code: await shopperCode(email), purpose: "DELETE_ACCOUNT", browserToken, sessionId })).resolves.toBeTruthy();
    for (let i = 0; i < 2; i++) await issueCode({ purpose: "DELETE_ACCOUNT", email, browserToken: newOpaqueToken(), customerId, sessionId });
    await expectDomainError(issueCode({ purpose: "DELETE_ACCOUNT", email, browserToken: newOpaqueToken(), customerId, sessionId }), "RATE_LIMITED");
    await expect(issueCode({ purpose: "DELETE_ACCOUNT", email, browserToken: newOpaqueToken(), customerId, sessionId: randomUUID() })).resolves.toBeTruthy();
  });
});

describe("what a request costs", () => {
  it("does not charge a resend that came too early, also when several arrive at once", async () => {
    const email = address();
    const browser = new TestBrowser();
    expect((await askCode(browser, email)).status).toBe(202);
    for (let i = 0; i < 4; i++) expect((await askCode(browser, email)).status).toBe(429);
    for (let i = 0; i < 2; i++) {
      advanceSeconds(61);
      const both = await Promise.all([askCode(browser, email), askCode(browser, email)]);
      expect(both.map((r) => r.status).sort()).toEqual([202, 429]);
    }
    advanceSeconds(61);
    expect((await askCode(browser, email)).status).toBe(429);
    expect(await shopperMail(email)).toHaveLength(3);
  });

  it("gives back a code whose e-mail was refused", async () => {
    const email = address();
    setAdaptersForTests({ email: { provider: "FAKE", sendTransactional: async () => ({ kind: "FAILED", code: "REFUSED" }) } });
    for (let i = 0; i < 4; i++) expect((await askCode(new TestBrowser(), email)).status).toBe(503);
    setAdaptersForTests({ email: new FakeEmailAdapter() });
    for (let i = 0; i < 3; i++) expect((await askCode(new TestBrowser(), email)).status).toBe(202);
    expect((await askCode(new TestBrowser(), email)).status).toBe(429);
  });

  it("does not charge the network for a failed security check, but limits the checks themselves", async () => {
    const ip = "203.0.113.20";
    const verify = vi.fn(async () => false);
    setAdaptersForTests({ email: new FakeEmailAdapter(), turnstile: { verify } });
    // One code is left. Failed checks do not take it.
    await useUp("customerCodeAddress", "ip:" + ip, LIMITS.customerCodeAddress.limit - 1);
    for (let i = 0; i < 3; i++) expect((await askCode(new TestBrowser(ip), address())).status).toBe(403);
    setAdaptersForTests({ email: new FakeEmailAdapter() });
    expect((await askCode(new TestBrowser(ip), address())).status).toBe(202);
    expect((await askCode(new TestBrowser(ip), address())).status).toBe(429);

    startFreshRateLimitWindow(900);
    setAdaptersForTests({ email: new FakeEmailAdapter(), turnstile: { verify } });
    verify.mockClear();
    const statuses = [];
    for (let i = 0; i <= LIMITS.account.limit; i++) statuses.push((await askCode(new TestBrowser(ip), address())).status);
    expect(statuses.at(-1)).toBe(429);
    expect(verify).toHaveBeenCalledTimes(LIMITS.account.limit);
  });

  it("counts variants of one mailbox together, but never merges their accounts", async () => {
    expect(["a.b+x@gmail.com", "a.b+x@googlemail.com", "a.b+x@example.test", "+x@example.test", "ab@gmail.com"].map(limitAddress))
      .toEqual(["ab@gmail.com", "ab@googlemail.com", "a.b@example.test", "+x@example.test", "ab@gmail.com"]);
    const name = `s${randomUUID().slice(0, 8)}`;
    for (const email of [`${name}@gmail.com`, `${name[0]}.${name.slice(1)}@gmail.com`]) expect((await signIn(email)).done.status).toBe(200);
    expect(await db().customerProfile.count()).toBe(2);
    expect((await askCode(new TestBrowser(), `${name}+one@gmail.com`)).status).toBe(202);
    expect((await askCode(new TestBrowser(), `${name}+two@gmail.com`)).status).toBe(429);
  });
});

it("stops claim guesses at 15 an hour for one order address across accounts, without saying so", async () => {
  const email = address("order");
  const codeFor = async () => {
    const browserToken = newOpaqueToken();
    const sessionId = randomUUID();
    const { codeId } = await issueCode({ purpose: "CLAIM_ORDER", email, browserToken, customerId: await customer(), sessionId });
    const code = await shopperCode(email);
    return { code, guess: (value: string) => verifyCode({ codeId, code: value, purpose: "CLAIM_ORDER", browserToken, sessionId }) };
  };
  for (let account = 0; account < 3; account++) {
    const { code, guess } = await codeFor();
    for (let n = 1; n <= 5; n++) await expectDomainError(guess(wrongCode(code, n)), "UNAUTHORIZED");
  }
  advanceSeconds(900);
  const { code, guess } = await codeFor();
  expect(await expectDomainError(guess(code), "UNAUTHORIZED")).toMatchObject({ reason: "PROOF_REJECTED" });
  startFreshRateLimitWindow(3600);
  const later = await codeFor();
  await expect(later.guess(later.code)).resolves.toBeTruthy();
});
