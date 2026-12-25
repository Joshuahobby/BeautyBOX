import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import * as delivery from "@/adapters/push/web";
import { setAdaptersForTests } from "@/adapters/registry";
import * as deletionRoute from "@/app/api/v1/account/deletion/route";
import * as deletionCodeRoute from "@/app/api/v1/account/deletion-code/route";
import * as claimCodesRoute from "@/app/api/v1/account/claim-codes/route";
import * as verifyRoute from "@/app/api/v1/account/claim-codes/[codeId]/verify/route";
import * as ordersRoute from "@/app/api/v1/account/orders/route";
import * as sessionRoute from "@/app/api/v1/account/session/route";
import * as checkoutRoute from "@/app/api/v1/checkouts/[checkoutId]/route";
import { POST as payRoute } from "@/app/api/v1/checkouts/[checkoutId]/payments/route";
import { POST as quoteRoute } from "@/app/api/v1/checkouts/[checkoutId]/quotes/route";
import { POST as openCheckoutRoute } from "@/app/api/v1/checkouts/route";
import * as orderRoute from "@/app/api/v1/orders/[orderId]/route";
import * as accessLinkRoute from "@/app/api/v1/orders/[orderId]/access-link/route";
import * as cancellationRoute from "@/app/api/v1/orders/[orderId]/cancellation-requests/route";
import * as choiceRoute from "@/app/api/v1/orders/[orderId]/choice/route";
import * as claimRoute from "@/app/api/v1/orders/[orderId]/claim/route";
import * as reorderRoute from "@/app/api/v1/orders/[orderId]/reorder/route";
import { getCartView, setCartLine } from "@/modules/cart/cart";
import { lockCustomerCodes } from "@/modules/customers/codes";
import { ACCOUNT_COOKIE, lockCustomer, openCustomerSession, resolveCustomer } from "@/modules/customers/identity";
import { createProduct } from "@/modules/dev/fixtures";
import { applyOrderCommand } from "@/modules/fulfillment/commands";
import { enroll } from "@/modules/notifications/push";
import { reissueOrderAccess } from "@/modules/orders/access-reissue";
import { revokeOrderAccess } from "@/modules/orders/private-links";
import { getStaffOrder } from "@/modules/orders/staff-views";
import { applyVerifiedFailure, applyVerifiedSuccess } from "@/modules/payments/outcomes";
import { requestStaffPayment, requoteStaffOrder, staffPaymentReadiness } from "@/modules/payments/staff-request";
import { startPayment } from "@/modules/payments/start-payment";
import { getSettings, updateSettings } from "@/modules/settings/admin";
import * as mobile from "@/modules/settings/mobile";
import { addSeconds, now } from "@/modules/shared/clock";
import { db, setDbForTests, transaction } from "@/server/db";
import { ACCOUNT_HINT_COOKIE } from "@/server/http/customer";
import { account, copyOrder, guestBrowser, openLink, placeOrder, RECIPIENT_PHONE } from "./account-order-helpers";
import { askCode, enterCode, setShopperAccountsForTests, shopperAddress, shopperCode, shopperMail, TestBrowser, wrongCode } from "./customer-helpers";
import {
  addToCart, advanceSeconds, DEST_3KM, drainJobs, key, ownerQuery, PHONES, readyCheckout, resetDatabase, seedShop, settleAndDrain,
  startFreshRateLimitWindow, type Shop,
} from "./harness";
import { captureSql, explainPlan, planReadsIndex, staffIdentity } from "./vendor-helpers";

// Phase 2 M4a Task 2, DR-200: an order joins an account only by an explicit claim, made with live access
// in this browser or with a code e-mailed to the order's own address.

// `after` works only inside a Next.js request. `scope.on` stands in for one and keeps the work for later.
const scope = vi.hoisted(() => ({ on: false, tasks: [] as (() => Promise<unknown>)[] }));
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, after: (task: () => Promise<unknown>) => (scope.on ? void scope.tasks.push(task) : actual.after(task)) };
});

// Makes closing the orders of an account fail, as a lost database connection would.
const closing = vi.hoisted(() => ({ fails: false }));
vi.mock("@/modules/orders/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/orders/access")>();
  return {
    ...actual,
    endSavedOrderAccess: (...args: Parameters<typeof actual.endSavedOrderAccess>) =>
      closing.fails ? Promise.reject(new Error("The connection was lost")) : actual.endSavedOrderAccess(...args),
  };
});

let shop: Shop;
beforeEach(async () => {
  closing.fails = false;
  scope.on = false;
  scope.tasks.length = 0;
  await resetDatabase();
  setAdaptersForTests({ email: new FakeEmailAdapter() });
  shop = await seedShop();
  startFreshRateLimitWindow(3600);
  await setShopperAccountsForTests(true);
});
afterEach(() => {
  setAdaptersForTests({});
  vi.restoreAllMocks();
});

const claim = (browser: TestBrowser, orderId: string, idempotencyKey?: string) =>
  browser.call(claimRoute.POST, "POST", `/orders/${orderId}/claim`, { params: { orderId }, key: idempotencyKey });
const history = (browser: TestBrowser, cursor?: string) =>
  browser.call(ordersRoute.GET, "GET", `/account/orders${cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`}`);
const open = (browser: TestBrowser, orderId: string) => browser.call(orderRoute.GET, "GET", `/orders/${orderId}`, { params: { orderId } });
const askClaimCode = (browser: TestBrowser, reference: string, phone = RECIPIENT_PHONE) =>
  browser.call(claimCodesRoute.POST, "POST", "/account/claim-codes", { body: { reference, phone } });
const enterClaimCode = (browser: TestBrowser, codeId: string, code: string) =>
  browser.call(verifyRoute.POST, "POST", `/account/claim-codes/${codeId}/verify`, { params: { codeId }, body: { code } });
const readCheckout = (browser: TestBrowser, checkoutId: string) =>
  browser.call(checkoutRoute.GET, "GET", `/checkouts/${checkoutId}`, { params: { checkoutId } });
const claims = (orderId: string) => db().orderClaim.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
const withoutId = ({ requestId, ...body }: Record<string, unknown>) => (expect(requestId).toBeTruthy(), body);
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
/** Requests waiting for a row lock now, in this database only. */
const lockWaits = async () => (await ownerQuery(
  "SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()",
)).rows[0].n as number;
/** Transactions that hold rows of a table for update now. */
const holds = async (table: string) => (await ownerQuery(
  `SELECT count(*)::int AS n FROM pg_locks WHERE granted AND mode = 'RowShareLock' AND relation = 'commerce.${table}'::regclass`,
)).rows[0].n as number;
const untilWaiting = (count: number) => vi.waitFor(async () => expect(await lockWaits()).toBe(count), { timeout: 5_000, interval: 25 });
/** How many deadlocks the database reported while `work` ran: transaction() tries again without a word. */
async function deadlocksDuring(work: () => Promise<unknown>): Promise<number> {
  const original = db();
  let deadlocks = 0;
  setDbForTests(new Proxy(original, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (name !== "$transaction" || typeof value !== "function") return value;
      return (...args: unknown[]) => (value.apply(target, args) as Promise<unknown>).catch((error: unknown) => {
        const { code, message, meta } = error as { code?: string; message?: string; meta?: unknown };
        if (/P2034|40P01|deadlock detected/.test(`${code} ${message} ${JSON.stringify(meta)}`)) deadlocks++;
        throw error;
      });
    },
  }));
  try {
    await work();
  } finally {
    setDbForTests(original);
  }
  return deadlocks;
}
const oneLine = () => [{ variantId: shop.cleanser.id, quantity: 1 }];

async function payAt(browser: TestBrowser, ready: Awaited<ReturnType<typeof readyCheckout>>, payerPhone: string = PHONES.success) {
  const paid = await browser.call(payRoute, "POST", `/checkouts/${ready.checkout.id}/payments`, {
    params: { checkoutId: ready.checkout.id },
    body: { expectedRevision: ready.checkout.revision, quoteId: ready.quote.id, acceptedTotalRwf: ready.total, method: "MTN_MOMO_RWA", payerPhone },
  });
  expect(paid.status, JSON.stringify(paid.body)).toBe(202);
  return paid.body.orderId as string;
}

async function reissue(orderId: string) {
  const { version } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  await reissueOrderAccess(await staffIdentity("SUPPORT"), orderId, { expectedVersion: version, verificationCaseReference: "CASE-1", reason: "Lost phone" }, key(), null);
}

describe("claiming with live access in this browser", () => {
  it("saves an order only with live access in this browser", async () => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    expect((await claim(browser, order.id)).status).toBe(401);

    const stranger = await account((await guestBrowser()).browser);
    const refused = await claim(stranger.browser, order.id);
    const unknown = await claim(stranger.browser, randomUUID());
    expect([refused.status, unknown.status]).toEqual([404, 404]);
    expect(withoutId(refused.body)).toEqual(withoutId(unknown.body));
    expect(await claims(order.id)).toEqual([]);

    const owner = await account(browser);
    expect((await history(browser)).body).toMatchObject({ items: [], onThisBrowser: [{ id: order.id }] });
    const once = key();
    for (const idempotencyKey of [once, once, key()]) {
      const saved = await claim(browser, order.id, idempotencyKey);
      expect([saved.status, saved.body]).toEqual([200, { orderId: order.id }]);
      expect(saved.headers.get("cache-control")).toContain("no-store");
    }
    expect(await claims(order.id)).toMatchObject([{ customerId: owner.customer.customerId, proof: "GUEST_SESSION", revokedAt: null }]);
    const listed = (await history(browser)).body;
    expect([ids(listed.items), listed.onThisBrowser]).toEqual([[order.id], []]);
    expect(await db().auditEvent.findMany({ where: { action: "ORDER_CLAIMED" } })).toMatchObject([
      { actorType: "CUSTOMER", actorId: owner.customer.customerId, entityType: "order", entityId: order.id, afterSummary: { proof: "GUEST_SESSION" } },
    ]);
    // Even once it is saved, a stranger's answer is the same as for an unknown order.
    expect(withoutId((await claim(stranger.browser, order.id)).body)).toEqual(withoutId(unknown.body));
  });

  it("refuses another site, a request without a key and a browser whose link session ended", async () => {
    const { guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { browser } = await account();
    await openLink(browser, order.id);
    const params = { orderId: order.id };
    expect((await browser.call(claimRoute.POST, "POST", `/orders/${order.id}/claim`, { params, origin: "https://evil.example" })).status).toBe(403);
    expect((await browser.call(claimRoute.POST, "POST", `/orders/${order.id}/claim`, { params, key: null })).status).toBe(400);
    await db().orderSession.updateMany({ where: { orderId: order.id }, data: { expiresAt: now() } });
    expect((await claim(browser, order.id)).status).toBe(404);
    expect(await claims(order.id)).toEqual([]);
  });

  it("lets exactly one of two parallel claims win", async () => {
    const { browser, guest } = await guestBrowser();
    const first = await placeOrder(guest, oneLine());
    const one = await account(browser);
    const two = await account();
    for (const orderId of [first.id, ...(await copyOrder(first.id, 4))]) {
      await openLink(two.browser, orderId);
      const results = await Promise.all([claim(one.browser, orderId), claim(two.browser, orderId)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const loser = results.find((r) => r.status === 409)!;
      expect(loser.body).toMatchObject({ code: "CONFLICT", message: "This order is already saved to another account." });
      expect(JSON.stringify(loser.body)).not.toMatch(/@|example\.test/);
      expect(await claims(orderId)).toHaveLength(1);
    }
  });

  it("never lists an order just because the account e-mail matches its address", async () => {
    const { guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { browser } = await account(undefined, order.recipientEmail!);
    expect((await history(browser)).body).toEqual({ items: [], nextCursor: null, onThisBrowser: [] });
    expect((await open(browser, order.id)).status).toBe(404);
    expect((await claim(browser, order.id)).status).toBe(404);
  });
});

describe("claiming with a code", () => {
  it("claims with the code sent to the order's address, never with number and phone alone", async () => {
    const { guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { browser, customer, email } = await account();
    const asked = await askClaimCode(browser, order.reference.toLowerCase().replaceAll("-", ""));
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    expect((await shopperMail(order.recipientEmail!))[0]!.subject).toBe("BeautyBOX - Your order code");
    expect(await shopperMail(email)).toEqual([]);
    // Number and phone were right, and still nothing is open.
    expect((await open(browser, order.id)).status).toBe(404);
    expect((await history(browser)).body.items).toEqual([]);

    const code = await shopperCode(order.recipientEmail!);
    const wrong = await enterClaimCode(browser, asked.body.codeId, wrongCode(code));
    expect([wrong.status, wrong.body.reason]).toEqual([401, "PROOF_REJECTED"]);
    const elsewhere = new TestBrowser();
    elsewhere.cookies.set(ACCOUNT_COOKIE, browser.cookies.get(ACCOUNT_COOKIE)!);
    expect((await enterClaimCode(elsewhere, asked.body.codeId, code)).status).toBe(401);
    const saved = await enterClaimCode(browser, asked.body.codeId, code);
    expect([saved.status, saved.body]).toEqual([200, { orderId: order.id }]);
    expect(await claims(order.id)).toMatchObject([{ customerId: customer.customerId, proof: "EMAIL_CODE" }]);
    expect((await open(browser, order.id)).status).toBe(200);
    expect((await enterClaimCode(browser, asked.body.codeId, code)).status).toBe(401);
  });

  it("gives an unmatched number the same answer as a matched one, and sends nothing", async () => {
    const { guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const [silentId, unpaidId] = await copyOrder(order.id, 2);
    // Never paid: whoever typed its address was not checked, so nothing is sent there.
    const unpaid = await db().order.update({ where: { id: unpaidId }, data: { paidAt: null } });
    const noEmail = await db().order.update({ where: { id: silentId }, data: { recipientEmail: null } });
    const mails = async () => (await ownerQuery("SELECT count(*)::int AS n FROM devsim.email_messages")).rows[0].n as number;
    const before = await mails();
    scope.on = true;
    const asked = async (reference: string, phone: string) => {
      const { browser } = await account();
      let result!: Awaited<ReturnType<typeof askClaimCode>>;
      const { queries } = await captureSql(async () => { result = await askClaimCode(browser, reference, phone); });
      return { browser, result, sql: queries.map((q) => q.query) };
    };
    const matched = await asked(order.reference, RECIPIENT_PHONE);
    // The number that paid selects the order too.
    expect((await asked(order.reference, PHONES.success)).result.status).toBe(202);
    expect(scope.tasks).toHaveLength(2);
    for (const [reference, phone] of [["BB-2345-6789", RECIPIENT_PHONE], [order.reference, "+250788999888"], [noEmail.reference, RECIPIENT_PHONE], [unpaid.reference, RECIPIENT_PHONE]] as const) {
      const { browser, result, sql } = await asked(reference, phone);
      expect(result.status).toBe(matched.result.status);
      expect(Object.keys(result.body).sort()).toEqual(Object.keys(matched.result.body).sort());
      expect(result.body.message).toBe(matched.result.body.message);
      expect(result.body.resendAfterSeconds).toBe(60);
      // The same statements in the same order, so the time taken says nothing either.
      expect(sql).toEqual(matched.sql);
      const stored = await db().customerCode.findUniqueOrThrow({ where: { id: result.body.codeId } });
      expect(stored).toMatchObject({ orderId: null, purpose: "CLAIM_ORDER" });
      const refused = await enterClaimCode(browser, result.body.codeId, "123456");
      expect([refused.status, refused.body.reason]).toEqual([401, "PROOF_REJECTED"]);
    }
    expect(scope.tasks).toHaveLength(2);
    expect(await mails()).toBe(before);
    await scope.tasks[0]!();
    expect(await mails()).toBe(before + 1);
    // Money that arrived for an order in another state is a verified payment too.
    await db().order.update({ where: { id: order.id }, data: { paidAt: null } });
    expect((await asked(order.reference, RECIPIENT_PHONE)).result.status).toBe(202);
    expect(scope.tasks).toHaveLength(3);
  });

  it("limits a shopper alike whether or not the numbers match", async () => {
    const { guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    for (const reference of [order.reference, "BB-2345-6789"]) {
      const { browser } = await account();
      const statuses = [];
      for (let i = 0; i < 4; i++) {
        statuses.push((await askClaimCode(browser, reference)).status, (await askClaimCode(browser, reference)).status);
        advanceSeconds(61);
      }
      // One minute between two codes, and three in fifteen minutes.
      expect(statuses, reference).toEqual([202, 429, 202, 429, 202, 429, 429, 429]);
      startFreshRateLimitWindow(3600);
    }
    // Another account asking for the same order gets the usual answer, although the address had its three codes.
    for (let i = 0; i < 4; i++) expect((await askClaimCode((await account()).browser, order.reference)).status).toBe(202);
    expect(await shopperMail(order.recipientEmail!)).toHaveLength(6);
  });

  it("counts code requests and guesses per session, so a stolen one leaves the owner's own", async () => {
    const { guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { browser: thief, customer } = await account();
    const owner = new TestBrowser();
    owner.cookies.set(ACCOUNT_COOKIE, (await transaction((tx) => openCustomerSession(tx, customer.customerId, "EMAIL_CODE"))).token);
    for (let i = 0; i < 3; i++) {
      const { codeId } = (await askClaimCode(thief, "BB-2345-6789")).body;
      for (let n = 0; n < 5; n++) expect((await enterClaimCode(thief, codeId, "123456")).status).toBe(401);
      advanceSeconds(61);
    }
    expect((await askClaimCode(thief, order.reference)).status).toBe(429);
    let status = 0;
    for (let i = 0; i < 125 && status !== 429; i++) status = (await history(thief)).status;
    expect(status).toBe(429);

    const asked = await askClaimCode(owner, order.reference);
    expect(asked.status).toBe(202);
    expect((await enterClaimCode(owner, asked.body.codeId, await shopperCode(order.recipientEmail!))).status).toBe(200);
    expect(ids((await history(owner)).body.items)).toEqual([order.id]);
  });

  it("makes no code for an account that is being deleted", async () => {
    const { guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { browser, customer } = await account();
    let asking!: ReturnType<typeof askClaimCode>;
    await transaction(async (tx) => {
      await lockCustomerCodes(tx, customer.customerId);
      asking = askClaimCode(browser, order.reference);
      await untilWaiting(1);
      await tx.customerProfile.update({ where: { id: customer.customerId }, data: { deletedAt: now(), email: null, displayName: null } });
    });
    const refused = await asking;
    expect([refused.status, refused.body.reason]).toEqual([401, "SESSION_ENDED"]);
    expect(await db().customerCode.count()).toBe(0);
  });

  it("does not let a code asked for in one account save the order to another", async () => {
    const { guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { browser } = await account();
    const asked = await askClaimCode(browser, order.reference);
    const code = await shopperCode(order.recipientEmail!);
    const first = browser.cookies.get(ACCOUNT_COOKIE)!;
    await account(browser);
    const refused = await enterClaimCode(browser, asked.body.codeId, code);
    expect([refused.status, refused.body.code, refused.body.reason]).toEqual([401, "UNAUTHORIZED", "PROOF_REJECTED"]);
    expect(await claims(order.id)).toEqual([]);
    browser.cookies.set(ACCOUNT_COOKIE, first);
    expect((await enterClaimCode(browser, asked.body.codeId, code)).status).toBe(200);
  });

  it("refuses a code once the order's address changed, and says the order is taken only after a right code", async () => {
    const { browser: owner, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { browser } = await account();
    let asked = await askClaimCode(browser, order.reference);
    const code = await shopperCode(order.recipientEmail!);
    await db().order.update({ where: { id: order.id }, data: { recipientEmail: "corrected@example.test" } });
    expect((await enterClaimCode(browser, asked.body.codeId, code)).status).toBe(401);

    await account(owner);
    expect((await claim(owner, order.id)).status).toBe(200);
    advanceSeconds(61);
    asked = await askClaimCode(browser, order.reference);
    expect(asked.status).toBe(202);
    const right = await shopperCode("corrected@example.test");
    expect((await enterClaimCode(browser, asked.body.codeId, wrongCode(right))).status).toBe(401);
    const taken = await enterClaimCode(browser, asked.body.codeId, right);
    expect([taken.status, taken.body.message]).toEqual([409, "This order is already saved to another account."]);
    // The code is spent all the same.
    expect((await enterClaimCode(browser, asked.body.codeId, right)).status).toBe(401);
  });

  it("lets a claim and a resend from the same browser run together without a deadlock", async () => {
    const { guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    // The two really at once, a few times.
    for (const orderId of await copyOrder(order.id, 4)) {
      const { reference } = await db().order.update({ where: { id: orderId }, data: { recipientEmail: `${orderId}@example.test` } });
      const { browser } = await account();
      const asked = await askClaimCode(browser, reference);
      const code = await shopperCode(`${orderId}@example.test`);
      advanceSeconds(61);
      const [claimed, resent] = await Promise.all([enterClaimCode(browser, asked.body.codeId, code), askClaimCode(browser, reference)]);
      expect(resent.status).toBe(202);
      expect([200, 401]).toContain(claimed.status); // 401 when the newer code replaced this one first
      expect(await claims(orderId)).toHaveLength(claimed.status === 200 ? 1 : 0);
    }

    // And step by step: a claim holds the order when the resend arrives. The resend has to wait there without
    // holding the old code, which the claim needs next.
    const { browser } = await account();
    const asked = await askClaimCode(browser, order.reference);
    advanceSeconds(61);
    let resending!: ReturnType<typeof askClaimCode>;
    await transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM commerce.orders WHERE id = ${order.id}::uuid FOR UPDATE`;
      resending = askClaimCode(browser, order.reference);
      await untilWaiting(1);
      await tx.$executeRaw`SET LOCAL lock_timeout = '300ms'`;
      await tx.customerCode.update({ where: { id: asked.body.codeId }, data: { consumedAt: now() } });
    });
    expect((await resending).status).toBe(202);
  });
});

describe("a support reissue", () => {
  it("ends the claim, links and sessions together on a support reissue", async () => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { customer } = await account(browser);
    await openLink(browser, order.id);
    expect((await claim(browser, order.id)).status).toBe(200);
    const other = await account();
    const asked = await askClaimCode(other.browser, order.reference);
    const code = await shopperCode(order.recipientEmail!);

    await reissue(order.id);
    expect((await open(browser, order.id)).status).toBe(404);
    expect((await history(browser)).body).toEqual({ items: [], nextCursor: null, onThisBrowser: [] });
    expect((await claim(browser, order.id)).status).toBe(404);
    expect(await claims(order.id)).toMatchObject([{ revokedReason: "ACCESS_REISSUED", revokedAt: expect.any(Date) }]);
    // Only what is issued afterwards opens the order, so a code asked for before it is dead too.
    expect((await enterClaimCode(other.browser, asked.body.codeId, code)).status).toBe(401);

    await openLink(browser, order.id);
    // This browser placed the order, but a new link may no longer be made here, so none is offered.
    expect((await open(browser, order.id)).body.canCreatePrivateLink).toBe(false);
    expect((await claim(browser, order.id)).status).toBe(200);
    expect(await claims(order.id)).toMatchObject([
      { revokedReason: "ACCESS_REISSUED" }, { customerId: customer.customerId, proof: "ORDER_SESSION", revokedAt: null },
    ]);
  });

  it("cannot be undone by paying again", async () => {
    const closedAt = async (id: string) => (await db().order.findUniqueOrThrow({ where: { id } })).guestAccessRevokedAt;
    for (const payerPhone of [PHONES.success, PHONES.mismatch]) {
      const { browser, guest } = await guestBrowser();
      await addToCart(guest, shop.cleanser.id, 1);
      const ready = await readyCheckout(guest);
      const orderId = await payAt(browser, ready, payerPhone);
      await drainJobs();
      await settleAndDrain();
      expect((await readCheckout(browser, ready.checkout.id)).body.state).toBe("CONVERTED");
      await reissue(orderId);
      const at = await closedAt(orderId);
      expect(at).not.toBeNull();
      expect((await readCheckout(browser, ready.checkout.id)).status).toBe(404);

      // Even if the checkout were open again, the order itself refuses a new payment once money was verified.
      const { checkout } = ready;
      await db().checkout.update({ where: { id: checkout.id }, data: { state: "REVIEWED", currentQuoteId: ready.quote.id } });
      await db().deliveryQuote.update({ where: { id: ready.quote.id }, data: { state: "VALID" } });
      const payAgain = async () => {
        const { status, body } = await browser.call(payRoute, "POST", `/checkouts/${checkout.id}/payments`, {
          params: { checkoutId: checkout.id },
          body: { expectedRevision: checkout.revision, quoteId: ready.quote.id, acceptedTotalRwf: ready.total, method: "MTN_MOMO_RWA", payerPhone: PHONES.success },
        });
        return [status, body.code, body.message];
      };
      expect(await payAgain(), payerPhone).toEqual([409, "ACTION_NOT_ALLOWED", "This order can no longer be paid."]);
      // Nor would it if the order still waited for payment: the receipt alone is enough.
      await db().order.update({ where: { id: orderId }, data: { state: "AWAITING_PAYMENT" } });
      expect(await payAgain(), payerPhone).toEqual([409, "ACTION_NOT_ALLOWED", "This order already has a payment. Contact support."]);
      expect(await closedAt(orderId)).toEqual(at);
      expect((await readCheckout(browser, checkout.id)).status).toBe(404);
    }
  });

  it("does not let a claim slip past a reissue running at the same time", async () => {
    const { guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { browser } = await account();
    const support = await staffIdentity("SUPPORT");
    const cutOff = async (round: number) => {
      if (round % 2 === 0) await reissueOrderAccess(support, order.id, { expectedVersion: order.version, verificationCaseReference: "CASE-1", reason: "Lost phone" }, key(), null);
      else await transaction((tx) => revokeOrderAccess(tx, order.id));
    };

    // Each order once for certain: both wait for the order, and PostgreSQL lets them in as they came.
    for (const [round, claimFirst] of [true, false].entries()) {
      await openLink(browser, order.id);
      let claimed!: ReturnType<typeof claim>;
      let ended!: Promise<void>;
      await transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM commerce.orders WHERE id = ${order.id}::uuid FOR UPDATE`;
        if (claimFirst) claimed = claim(browser, order.id); else ended = cutOff(round);
        await untilWaiting(1);
        if (claimFirst) ended = cutOff(round); else claimed = claim(browser, order.id);
        await untilWaiting(2);
      });
      expect((await claimed).status).toBe(claimFirst ? 200 : 404);
      await ended;
      expect(await db().orderClaim.count({ where: { orderId: order.id, revokedAt: null } })).toBe(0);
      expect((await open(browser, order.id)).status).toBe(404);
    }

    // And freely, whichever comes first.
    for (let round = 0; round < 20; round++) {
      await openLink(browser, order.id);
      const [claimed] = await Promise.all([claim(browser, order.id), cutOff(round)]);
      expect([200, 404]).toContain(claimed.status);
      expect(await db().orderClaim.count({ where: { orderId: order.id, revokedAt: null } }), `round ${round}`).toBe(0);
      expect((await open(browser, order.id)).status).toBe(404);
      if (round % 8 === 7) startFreshRateLimitWindow(600);
    }
  });
});

describe("what a saved order allows", () => {
  it("opens the order like a private link does, without the right to make new links, until sign-out", async () => {
    const { browser: placing, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const session = placing.cookies.get(ACCOUNT_COOKIE);
    expect(session).toBeUndefined();
    await account(placing);
    expect((await claim(placing, order.id)).status).toBe(200);

    // The same account on a new phone: no guest session and no link.
    const phone = new TestBrowser();
    phone.cookies.set(ACCOUNT_COOKIE, placing.cookies.get(ACCOUNT_COOKIE)!);
    const seen = await open(phone, order.id);
    expect(seen.status).toBe(200);
    expect(seen.body.canCreatePrivateLink).toBe(false);
    const params = { orderId: order.id };
    expect((await phone.call(accessLinkRoute.POST, "POST", `/orders/${order.id}/access-link`, { params })).status).toBe(404);
    // No choice is open, which only somebody who may see the order is told.
    const choice = { params, body: { expectedVersion: seen.body.version, choice: "CANCEL_REST" } };
    expect((await phone.call(choiceRoute.POST, "POST", `/orders/${order.id}/choice`, choice)).status).toBe(409);
    expect((await (await account()).browser.call(choiceRoute.POST, "POST", `/orders/${order.id}/choice`, choice)).status).toBe(404);
    expect((await new TestBrowser().call(choiceRoute.POST, "POST", `/orders/${order.id}/choice`, choice)).status).toBe(401);
    const cancel = await phone.call(cancellationRoute.POST, "POST", `/orders/${order.id}/cancellation-requests`, { params, body: { expectedVersion: seen.body.version, reason: "Wrong size" } });
    expect(cancel.status).toBe(202);

    const kept = phone.cookies.get(ACCOUNT_COOKIE)!;
    expect((await phone.call(sessionRoute.DELETE, "DELETE", "/account/session")).status).toBe(204);
    expect((await open(phone, order.id)).status).toBe(404);
    phone.cookies.set(ACCOUNT_COOKIE, kept);
    expect((await open(phone, order.id)).status).toBe(404);
  });

  it("pages 45 orders as 20, 20, 5 without repeats", async () => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, [{ variantId: shop.cleanser.id, quantity: 1 }, { variantId: shop.lipBrownie.id, quantity: 1 }]);
    const { customer } = await account(browser);
    const all = [order.id, ...(await copyOrder(order.id, 44))];
    // Three claims share each moment, so a page boundary falls inside a tie.
    const at = now().getTime();
    const saved = all.map((orderId, i) => ({ id: randomUUID(), orderId, customerId: customer.customerId, proof: "CHECKOUT", createdAt: new Date(at - Math.floor(i / 3) * 1000) }));
    await db().orderClaim.createMany({ data: saved });
    const pages = [];
    let cursor: string | undefined;
    do {
      const { status, body } = await history(browser, cursor);
      expect(status).toBe(200);
      pages.push(body);
      cursor = body.nextCursor ?? undefined;
    } while (cursor);
    expect(pages.map((page) => page.items.length)).toEqual([20, 20, 5]);
    const listed = pages.flatMap((page) => ids(page.items));
    expect(new Set(listed).size).toBe(45);
    const newestFirst = [...saved].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? -1 : 1));
    expect(listed).toEqual(newestFirst.map((row) => row.orderId));
    expect(pages.map((page) => page.onThisBrowser)).toEqual([[], [], []]);

    const summary = pages.flatMap((page) => page.items).find((row) => row.id === order.id);
    expect(summary).toEqual({
      id: order.id, reference: order.reference, createdAt: order.createdAt.toISOString(), state: "PAID", paymentState: "PAID",
      totalRwf: Number(order.totalRwf), itemTitles: ["Test Cleanser", "Test Lip"], moreItems: 0,
    });
    expect(JSON.stringify(pages)).not.toMatch(/@|\+250|Test Recipient|Blue gate/);

    // A place in somebody else's list is no place in this one.
    const other = await account();
    expect((await history(other.browser, pages[0]!.nextCursor)).status).toBe(404);
    expect((await history(browser, "not-a-cursor")).status).toBe(404);
  });
});

describe("signing out of a shared browser", () => {
  const signOut = (browser: TestBrowser, query = "") => browser.call(sessionRoute.DELETE, "DELETE", "/account/session" + query);
  const signedOut = () => db().auditEvent.findMany({ where: { action: { startsWith: "CUSTOMER_SIGNED_OUT" } }, orderBy: { occurredAt: "asc" } });
  const anotherSession = async (customerId: string, browser = new TestBrowser()) => {
    browser.cookies.set(ACCOUNT_COOKIE, (await transaction((tx) => openCustomerSession(tx, customerId, "EMAIL_CODE"))).token);
    return browser;
  };

  /** What the next person here fills in, at another place than readyCheckout's own details. */
  const THEIRS = { name: "Second Shopper", phone: "+250788555222", email: "second@example.com", landmark: "Green gate", instructions: "Ring twice" };
  const BLANK = {
    recipientName: null, recipientPhone: null, recipientEmail: null, landmark: null, instructions: null,
    destinationLat: null, destinationLng: null, destinationConfirmedAt: null, currentQuoteId: null, state: "EDITING",
  };
  /** The checkout is in its first editing state again, in the answer and in the database, with its bag. */
  const noDetailsLeft = async (browser: TestBrowser, checkoutId: string, quantity = 1, variantId = shop.cleanser.id) => {
    const read = await readCheckout(browser, checkoutId);
    expect(read).toMatchObject({ status: 200, body: {
      state: "EDITING", recipient: null, destination: null, destinationConfirmed: false, quoteId: null, quote: null, deliveryRwf: null,
      totalRwf: null, deliveryLegs: null, orderId: null, orderReference: null, activeAttemptId: null, lastAttempt: null,
    } });
    const row = await db().checkout.findUniqueOrThrow({ where: { id: checkoutId } });
    expect(row).toMatchObject(BLANK);
    expect(await db().deliveryQuote.count({ where: { checkoutId, state: "VALID" } })).toBe(0);
    expect(await db().cartLine.findMany({ where: { cartId: row.cartId } })).toMatchObject([{ variantId, quantity }]);
  };
  const onlyTheirs = async (orderId: string) => {
    const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    expect({ ...order, lat: Number(order.destinationLat), lng: Number(order.destinationLng) }).toMatchObject({
      recipientName: THEIRS.name, recipientPhone: THEIRS.phone, recipientEmail: THEIRS.email, landmark: THEIRS.landmark, instructions: THEIRS.instructions,
      ...DEST_3KM,
    });
  };

  it("closes every order of the account in this browser, unpaid ones too, and nothing else", async () => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const [linkedId, unsavedId, cancelledId] = await copyOrder(order.id, 3) as [string, string, string];
    await db().order.update({ where: { id: cancelledId }, data: { state: "CANCELLED", cancelledAt: now() } });
    // One order came to this browser by a link only, and is open by a link elsewhere too.
    const elsewhere = await guestBrowser();
    await db().order.update({ where: { id: linkedId }, data: { guestSessionId: elsewhere.guest.id } });
    await openLink(browser, linkedId);
    await openLink(elsewhere.browser, linkedId);
    const owner = await account(browser);
    for (const id of [order.id, linkedId, cancelledId]) expect((await claim(browser, id)).status).toBe(200);
    // An unpaid order, saved at checkout, whose payment failed.
    await addToCart(guest, shop.cleanser.id, 1);
    const unpaidId = await payAt(browser, await readyCheckout(guest), PHONES.fail);
    await drainJobs();
    await settleAndDrain();
    expect(await claims(unpaidId)).toHaveLength(1);

    expect((await signOut(browser)).status).toBe(204);
    expect(await signedOut()).toMatchObject([{ action: "CUSTOMER_SIGNED_OUT", entityId: owner.customer.customerId, afterSummary: { ordersClosed: 4 } }]);
    for (const id of [order.id, linkedId, cancelledId, unpaidId]) expect((await open(browser, id)).status, id).toBe(404);
    expect((await open(browser, unsavedId)).status).toBe(200);
    expect((await open(elsewhere.browser, linkedId)).status).toBe(200);

    const next = await account(browser);
    expect(ids((await history(browser)).body.onThisBrowser)).toEqual([unsavedId]);
    for (const id of [order.id, linkedId, cancelledId, unpaidId]) expect((await open(browser, id)).status, id).toBe(404);
    for (const id of [order.id, unpaidId]) expect((await claim(browser, id)).status).toBe(404);

    // The bag left here can still be paid, and the order is then the new shopper's.
    expect(await payAt(browser, await readyCheckout(guest))).toBe(unpaidId);
    await drainJobs();
    await settleAndDrain();
    expect((await db().order.findUniqueOrThrow({ where: { id: unpaidId } })).state).toBe("PAID");
    expect(ids((await history(browser)).body.items)).toEqual([unpaidId]);
    expect(await claims(unpaidId)).toMatchObject([{ customerId: owner.customer.customerId }, { customerId: next.customer.customerId, revokedAt: null }]);

    // The first shopper signs in here again and still has every order.
    await signOut(browser);
    const { token } = await transaction((tx) => openCustomerSession(tx, owner.customer.customerId, "EMAIL_CODE"));
    browser.cookies.set(ACCOUNT_COOKIE, token);
    expect(ids((await history(browser)).body.items).sort()).toEqual([order.id, linkedId, cancelledId].sort());
    for (const id of [order.id, linkedId, cancelledId]) expect((await open(browser, id)).status, id).toBe(200);
  });

  it("closes them here too when signing out of every browser", async () => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { customer } = await account(browser);
    expect((await claim(browser, order.id)).status).toBe(200);
    const phone = await anotherSession(customer.customerId);
    expect((await open(phone, order.id)).status).toBe(200);
    expect((await signOut(browser, "?everywhere=true")).status).toBe(204);
    expect(await signedOut()).toMatchObject([{ action: "CUSTOMER_SIGNED_OUT_EVERYWHERE", afterSummary: { sessions: 2, ordersClosed: 1 } }]);
    for (const each of [browser, phone]) expect((await open(each, order.id)).status).toBe(404);
    expect(await claims(order.id)).toMatchObject([{ customerId: customer.customerId, revokedAt: null }]);
  });

  it("closes a cancelled order, one on hold and one that can be paid again, none of them ever paid", async () => {
    const { browser, guest } = await guestBrowser();
    await account(browser);
    /** Saved at checkout; its payment failed. */
    const unpaid = async () => {
      await addToCart(guest, shop.cleanser.id, 1);
      const ready = await readyCheckout(guest);
      const orderId = await payAt(browser, ready, PHONES.fail);
      await drainJobs();
      await settleAndDrain();
      return { orderId, checkoutId: ready.checkout.id };
    };
    const cancelled = await unpaid();
    const { version } = await db().order.findUniqueOrThrow({ where: { id: cancelled.orderId } });
    await applyOrderCommand(await staffIdentity("OPERATIONS"), cancelled.orderId, { action: "CANCEL", expectedVersion: version, reason: "Asked by phone" }, key(), null);

    // The provider says "paid" without an amount: on hold for finance, with no receipt.
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const held = { orderId: await payAt(browser, ready), checkoutId: ready.checkout.id };
    const attempt = await db().paymentAttempt.findFirstOrThrow({ where: { orderId: held.orderId } });
    await applyVerifiedSuccess(attempt.id, { amountRwf: null, currency: "RWF", providerStatus: "COMPLETED", providerTransactionId: null, evidenceRef: "test:no-amount" });

    const retryable = await unpaid();
    const rows = await db().order.findMany({ include: { receipts: true }, orderBy: { createdAt: "asc" } });
    expect(rows.map((o) => [o.id, o.state, o.paidAt, o.receipts.length])).toEqual([
      [cancelled.orderId, "CANCELLED", null, 0], [held.orderId, "ON_HOLD", null, 0], [retryable.orderId, "AWAITING_PAYMENT", null, 0],
    ]);
    for (const { orderId } of [cancelled, held, retryable]) expect((await open(browser, orderId)).status).toBe(200);

    expect((await signOut(browser)).status).toBe(204);
    expect(await signedOut()).toMatchObject([{ afterSummary: { ordersClosed: 3 } }]);
    for (const { orderId } of [cancelled, held, retryable]) expect((await open(browser, orderId)).status).toBe(404);
    for (const { checkoutId } of [cancelled, held]) expect((await readCheckout(browser, checkoutId)).status).toBe(404);
    // The bag can still be paid, so its checkout opens, without what the shopper who left had filled in.
    await noDetailsLeft(browser, retryable.checkoutId);
    expect(await payAt(browser, await readyCheckout(guest))).toBe(retryable.orderId);
  });

  it("closes an order whose payment is still being checked, which the owner then reads in the account only", async () => {
    const { browser, guest } = await guestBrowser();
    const { customer } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const orderId = await payAt(browser, ready);
    expect((await signOut(browser)).status).toBe(204);
    expect((await open(browser, orderId)).status).toBe(404);
    expect((await readCheckout(browser, ready.checkout.id)).status).toBe(404);
    await drainJobs();
    await settleAndDrain();
    expect((await db().order.findUniqueOrThrow({ where: { id: orderId } })).state).toBe("PAID");

    await account(browser);
    expect((await open(browser, orderId)).status).toBe(404);
    expect((await readCheckout(browser, ready.checkout.id)).status).toBe(404);
    expect((await history(browser)).body).toMatchObject({ items: [], onThisBrowser: [] });
    const phone = await anotherSession(customer.customerId);
    expect((await open(phone, orderId)).status).toBe(200);
    expect(ids((await history(phone)).body.items)).toEqual([orderId]);
  });

  it("lets this browser try again when that payment fails, and opens the order to whoever pays it", async () => {
    const { browser, guest } = await guestBrowser();
    const { customer } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const orderId = await payAt(browser, ready, PHONES.fail);
    await signOut(browser);
    await drainJobs();
    await settleAndDrain();
    expect((await open(browser, orderId)).status).toBe(404);
    // The checkout page reads this first, so without it nobody could pay the bag again.
    await noDetailsLeft(browser, ready.checkout.id);
    // The order itself is as it was, for the shopper who left.
    expect(await open(await anotherSession(customer.customerId), orderId)).toMatchObject({ status: 200, body: { recipient: { name: "Test Recipient" } } });

    expect(await payAt(browser, await readyCheckout(guest, DEST_3KM, THEIRS))).toBe(orderId);
    expect((await open(browser, orderId)).status).toBe(200);
    await drainJobs();
    await settleAndDrain();
    expect(await open(browser, orderId)).toMatchObject({ status: 200, body: { state: "PAID" } });
    await onlyTheirs(orderId);
    expect((await open(await anotherSession(customer.customerId), orderId)).status).toBe(404);
  });

  /** Signs in with an e-mailed code. Returns how long the sign-in itself took, in milliseconds. */
  const signInHere = async (browser: TestBrowser, email: string) => {
    const asked = await askCode(browser, email);
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const code = await shopperCode(email);
    const started = performance.now();
    const done = await enterCode(browser, asked.body.codeId, code);
    const took = performance.now() - started;
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(Object.keys(done.body).sort()).toEqual(["customer"]);
    advanceSeconds(61);
    return took;
  };
  const signedInAs = async (browser: TestBrowser) => (await browser.call(sessionRoute.GET, "GET", "/account/session")).body.customer?.email;
  /** The error events written to the log while `work` runs. */
  const errorsLogged = async (work: () => Promise<unknown>) => {
    const output = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await work();
      return output.mock.calls.map(([line]) => (JSON.parse(String(line)) as { event: string }).event);
    } finally {
      output.mockRestore();
    }
  };

  it("closes the previous account's orders when somebody else signs in without signing out", async () => {
    const { browser, guest } = await guestBrowser();
    const [first, third] = [shopperAddress("first"), shopperAddress("third")];
    const order = await placeOrder(guest, oneLine());
    // One of the orders came to this browser by a link only, and another is the next shopper's own.
    const [linkedId, theirsId] = await copyOrder(order.id, 2) as [string, string];
    const elsewhere = await guestBrowser();
    await db().order.update({ where: { id: linkedId }, data: { guestSessionId: elsewhere.guest.id } });
    await openLink(browser, linkedId);
    const second = await account();
    await db().orderClaim.create({ data: { orderId: theirsId, customerId: second.customer.customerId, proof: "EMAIL_CODE" } });

    await signInHere(browser, first);
    for (const id of [order.id, linkedId]) expect((await claim(browser, id)).status).toBe(200);
    // The same person again changes nothing.
    await signInHere(browser, first);
    for (const id of [order.id, linkedId]) expect((await open(browser, id)).status).toBe(200);

    expect(await errorsLogged(() => signInHere(browser, second.email))).toEqual([]);
    for (const id of [order.id, linkedId]) expect((await open(browser, id)).status).toBe(404);
    expect((await open(elsewhere.browser, linkedId)).status).toBe(200);
    expect((await history(browser)).body.onThisBrowser).toEqual([]);
    expect(ids((await history(browser)).body.items)).toEqual([theirsId]);
    expect(await claims(order.id)).toMatchObject([{ revokedAt: null }]);
    // Their own order stays open in this browser itself, not only through the account.
    expect((await db().order.findUniqueOrThrow({ where: { id: theirsId } })).guestAccessRevokedAt).toBeNull();
    const signedOutHere = new TestBrowser();
    for (const [name, value] of browser.cookies) if (name !== ACCOUNT_COOKIE) signedOutHere.cookies.set(name, value);
    expect((await open(signedOutHere, theirsId)).status).toBe(200);

    // When the orders cannot be closed, the sign-in still counts, and the log says so.
    const later = await placeOrder(guest, oneLine());
    expect((await claim(browser, later.id)).status).toBe(200);
    closing.fails = true;
    expect(await errorsLogged(() => signInHere(browser, third))).toEqual(["replaced_account_not_closed"]);
    expect(await signedInAs(browser)).toBe(third);
    expect((await open(browser, later.id)).status).toBe(200);
  });

  it("does not keep a sign-in waiting for the previous account's order", async () => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    await account(browser);
    expect((await claim(browser, order.id)).status).toBe(200);
    const next = shopperAddress("next");
    let took = Infinity;
    const errors = await errorsLogged(() => transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM commerce.orders WHERE id = ${order.id}::uuid FOR UPDATE`;
      took = await signInHere(browser, next);
    }));
    expect(took).toBeLessThan(4_000);
    expect(errors).toEqual(["replaced_account_not_closed"]);
    expect(browser.cookies.has(ACCOUNT_COOKIE)).toBe(true);
    expect(await signedInAs(browser)).toBe(next);
  });

  /** Asks for a deletion code. The answer sends the deletion, as often as it is called. */
  const deletion = async (browser: TestBrowser, email: string) => {
    const asked = await browser.call(deletionCodeRoute.POST, "POST", "/account/deletion-code");
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const body = { codeId: asked.body.codeId, code: await shopperCode(email), confirm: "DELETE" };
    return () => browser.call(deletionRoute.POST, "POST", "/account/deletion", { body });
  };

  it("closes them here too when the account is deleted, all or nothing", async () => {
    const { browser, guest } = await guestBrowser();
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const orderId = await payAt(browser, ready);
    await drainJobs();
    await settleAndDrain();
    const [linkedId] = await copyOrder(orderId, 1) as [string];
    const elsewhere = await guestBrowser();
    await db().order.update({ where: { id: linkedId }, data: { guestSessionId: elsewhere.guest.id } });
    await openLink(browser, linkedId);
    const { customer, email } = await account(browser);
    for (const id of [orderId, linkedId]) expect((await claim(browser, id)).status).toBe(200);

    const remove = await deletion(browser, email);
    const nothingChanged = async () => {
      expect(await signedInAs(browser)).toBe(email);
      for (const id of [orderId, linkedId]) {
        expect(await claims(id)).toMatchObject([{ customerId: customer.customerId, revokedAt: null }]);
        expect(await db().order.findUniqueOrThrow({ where: { id } })).toMatchObject({ guestAccessRevokedAt: null });
      }
      expect(await db().orderSession.count({ where: { revokedAt: { not: null } } })).toBe(0);
    };
    // Refused while an order is not finished: that is found after the orders were closed.
    expect((await remove()).body.code).toBe("ACTION_NOT_ALLOWED");
    await nothingChanged();
    await db().order.updateMany({ data: { state: "DELIVERED" } });
    closing.fails = true;
    await errorsLogged(async () => expect((await remove()).status).toBe(500));
    await nothingChanged();
    closing.fails = false;
    expect((await remove()).status).toBe(204);

    const next = await account(browser);
    for (const id of [orderId, linkedId]) expect((await open(browser, id)).status).toBe(404);
    expect((await readCheckout(browser, ready.checkout.id)).status).toBe(404);
    expect((await history(browser)).body).toEqual({ items: [], nextCursor: null, onThisBrowser: [] });
    expect((await claim(browser, orderId)).status).toBe(404);
    expect(await db().orderClaim.count({ where: { customerId: next.customer.customerId } })).toBe(0);
    expect((await open(elsewhere.browser, linkedId)).status).toBe(200);
  });

  it("closes an unpaid order too when the account is deleted, until somebody pays the bag again", async () => {
    const { browser, guest } = await guestBrowser();
    const { email } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const orderId = await payAt(browser, await readyCheckout(guest), PHONES.fail);
    await drainJobs();
    await settleAndDrain();
    // Abandoned: the payment failed and its stock hold is over, so it does not hold up the deletion.
    expect(await db().order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ state: "AWAITING_PAYMENT", guestAccessRevokedAt: null });
    expect(await db().reservation.count({ where: { orderId, state: "ACTIVE" } })).toBe(0);
    expect((await open(browser, orderId)).status).toBe(200);
    expect((await (await deletion(browser, email))()).status).toBe(204);

    const next = await account(browser);
    expect((await open(browser, orderId)).status).toBe(404);
    expect((await history(browser)).body).toEqual({ items: [], nextCursor: null, onThisBrowser: [] });
    expect((await claim(browser, orderId)).status).toBe(404);

    expect(await payAt(browser, await readyCheckout(guest, DEST_3KM, THEIRS))).toBe(orderId);
    await drainJobs();
    await settleAndDrain();
    expect(await open(browser, orderId)).toMatchObject({ status: 200, body: { state: "PAID", recipient: { name: "Second Shopper" } } });
    expect(await claims(orderId)).toMatchObject([
      { revokedReason: "ACCOUNT_DELETED" }, { customerId: next.customer.customerId, proof: "CHECKOUT", revokedAt: null },
    ]);
  });

  const whoAmI = (browser: TestBrowser) => browser.call(sessionRoute.GET, "GET", "/account/session");
  /** The shopper's laptop, signed in to the same account. */
  const laptopOf = async (browser: TestBrowser) => anotherSession((await resolveCustomer(browser.cookies.get(ACCOUNT_COOKIE)))!.customerId);

  type Leaving = { browser: TestBrowser; email: string };
  const waysOut: [string, (here: Leaving) => Promise<unknown>][] = [
    ["signing out", async ({ browser }) => expect((await signOut(browser)).status).toBe(204)],
    ["signing out everywhere", async ({ browser }) => expect((await signOut(browser, "?everywhere=true")).status).toBe(204)],
    ["somebody else signing in", async ({ browser }) =>
      expect(await errorsLogged(() => signInHere(browser, shopperAddress("next")))).toEqual([])],
    ["deleting the account", async ({ browser, email }) => expect((await (await deletion(browser, email))()).status).toBe(204)],
    ["signing out everywhere from another browser", async ({ browser }) => {
      expect((await signOut(await laptopOf(browser), "?everywhere=true")).status).toBe(204);
      expect(await whoAmI(browser)).toMatchObject({ status: 200, body: { customer: null } });
    }],
    ["signing out everywhere from another browser before somebody else signs in", async ({ browser }) => {
      expect((await signOut(await laptopOf(browser), "?everywhere=true")).status).toBe(204);
      expect(await errorsLogged(() => signInHere(browser, shopperAddress("next")))).toEqual([]);
    }],
    ["deleting the account in another browser before somebody else signs in", async ({ browser, email }) => {
      expect((await (await deletion(await laptopOf(browser), email))()).status).toBe(204);
      expect(await errorsLogged(() => signInHere(browser, shopperAddress("next")))).toEqual([]);
    }],
    ["deleting the account in another browser", async ({ browser, email }) => {
      expect((await (await deletion(await laptopOf(browser), email))()).status).toBe(204);
      expect(await db().customerSession.count()).toBe(0);
      expect(await whoAmI(browser)).toMatchObject({ status: 200, body: { customer: null } });
    }],
  ];
  it.each(waysOut)("leaves no personal details in the checkout after %s, and keeps the bag", async (_way, leave) => {
    const { browser, guest } = await guestBrowser();
    const { email } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 2);
    // Filled in and quoted, never paid: no order exists.
    const ready = await readyCheckout(guest);
    expect((await readCheckout(browser, ready.checkout.id)).body).toMatchObject({ state: "REVIEWED", recipient: { name: "Test Recipient" } });
    // A checkout in another browser of nobody's concern.
    const other = await guestBrowser();
    await addToCart(other.guest, shop.cleanser.id, 1);
    const untouched = await readyCheckout(other.guest);
    const before = await db().checkout.findUniqueOrThrow({ where: { id: untouched.checkout.id } });

    await leave({ browser, email });
    await noDetailsLeft(browser, ready.checkout.id, 2);
    expect(await db().checkout.findUniqueOrThrow({ where: { id: untouched.checkout.id } })).toEqual(before);

    const next = (await browser.call(sessionRoute.GET, "GET", "/account/session")).body.customer ? null : await account(browser);
    const mine = await readyCheckout(guest, DEST_3KM, THEIRS);
    expect(mine.checkout.id).toBe(ready.checkout.id);
    const orderId = await payAt(browser, mine);
    await drainJobs();
    await settleAndDrain();
    expect(await open(browser, orderId)).toMatchObject({ status: 200, body: { state: "PAID", recipient: { name: THEIRS.name } } });
    await onlyTheirs(orderId);
    const saved = await claims(orderId);
    expect(saved).toMatchObject([{ proof: "CHECKOUT", revokedAt: null }]);
    if (next) expect(saved[0]!.customerId).toBe(next.customer.customerId);
  });

  const signedInCookies = (browser: TestBrowser) => [ACCOUNT_COOKIE, ACCOUNT_HINT_COOKIE].filter((name) => browser.cookies.has(name));
  /** A phone with a paid order, one that came by a link, a guest's own and a filled-in checkout, signed out from a laptop. */
  const signedOutElsewhere = async () => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const [linkedId, unsavedId] = await copyOrder(order.id, 2) as [string, string];
    const elsewhere = await guestBrowser();
    await db().order.update({ where: { id: linkedId }, data: { guestSessionId: elsewhere.guest.id } });
    await openLink(browser, linkedId);
    const { customer } = await account(browser);
    browser.cookies.set(ACCOUNT_HINT_COOKIE, "1");
    for (const id of [order.id, linkedId]) expect((await claim(browser, id)).status).toBe(200);
    await addToCart(guest, shop.cleanser.id, 2);
    const ready = await readyCheckout(guest);
    expect((await signOut(await laptopOf(browser), "?everywhere=true")).status).toBe(204);
    // The laptop cannot reach this browser: until it asks, everything is as it was.
    for (const id of [order.id, linkedId]) expect((await open(browser, id)).status).toBe(200);
    return { browser, guest, customer, savedIds: [order.id, linkedId], unsavedId, checkoutId: ready.checkout.id };
  };

  it.each([
    ["asking who is signed in", whoAmI, 200],
    ["signing out", (browser: TestBrowser) => signOut(browser), 204],
    ["signing out everywhere", (browser: TestBrowser) => signOut(browser, "?everywhere=true"), 401],
  ] as const)("leaves the account here too when its session ended elsewhere, on %s", async (_what, ask, status) => {
    const { browser, customer, savedIds, unsavedId, checkoutId } = await signedOutElsewhere();
    const token = browser.cookies.get(ACCOUNT_COOKIE)!;
    // Twice at the same time, as two tabs do.
    const tab = new TestBrowser();
    for (const [name, value] of browser.cookies) tab.cookies.set(name, value);
    const errors = await errorsLogged(async () => {
      for (const answer of await Promise.all([ask(browser), ask(tab)])) expect(answer.status).toBe(status);
    });
    expect(errors).toEqual([]);
    for (const each of [browser, tab]) expect(signedInCookies(each)).toEqual([]);
    for (const id of savedIds) expect((await open(browser, id)).status).toBe(404);
    expect((await open(browser, unsavedId)).status).toBe(200);
    await noDetailsLeft(browser, checkoutId, 2);
    // The owner keeps the orders, and nothing more is said about signing out than the laptop did.
    expect(ids((await history(await anotherSession(customer.customerId))).body.items).sort()).toEqual([...savedIds].sort());
    expect(await signedOut()).toMatchObject([{ action: "CUSTOMER_SIGNED_OUT_EVERYWHERE" }]);

    // The cookie has done its work: what a guest fills in now stays.
    const { guestSessionId } = await db().checkout.findUniqueOrThrow({ where: { id: checkoutId } });
    await readyCheckout({ id: guestSessionId, expiresAt: addSeconds(now(), 3600) }, DEST_3KM, THEIRS);
    const before = await db().checkout.findUniqueOrThrow({ where: { id: checkoutId } });
    expect((await whoAmI(browser)).body).toEqual({ customer: null });
    expect(await db().checkout.findUniqueOrThrow({ where: { id: checkoutId } })).toEqual(before);
    expect(await resolveCustomer(token)).toBeNull();
  });

  it.each(["signed out", "ran out"])("closes the account's orders when somebody else signs in after its session %s", async (how) => {
    const { browser, customer, savedIds, unsavedId, checkoutId } = await signedOutElsewhere();
    if (how === "ran out") {
      await ownerQuery("UPDATE commerce.customer_sessions SET revoked_at = NULL, created_at = now() - interval '31 days', expires_at = now() - interval '1 day'");
    }
    const next = shopperAddress("next");
    expect(await errorsLogged(() => signInHere(browser, next))).toEqual([]);
    expect(await signedInAs(browser)).toBe(next);
    for (const id of savedIds) expect((await open(browser, id)).status).toBe(404);
    expect((await open(browser, unsavedId)).status).toBe(200);
    await noDetailsLeft(browser, checkoutId, 2);
    expect(ids((await history(await anotherSession(customer.customerId))).body.items).sort()).toEqual([...savedIds].sort());
  });

  it("closes and empties nothing when the same shopper signs in again after the session ended elsewhere", async () => {
    const { browser, customer, savedIds, unsavedId, checkoutId } = await signedOutElsewhere();
    const before = await db().checkout.findUniqueOrThrow({ where: { id: checkoutId } });
    expect(await errorsLogged(() => signInHere(browser, customer.email))).toEqual([]);
    expect(await signedInAs(browser)).toBe(customer.email);
    expect(await db().checkout.findUniqueOrThrow({ where: { id: checkoutId } })).toEqual(before);
    expect(await db().order.count({ where: { guestAccessRevokedAt: { not: null } } })).toBe(0);
    expect(await db().orderSession.count({ where: { revokedAt: { not: null } } })).toBe(0);
    for (const id of [...savedIds, unsavedId]) expect((await open(browser, id)).status).toBe(200);
  });

  it("does not keep a sign-in waiting for the orders of a session that ended elsewhere", async () => {
    const { browser, savedIds } = await signedOutElsewhere();
    const next = shopperAddress("next");
    let took = Infinity;
    const errors = await errorsLogged(() => transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM commerce.orders WHERE id = ${savedIds[0]}::uuid FOR UPDATE`;
      took = await signInHere(browser, next);
    }));
    expect(took).toBeLessThan(4_000);
    expect(errors).toEqual(["replaced_account_not_closed"]);
    expect(await signedInAs(browser)).toBe(next);
  });

  it("reads no session and closes nothing on a sign-in without an earlier cookie", async () => {
    const { browser } = await guestBrowser();
    const email = shopperAddress();
    const asked = await askCode(browser, email);
    const code = await shopperCode(email);
    const { queries, error } = await captureSql(async () => expect((await enterCode(browser, asked.body.codeId, code)).status).toBe(200));
    expect(error).toBeUndefined();
    const sql = queries.map(({ query }) => query);
    expect(sql.filter((query) => query.includes("customer_sessions")).map((query) => query.slice(0, 6))).toEqual(["INSERT"]);
    expect(sql.filter((query) => /guest_sessions|checkouts|order_claims|lock_timeout/.test(query))).toEqual([]);
  });

  it.each([["", "customer_sessions"], ["?everywhere=true", "orders"]])("answers a sign-out%s that a busy row of %s holds up in a few seconds, and the shopper can try again", async (query, table) => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { email, customer } = await account(browser);
    const heldId = table === "orders" ? order.id : customer.sessionId;
    expect((await claim(browser, order.id)).status).toBe(200);
    await addToCart(guest, shop.cleanser.id, 2);
    const ready = await readyCheckout(guest);
    const row = () => db().checkout.findUniqueOrThrow({ where: { id: ready.checkout.id } });
    const before = await row();
    let took = Infinity;
    const errors = await errorsLogged(() => transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT id FROM commerce.${table} WHERE id = $1::uuid FOR UPDATE`, heldId);
      const started = performance.now();
      const refused = await signOut(browser, query);
      took = performance.now() - started;
      expect(refused).toMatchObject({ status: 409, body: { code: "CONFLICT", message: "One of your orders is being updated. Please try again in a moment." } });
      expect(refused.setCookies).toEqual([]);
    }));
    expect(took).toBeLessThan(8_000);
    expect(errors).toEqual([]);
    // Nothing has changed: still signed in, with the order and the details at checkout.
    expect(await signedInAs(browser)).toBe(email);
    expect((await open(browser, order.id)).status).toBe(200);
    expect(await row()).toEqual(before);
    expect((await signOut(browser, query)).status).toBe(204);
    expect((await open(browser, order.id)).status).toBe(404);
    await noDetailsLeft(browser, ready.checkout.id, 2);
  });

  const BUSY = { status: 409, body: { code: "CONFLICT", message: "One of your orders is being updated. Please try again in a moment." } };
  /** A phone signed in to an account with a delivered order placed there and a filled-in checkout. */
  const phoneWithOrder = async () => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    const { email, customer } = await account(browser);
    expect((await claim(browser, order.id)).status).toBe(200);
    await db().order.update({ where: { id: order.id }, data: { state: "DELIVERED" } });
    await addToCart(guest, shop.cleanser.id, 2);
    const ready = await readyCheckout(guest);
    /** With `codeUsed`, how they look after one use of the deletion code: each use counts, so that it cannot be guessed. */
    const rows = async (codeUsed = false) => [
      await db().checkout.findUniqueOrThrow({ where: { id: ready.checkout.id } }), await db().order.findUniqueOrThrow({ where: { id: order.id } }),
      await claims(order.id), await db().customerProfile.findUniqueOrThrow({ where: { id: customer.customerId } }),
      await db().customerSession.findMany({ where: { customerId: customer.customerId } }), (await db().customerCode.findMany({ where: { email }, orderBy: { id: "asc" } }))
        .map((code) => (codeUsed && code.purpose === "DELETE_ACCOUNT" ? { ...code, attempts: code.attempts + 1 } : code)),
    ];
    return { browser, email, customer, order, checkoutId: ready.checkout.id, rows };
  };
  /** Holds a row for so many seconds, as another command would. */
  const hold = (table: string, id: string, seconds: number) =>
    ownerQuery(`SELECT id FROM commerce.${table} WHERE id = '${id}' FOR UPDATE; SELECT pg_sleep(${seconds})`);

  it("keeps the orders open here after the account was deleted in another browser, because nobody knows any more whose they were", async () => {
    const { browser, email, order, checkoutId } = await phoneWithOrder();
    expect((await (await deletion(await laptopOf(browser), email))()).status).toBe(204);
    expect(await whoAmI(browser)).toMatchObject({ status: 200, body: { customer: null } });
    expect(signedInCookies(browser)).toEqual([]);
    await noDetailsLeft(browser, checkoutId, 2);
    // This phone placed the order, so it opens here as any guest's does, in no account.
    expect((await open(browser, order.id)).status).toBe(200);
    expect(await db().order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ guestAccessRevokedAt: null });
    expect(await claims(order.id)).toMatchObject([{ revokedReason: "ACCOUNT_DELETED" }]);
  });

  it.each(["orders", "customer_profiles"])("answers a deletion that a busy row of %s holds up in a few seconds, and the shopper can try again", async (table) => {
    const { browser, email, customer, order, checkoutId, rows } = await phoneWithOrder();
    const remove = await deletion(browser, email);
    const before = await rows(true);
    const holding = hold(table, table === "orders" ? order.id : customer.customerId, 7);
    await vi.waitFor(async () => expect(await holds(table)).toBeGreaterThan(0), { timeout: 5_000, interval: 25 });
    const errors = await errorsLogged(async () => expect(await remove()).toMatchObject(BUSY));
    expect(errors).toEqual([]);
    expect(await rows()).toEqual(before);
    await holding;
    // The same code still works.
    expect((await remove()).status).toBe(204);
    expect((await open(browser, order.id)).status).toBe(404);
    await noDetailsLeft(browser, checkoutId, 2);
  });

  it("answers a sign-out and a deletion that several busy rows hold up one after the other the same way", async () => {
    const leaving = [await phoneWithOrder(), await phoneWithOrder()];
    const [first, second] = leaving as [typeof leaving[0], typeof leaving[0]];
    const remove = await deletion(second!.browser, second!.email);
    const before = [await first!.rows(), await second!.rows(true)];
    // Each row is let go before the 5 seconds for it are over, but all of them take longer than a transaction may.
    const holding = leaving.flatMap(({ checkoutId, order, customer }) => [
      hold("checkouts", checkoutId, 4.5), hold("orders", order.id, 9), hold("customer_profiles", customer.customerId, 13.4), hold("customer_sessions", customer.sessionId, 17.8),
    ]);
    await vi.waitFor(async () => expect(await holds("customer_sessions")).toBeGreaterThan(1), { timeout: 5_000, interval: 25 });
    let answers: unknown[] = [];
    const errors = await errorsLogged(async () => {
      answers = await Promise.all([signOut(first!.browser, "?everywhere=true"), remove()]);
    });
    expect(answers).toMatchObject([BUSY, BUSY]);
    expect(errors).toEqual([]);
    await Promise.all(holding);
    expect([await first!.rows(), await second!.rows()]).toEqual(before);
    expect((await signOut(first!.browser, "?everywhere=true")).status).toBe(204);
    expect((await remove()).status).toBe(204);
  });

  it("leaves a payment being checked alone when the session ended elsewhere", async () => {
    const { browser, guest } = await guestBrowser();
    const { customer } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const orderId = await payAt(browser, ready);
    const rows = async () => [
      await db().checkout.findUniqueOrThrow({ where: { id: ready.checkout.id } }), await db().paymentAttempt.findMany(), await db().reservation.findMany(), await claims(orderId),
    ];
    const before = await rows();
    expect(before[0]).toMatchObject({ state: "PAYMENT_PENDING" });
    await signOut(await laptopOf(browser), "?everywhere=true");
    expect((await whoAmI(browser)).body).toEqual({ customer: null });
    expect(await rows()).toEqual(before);
    expect((await open(browser, orderId)).status).toBe(404);
    await drainJobs();
    await settleAndDrain();
    expect(await db().order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ state: "PAID", recipientName: "Test Recipient" });
    expect((await open(await anotherSession(customer.customerId), orderId)).status).toBe(200);
  });

  it("answers in time and tries again later when somebody else holds the order or the checkout", async () => {
    const { browser, savedIds, checkoutId } = await signedOutElsewhere();
    const row = () => db().checkout.findUniqueOrThrow({ where: { id: checkoutId } });
    const before = await row();
    for (const [table, id] of [["orders", savedIds[0]!], ["checkouts", checkoutId]]) {
      for (const [ask, status] of [[whoAmI, 200], [signOut, 204]] as const) {
        let took = Infinity;
        const errors = await errorsLogged(() => transaction(async (tx) => {
          await tx.$queryRawUnsafe(`SELECT id FROM commerce.${table} WHERE id = $1::uuid FOR UPDATE`, id);
          const started = performance.now();
          expect((await ask(browser)).status).toBe(status);
          took = performance.now() - started;
        }));
        expect(took).toBeLessThan(4_000);
        expect(errors).toEqual(["ended_session_not_closed"]);
        expect(signedInCookies(browser)).toHaveLength(2);
        expect(await row()).toEqual(before);
      }
    }
    expect((await whoAmI(browser)).body).toEqual({ customer: null });
    expect(signedInCookies(browser)).toEqual([]);
    for (const id of savedIds) expect((await open(browser, id)).status).toBe(404);
    await noDetailsLeft(browser, checkoutId, 2);
  });

  it("asks and changes nothing more for a guest, a live session, a malformed cookie or while accounts are off", async () => {
    const { browser, guest } = await guestBrowser();
    await addToCart(guest, shop.cleanser.id, 1);
    await readyCheckout(guest);
    /** The shopper's own tables that the answer reads or changes, and whether it opens a transaction. */
    const touched = async (status: number) => {
      const { queries, error } = await captureSql(async () => expect((await whoAmI(browser)).status).toBe(status));
      expect(error).toBeUndefined();
      return queries.flatMap(({ query }) => query.match(/customer_\w+|guest_sessions|order_\w+|checkouts|carts|^BEGIN|lock_timeout/g) ?? []);
    };
    expect(await touched(200)).toEqual([]);
    browser.cookies.set(ACCOUNT_COOKIE, "short");
    expect(await touched(200)).toEqual([]);
    expect(signedInCookies(browser)).toEqual([]);
    await account(browser);
    const live = new Set(await touched(200));
    expect([...live].sort()).toEqual(["customer_id", "customer_profiles", "customer_sessions"]);
    await signOut(await laptopOf(browser), "?everywhere=true");
    await setShopperAccountsForTests(false);
    expect(await touched(404)).toEqual([]);
    expect(browser.cookies.has(ACCOUNT_COOKIE)).toBe(true);
    expect(await db().checkout.count({ where: { state: "REVIEWED", recipientName: "Test Recipient" } })).toBe(1);
  });

  it("gives nothing back when a request of the shopper who left arrives late or again", async () => {
    const { browser, guest } = await guestBrowser();
    await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const cart = await getCartView(guest);
    const send = (route: Parameters<TestBrowser["call"]>[0], method: string, path: string, body: unknown, idempotencyKey: string, checkoutId = "") =>
      browser.call(route, method, path, { params: { checkoutId }, body, key: idempotencyKey });
    const [openKey, editKey, quoteKey] = [key(), key(), key()];
    const start = () => send(openCheckoutRoute, "POST", "/checkouts", { cartId: cart.id, expectedCartVersion: cart.version }, openKey);
    const { id, revision } = (await start()).body;
    const details = (expectedRevision: number) => ({
      expectedRevision, recipient: { name: "Aline Uwase", phone: RECIPIENT_PHONE }, destination: DEST_3KM, destinationConfirmed: "CUSTOMER_CONFIRMED",
    });
    const edit = (idempotencyKey: string, expectedRevision = revision) =>
      send(checkoutRoute.PATCH, "PATCH", `/checkouts/${id}`, details(expectedRevision), idempotencyKey, id);

    // Nothing was filled in yet when the shopper left: an edit already on its way must not land after that.
    await signOut(browser);
    expect(await edit(key())).toMatchObject({ status: 409, body: { code: "VERSION_CONFLICT" } });
    await noDetailsLeft(browser, id);

    await account(browser);
    const edited = await edit(editKey, revision + 1);
    expect(edited).toMatchObject({ status: 200, body: { recipient: { name: "Aline Uwase" } } });
    const quoteFor = (idempotencyKey: string) =>
      send(quoteRoute, "POST", `/checkouts/${id}/quotes`, { expectedRevision: edited.body.revision }, idempotencyKey, id);
    const quoted = await quoteFor(quoteKey);
    expect(quoted.status).toBe(200);
    const payBody = {
      expectedRevision: edited.body.revision, quoteId: quoted.body.id, acceptedTotalRwf: cart.subtotalRwf + quoted.body.amountRwf,
      method: "MTN_MOMO_RWA", payerPhone: PHONES.success,
    };
    await signOut(browser);

    // Late: the checkout has moved on.
    for (const late of [await edit(key(), edited.body.revision), await quoteFor(key()), await send(payRoute, "POST", `/checkouts/${id}/payments`, payBody, key(), id)]) {
      expect(late).toMatchObject({ status: 409, body: { code: "VERSION_CONFLICT" } });
    }
    // Again, with the same keys: the answer is made from the checkout as it is now.
    const again = [await start(), await edit(editKey, revision + 1), await quoteFor(quoteKey)];
    expect(again.map((r) => r.status)).toEqual([201, 200, 200]);
    for (const { body } of again.slice(0, 2)) expect(body).toMatchObject({ id, recipient: null, destination: null, quote: null });
    expect(JSON.stringify(again)).not.toMatch(/Aline|788555111|"lat"|"lng"/);
    await noDetailsLeft(browser, id);
    expect(await db().order.count()).toBe(0);
  });

  it("keeps a repeated payment request of the shopper who left closed too", async () => {
    const { browser, guest } = await guestBrowser();
    await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const payKey = key();
    const send = () => browser.call(payRoute, "POST", `/checkouts/${ready.checkout.id}/payments`, {
      params: { checkoutId: ready.checkout.id }, key: payKey,
      body: { expectedRevision: ready.checkout.revision, quoteId: ready.quote.id, acceptedTotalRwf: ready.total, method: "MTN_MOMO_RWA", payerPhone: PHONES.fail },
    });
    expect((await send()).status).toBe(202);
    await signOut(browser);
    expect((await send()).status).toBe(404);
    await drainJobs();
    await settleAndDrain();
    expect((await send()).status).toBe(404);
    await noDetailsLeft(browser, ready.checkout.id);
    expect(await db().paymentAttempt.count()).toBe(1);
  });

  it("keeps the details of a payment being checked until it succeeds, for its own account only", async () => {
    const { browser, guest } = await guestBrowser();
    const { customer } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const orderId = await payAt(browser, ready);
    const row = () => db().checkout.findUniqueOrThrow({ where: { id: ready.checkout.id } });
    const before = await row();
    expect(before.state).toBe("PAYMENT_PENDING");
    await signOut(browser);
    expect(await row()).toEqual(before);
    expect((await readCheckout(browser, ready.checkout.id)).status).toBe(404);
    await drainJobs();
    await settleAndDrain();

    expect(await db().order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ state: "PAID", recipientName: "Test Recipient", recipientPhone: RECIPIENT_PHONE });
    expect(await db().paymentReceipt.count({ where: { orderId } })).toBe(1);
    expect((await open(browser, orderId)).status).toBe(404);
    expect((await readCheckout(browser, ready.checkout.id)).status).toBe(404);
    const phone = await anotherSession(customer.customerId);
    expect(await open(phone, orderId)).toMatchObject({ status: 200, body: { state: "PAID", recipient: { name: "Test Recipient" } } });
  });

  it("never mixes two shoppers when signing out and paying cross", async () => {
    const { browser, guest } = await guestBrowser();
    const { variants: [plenty] } = await createProduct({
      sellerId: shop.seller.id, locationId: shop.location.id, dataOrigin: "SYNTHETIC_DEMO", brand: "Test Brand", description: "Test product",
      categorySlug: "skincare", slug: "plenty", title: "Plenty", variants: [{ sku: "T-PLENTY", priceRwf: 9000, lots: [{ quantity: 30 }] }],
    });
    const deadlocks = await deadlocksDuring(async () => {
      for (let round = 0; round < 20; round++) {
        startFreshRateLimitWindow(3600);
        const { customer } = await account(browser);
        await addToCart(guest, plenty!.id, 1);
        const ready = await readyCheckout(guest);
        const pay = () => browser.call(payRoute, "POST", `/checkouts/${ready.checkout.id}/payments`, {
          params: { checkoutId: ready.checkout.id },
          body: { expectedRevision: ready.checkout.revision, quoteId: ready.quote.id, acceptedTotalRwf: ready.total, method: "MTN_MOMO_RWA", payerPhone: PHONES.fail },
        });
        const leave = () => signOut(browser);
        // Both wait for the checkout at the same time, and get it in turn: the payment first in every other round.
        const payFirst = round % 2 === 0;
        const running: Promise<Awaited<ReturnType<typeof pay>>>[] = [];
        await transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM commerce.checkouts WHERE id = ${ready.checkout.id}::uuid FOR UPDATE`;
          for (const send of payFirst ? [pay, leave] : [leave, pay]) {
            running.push(send());
            await untilWaiting(running.length);
          }
        });
        const answers = await Promise.all(running);
        const [paid, left] = payFirst ? [answers[0]!, answers[1]!] : [answers[1]!, answers[0]!];
        expect(left.status).toBe(204);
        const order = await db().order.findUnique({ where: { checkoutId: ready.checkout.id } });
        expect(order !== null).toBe(payFirst);
        // A payment that started may be read before or after this browser was shut out of its order.
        if (payFirst) expect([202, 404]).toContain(paid.status);
        else expect(paid).toMatchObject({ status: 409, body: { code: "VERSION_CONFLICT" } });
        if (order) {
          expect(order).toMatchObject({ recipientName: "Test Recipient", recipientPhone: RECIPIENT_PHONE });
          expect(await claims(order.id)).toMatchObject([{ customerId: customer.customerId, revokedAt: null }]);
          expect((await open(browser, order.id)).status).toBe(404);
          await drainJobs();
          await settleAndDrain();
        }
        await noDetailsLeft(browser, ready.checkout.id, 1, plenty!.id);
        expect(await db().paymentAttempt.count({ where: { state: { in: ["CREATED", "PENDING"] } } })).toBe(0);
        const theirs = await payAt(browser, await readyCheckout(guest, DEST_3KM, THEIRS));
        await drainJobs();
        await settleAndDrain();
        expect((await db().order.findUniqueOrThrow({ where: { id: theirs } })).state).toBe("PAID");
        await onlyTheirs(theirs);
      }
    });
    expect(deadlocks).toBe(0);
  }, 120_000);

  it("keeps a cart change made while the shopper signs out, and still leaves no details", async () => {
    const { browser, guest } = await guestBrowser();
    await addToCart(guest, shop.cleanser.id, 1);
    const deadlocks = await deadlocksDuring(async () => {
      for (let round = 0; round < 20; round++) {
        startFreshRateLimitWindow(3600);
        await account(browser);
        const ready = await readyCheckout(guest);
        const quantity = 1 + ((round + 1) % 3);
        const { version } = await getCartView(guest);
        const change = () => setCartLine(guest, { variantId: shop.cleanser.id, quantity, expectedVersion: version }, key());
        const leave = async () => expect((await signOut(browser)).status).toBe(204);
        const running: Promise<unknown>[] = [];
        await transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM commerce.checkouts WHERE id = ${ready.checkout.id}::uuid FOR UPDATE`;
          for (const send of round % 2 === 0 ? [change, leave] : [leave, change]) {
            running.push(send());
            await untilWaiting(running.length);
          }
        });
        await Promise.all(running);
        await noDetailsLeft(browser, ready.checkout.id, quantity);
      }
    });
    expect(deadlocks).toBe(0);
  }, 120_000);

  it("sees a deadlock that is tried again", async () => {
    const { guest } = await guestBrowser();
    const first = await placeOrder(guest, oneLine());
    const [second] = await copyOrder(first.id, 1) as [string];
    let meet = 0;
    const both = async () => {
      meet++;
      await vi.waitFor(() => expect(meet).toBeGreaterThanOrEqual(2), { interval: 10 });
    };
    const lockInTurn = (ids: string[]) => transaction(async (tx) => {
      for (const id of ids) {
        await tx.$queryRaw`SELECT id FROM commerce.orders WHERE id = ${id}::uuid FOR UPDATE`;
        if (id === ids[0]) await both();
      }
    });
    expect(await deadlocksDuring(() => Promise.all([lockInTurn([first.id, second]), lockInTurn([second, first.id])]))).toBe(1);
  });

  it("finds this browser's checkouts by index, also in a large table and for a set-aside cart", async () => {
    const { browser, guest } = await guestBrowser();
    await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    // "Buy now" sets a cart aside; a checkout on such a cart is emptied too.
    const { expiresAt } = await db().cart.findFirstOrThrow({ where: { guestSessionId: guest.id } });
    const parked = await db().cart.create({ data: { guestSessionId: guest.id, state: "PARKED", expiresAt } });
    const aside = await db().checkout.create({ data: { cartId: parked.id, guestSessionId: guest.id, expiresAt, recipientName: "Test Recipient", recipientPhone: RECIPIENT_PHONE } });
    await ownerQuery(`
      WITH s AS (INSERT INTO commerce.guest_sessions (token_hash, expires_at)
                 SELECT 'plan-' || n, now() + interval '1 day' FROM generate_series(1, 5000) n RETURNING id),
           c AS (INSERT INTO commerce.carts (guest_session_id, state, expires_at, updated_at)
                 SELECT id, 'ACTIVE', now() + interval '1 day', now() FROM s RETURNING id, guest_session_id)
      INSERT INTO commerce.checkouts (cart_id, guest_session_id, state, expires_at, updated_at)
      SELECT id, guest_session_id, 'EDITING', now() + interval '1 day', now() FROM c`);
    await ownerQuery("ANALYZE commerce.carts, commerce.checkouts");
    const { queries, error } = await captureSql(() => signOut(browser));
    expect(error).toBeUndefined();
    const read = queries.find(({ query }) => /SELECT id, state FROM commerce\.checkouts/.test(query))!;
    const plan = await explainPlan(read);
    for (const index of ["carts_guest_session_id_state_idx", "checkouts_one_open_per_cart"]) expect(planReadsIndex(plan, index), plan.text).toBe(true);
    expect(plan.nodes.filter((node) => node.type === "Seq Scan"), plan.text).toEqual([]);
    for (const id of [ready.checkout.id, aside.id]) expect(await db().checkout.findUniqueOrThrow({ where: { id } })).toMatchObject(BLANK);
    expect(await db().checkout.count({ where: { revision: { gt: 1 } } })).toBe(2);
  });

  it("finds an order's latest claim by index when it is paid again, also in a large table", async () => {
    const { browser, guest } = await guestBrowser();
    const { customer } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const orderId = await payAt(browser, await readyCheckout(guest), PHONES.fail);
    await drainJobs();
    await settleAndDrain();
    // 3,000 more orders, each with two claims that ended and one that is active.
    await ownerQuery(`
      WITH n AS (SELECT g, gen_random_uuid() AS order_id, gen_random_uuid() AS checkout_id FROM generate_series(1, 3000) g),
           c AS (INSERT INTO commerce.checkouts SELECT (jsonb_populate_record(NULL::commerce.checkouts, to_jsonb(t) || jsonb_build_object('id', n.checkout_id, 'state', 'CONVERTED'))).*
                   FROM n, commerce.checkouts t JOIN commerce.orders o ON o.checkout_id = t.id WHERE o.id = $1::uuid)
      INSERT INTO commerce.orders SELECT (jsonb_populate_record(NULL::commerce.orders,
                    to_jsonb(o) || jsonb_build_object('id', n.order_id, 'checkout_id', n.checkout_id, 'reference', 'PLAN-' || n.g))).*
        FROM n, commerce.orders o WHERE o.id = $1::uuid`, [orderId]);
    await ownerQuery(`
      INSERT INTO commerce.order_claims (order_id, customer_id, proof, revoked_at, revoked_reason)
      SELECT o.id, $2::uuid, 'CHECKOUT', CASE WHEN k > 0 THEN now() - k * interval '1 hour' END, CASE WHEN k > 0 THEN 'ACCESS_REISSUED' END
        FROM commerce.orders o CROSS JOIN generate_series(0, 2) k WHERE o.id <> $1::uuid`, [orderId, customer.customerId]);
    await ownerQuery("ANALYZE commerce.order_claims");
    const again = await readyCheckout(guest);
    const { queries, error } = await captureSql(() => payAt(browser, again, PHONES.fail));
    expect(error).toBeUndefined();
    const lookup = queries.filter(({ query }) => /FROM "commerce"\."order_claims".*ORDER BY .*"revoked_at"\s*DESC NULLS FIRST/.test(query));
    expect(lookup).toHaveLength(1);
    const plan = await explainPlan(lookup[0]!);
    expect(planReadsIndex(plan, "order_claims_order_id_revoked_at_idx"), plan.text).toBe(true);
    // The index gives the order too, so nothing is sorted.
    expect(plan.nodes.filter((node) => ["Seq Scan", "Sort", "Incremental Sort"].includes(node.type)), plan.text).toEqual([]);
  });

  it("brings the checkout details back when a deletion is refused", async () => {
    const { browser, guest } = await guestBrowser();
    const paid = await placeOrder(guest, oneLine());
    const { email } = await account(browser);
    expect((await claim(browser, paid.id)).status).toBe(200);
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const before = await db().checkout.findUniqueOrThrow({ where: { id: ready.checkout.id } });
    expect(before).toMatchObject({ state: "REVIEWED", recipientName: "Test Recipient" });
    // The paid order is not delivered yet. That is found after the checkout was emptied.
    expect((await (await deletion(browser, email))()).body.code).toBe("ACTION_NOT_ALLOWED");
    expect(await db().checkout.findUniqueOrThrow({ where: { id: ready.checkout.id } })).toEqual(before);
    expect((await db().deliveryQuote.findUniqueOrThrow({ where: { id: ready.quote.id } })).state).toBe("VALID");
    expect(await readCheckout(browser, ready.checkout.id)).toMatchObject({ status: 200, body: { quoteId: ready.quote.id, recipient: { name: "Test Recipient" } } });
    await payAt(browser, ready);
  });

  it("keeps the two shoppers apart when staff work on the order that was left", async () => {
    const { browser, guest } = await guestBrowser();
    const { customer } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const orderId = await payAt(browser, ready, PHONES.fail);
    await drainJobs();
    await settleAndDrain();
    const staff = await staffIdentity("ADMIN");
    const version = async () => (await db().order.findUniqueOrThrow({ where: { id: orderId } })).version;
    // Until the shopper leaves, staff may ask for the payment again.
    const requoted = await requoteStaffOrder(staff, orderId, await version(), key(), null);
    const asked = {
      version: await version(), key: key(),
      body: { expectedRevision: requoted.expectedRevision, quoteId: requoted.quoteId, acceptedTotalRwf: requoted.totalRwf, method: "MTN_MOMO_RWA" as const, payerPhone: PHONES.fail },
    };
    const first = await requestStaffPayment(staff, orderId, asked.version, asked.body, asked.key, null);
    expect(first.replayed).toBe(false);
    await drainJobs();
    await settleAndDrain();
    expect(await staffPaymentReadiness(orderId)).toEqual({ kind: "NEEDS_QUOTE" });
    await signOut(browser);
    // The accepted request, sent again, still gets its own answer.
    expect(await requestStaffPayment(staff, orderId, asked.version, asked.body, asked.key, null)).toEqual({ attemptId: first.attemptId, replayed: true });

    const editRecipient = async (name: string) => applyOrderCommand(staff, orderId, {
      action: "EDIT_RECIPIENT", expectedVersion: await version(), reason: "Asked by phone", name, phone: RECIPIENT_PHONE, email: "aline@example.com", landmark: "", instructions: "",
    }, key(), null);
    await editRecipient("Aline U.");
    expect((await db().order.findUniqueOrThrow({ where: { id: orderId } })).recipientName).toBe("Aline U.");
    await noDetailsLeft(browser, ready.checkout.id);

    // The next person fills in the same checkout. Nothing staff do for the first shopper's order reaches it.
    const mine = await readyCheckout(guest, DEST_3KM, THEIRS);
    const row = () => db().checkout.findUniqueOrThrow({ where: { id: ready.checkout.id } });
    const before = await row();
    await editRecipient("Aline Uwase");
    await applyOrderCommand(staff, orderId, { action: "OVERRIDE_DELIVERY_FEE", expectedVersion: await version(), reason: "Agreed by phone", deliveryRwf: 900 }, key(), null);
    expect(await row()).toEqual(before);
    expect((await db().deliveryQuote.findUniqueOrThrow({ where: { id: mine.quote.id } })).state).toBe("VALID");
    // Nor may the first shopper's order, still in their account, be charged with the next person's details.
    expect(await staffPaymentReadiness(orderId)).toEqual({ kind: "CUSTOMER_SIGNED_OUT" });
    await expect(requoteStaffOrder(staff, orderId, await version(), key(), null)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    const body = { expectedRevision: mine.checkout.revision, quoteId: mine.quote.id, acceptedTotalRwf: mine.total, method: "MTN_MOMO_RWA" as const, payerPhone: PHONES.success };
    await expect(requestStaffPayment(staff, orderId, await version(), body, key(), null)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect((await open(await anotherSession(customer.customerId), orderId)).body.recipient.name).toBe("Aline Uwase");

    expect(await payAt(browser, mine)).toBe(orderId);
    await onlyTheirs(orderId);
    expect(await staffPaymentReadiness(orderId)).toEqual({ kind: "UNAVAILABLE" });
  });

  it("refuses a staff payment request when the customer signs out after staff read the order", async () => {
    const { browser, guest } = await guestBrowser();
    await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const orderId = await payAt(browser, await readyCheckout(guest), PHONES.fail);
    await drainJobs();
    await settleAndDrain();
    const staff = await staffIdentity("ADMIN");
    const { version } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    const seen = await requoteStaffOrder(staff, orderId, version, key(), null);
    const ask = () => requestStaffPayment(staff, orderId, version, {
      expectedRevision: seen.expectedRevision, quoteId: seen.quoteId, acceptedTotalRwf: seen.totalRwf, method: "MTN_MOMO_RWA", payerPhone: PHONES.success,
    }, key(), null).then(() => "accepted", (error: { code: string }) => error.code);
    const before = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    const { checkoutId } = before;

    // The closest it can get: staff's request has read the order as open, and then waits behind the sign-out.
    let left: Promise<{ status: number }>, asked: Promise<string>;
    await transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM commerce.checkouts WHERE id = ${checkoutId}::uuid FOR UPDATE`;
      left = signOut(browser);
      await untilWaiting(1);
      asked = ask();
      await untilWaiting(2);
    });
    expect((await left!).status).toBe(204);
    expect(await asked!).toBe("VERSION_CONFLICT");
    // And from the page that was read before, also once the next person has filled in their details.
    expect(await ask()).toBe("VERSION_CONFLICT");
    await noDetailsLeft(browser, checkoutId);
    await readyCheckout(guest, DEST_3KM, THEIRS);
    expect(await ask()).toBe("VERSION_CONFLICT");
    expect(await db().paymentAttempt.count()).toBe(1);
    expect(await db().order.findUniqueOrThrow({ where: { id: orderId } })).toEqual({ ...before, guestAccessRevokedAt: expect.any(Date), updatedAt: expect.any(Date) });
  });

  /** Order alerts on, with a push service that only takes notes. Returns the devices it wrote to. */
  const alertsOn = async () => {
    vi.spyOn(mobile, "vapid").mockReturnValue({ publicKey: "simulated", privateKey: "simulated", subject: "mailto:test@example.test" });
    const send = vi.spyOn(delivery, "sendAlert").mockResolvedValue(true);
    const staff = await staffIdentity("ADMIN");
    const current = await getSettings(staff);
    await updateSettings(staff, { expectedVersion: current.version, settings: { ...current, pwaPush: true }, reason: "Test order alerts" }, key(), null);
    return { sentTo: (endpoint: string) => send.mock.calls.filter((call) => JSON.stringify(call).includes(endpoint)).length };
  };
  const device = () => ({
    endpoint: `https://web.push.apple.com/${randomUUID()}`,
    keys: { auth: randomBytes(16).toString("base64url"), p256dh: createECDH("prime256v1").generateKeys().toString("base64url") },
  });
  const askToCancel = async (browser: TestBrowser, orderId: string) => {
    const { version } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    const asked = await browser.call(cancellationRoute.POST, "POST", `/orders/${orderId}/cancellation-requests`, {
      params: { orderId }, body: { expectedVersion: version, reason: "Not needed any more" },
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    return asked.body.id as string;
  };
  /** The first shopper's payment failed. Their own phone gets the order's alerts, and they asked to cancel. */
  const unpaidWithRequest = async (payerPhone: string = PHONES.fail) => {
    const alerts = await alertsOn();
    const { browser, guest } = await guestBrowser();
    const { customer, email } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const orderId = await payAt(browser, await readyCheckout(guest), payerPhone);
    await drainJobs();
    await settleAndDrain();
    const phone = await anotherSession(customer.customerId);
    const theirDevice = device();
    const viewer = { guestSession: null, orderSessionTokens: [], customer: await resolveCustomer(phone.cookies.get(ACCOUNT_COOKIE)!) };
    await enroll(viewer, { orderId, subscription: theirDevice, locale: "en" });
    return { alerts, browser, guest, customer, email, orderId, phone, theirDevice, requestId: await askToCancel(phone, orderId) };
  };
  const closings = () => db().auditEvent.findMany({ where: { action: "CANCELLATION_REQUEST_CLOSED" } });

  it.each([
    ["another account pays after a sign-out", "sign-out", true],
    ["a guest pays after a sign-out", "sign-out", false],
    ["another account pays after a deletion", "deletion", true],
    ["a guest pays after a deletion", "deletion", false],
  ] as const)("carries neither the cancellation request nor the alerts over when %s", async (_who, way, withAccount) => {
    const { alerts, browser, guest, customer, email, orderId, phone, theirDevice, requestId } = await unpaidWithRequest();
    await (way === "sign-out" ? signOut(browser) : (await deletion(browser, email))());
    // Signing out alone ends neither: it is still the first shopper's order. Without the account nobody follows it.
    const deleted = way === "deletion";
    expect((await db().operation.findUniqueOrThrow({ where: { id: requestId } })).state).toBe(deleted ? "FAILED" : "PENDING");
    const next = withAccount ? await account(browser) : null;
    expect(await payAt(browser, await readyCheckout(guest, DEST_3KM, THEIRS))).toBe(orderId);

    expect(await db().operation.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({ state: "FAILED", resolvedAt: expect.any(Date) });
    expect(await closings()).toMatchObject([{
      actorType: "CUSTOMER", actorId: deleted ? customer.customerId : next?.customer.customerId ?? null, entityType: "order", entityId: orderId,
      afterSummary: { reason: deleted ? "ACCOUNT_DELETED" : "PAID_BY_SOMEBODY_ELSE", requests: 1 },
    }]);
    const mine = device();
    const sessions = { guestSession: guest, orderSessionTokens: [], customer: null };
    await enroll(sessions, { orderId, subscription: mine, locale: "en" });
    await drainJobs();
    await settleAndDrain();
    // Paid, with nothing said about a request the payer never made, and their own can be made.
    expect(await open(browser, orderId)).toMatchObject({ status: 200, body: { state: "PAID", cancellationRequest: null, canRequestCancellation: true } });
    expect(alerts.sentTo(mine.endpoint)).toBeGreaterThan(0);
    expect(alerts.sentTo(theirDevice.endpoint)).toBe(0);
    expect((await open(phone, orderId)).status).toBe(404);
    const own = await askToCancel(browser, orderId);
    expect(own).not.toBe(requestId);
    expect((await open(browser, orderId)).body.cancellationRequest).toMatchObject({ operationId: own, state: "PENDING" });
  });

  /** Alerts of the order that still have a device to go to. */
  const alertsLeft = (orderId: string) => db().pushEnrollment.count({ where: { orderId, subscription: { not: null } } });

  it.each([["another account", true], ["a guest", false]] as const)(
    "carries neither over either when the account was deleted on another device and %s pays here", async (_who, withAccount) => {
      // `phone` is the shopper's other device: it never held the guest session of the shared `browser`.
      const { alerts, browser, guest, customer, email, orderId, phone, theirDevice, requestId } = await unpaidWithRequest();
      expect((await (await deletion(phone, email))()).status).toBe(204);
      expect(await db().operation.findUniqueOrThrow({ where: { id: requestId } })).toMatchObject({ state: "FAILED", resolvedAt: expect.any(Date) });
      expect(await alertsLeft(orderId)).toBe(0);
      const by = { actorType: "CUSTOMER", actorId: customer.customerId, entityType: "order", entityId: orderId };
      expect(await closings()).toMatchObject([{ ...by, afterSummary: { reason: "ACCOUNT_DELETED", requests: 1 } }]);
      expect(await db().auditEvent.findMany({ where: { action: "ORDER_ALERTS_ENDED" } })).toMatchObject([{ ...by, afterSummary: { reason: "ACCOUNT_DELETED", devices: 1 } }]);
      // Staff read why in the order's history.
      const why = "The shopper deleted their account before this order was paid.";
      const { audit } = await getStaffOrder(await staffIdentity("SUPPORT"), orderId);
      for (const action of ["CANCELLATION_REQUEST_CLOSED", "ORDER_ALERTS_ENDED"]) expect(audit).toContainEqual(expect.objectContaining({ action, reason: why }));

      if (withAccount) await account(browser);
      expect(await payAt(browser, await readyCheckout(guest, DEST_3KM, THEIRS))).toBe(orderId);
      await drainJobs();
      await settleAndDrain();
      expect(await open(browser, orderId)).toMatchObject({ status: 200, body: { state: "PAID", cancellationRequest: null, canRequestCancellation: true } });
      expect(alerts.sentTo(theirDevice.endpoint)).toBe(0);
      expect(await closings()).toHaveLength(1);
    });

  it("leaves the request and the alerts alone when the deletion is refused, and those of other people's orders always", async () => {
    const { customer, email, orderId, phone, requestId } = await unpaidWithRequest();
    const stranger = await guestBrowser();
    await addToCart(stranger.guest, shop.cleanser.id, 1);
    const theirOrder = await payAt(stranger.browser, await readyCheckout(stranger.guest), PHONES.fail);
    await drainJobs();
    await settleAndDrain();
    const theirRequest = await askToCancel(stranger.browser, theirOrder);
    const paid = await placeOrder((await guestBrowser()).guest, oneLine());
    await db().orderClaim.create({ data: { orderId: paid.id, customerId: customer.customerId, proof: "CHECKOUT" } });
    const state = async (id: string) => (await db().operation.findUniqueOrThrow({ where: { id } })).state;

    expect((await (await deletion(phone, email))()).body.code).toBe("ACTION_NOT_ALLOWED");
    expect([await state(requestId), await alertsLeft(orderId), await closings()]).toEqual(["PENDING", 1, []]);
    await db().order.update({ where: { id: paid.id }, data: { state: "DELIVERED" } });
    advanceSeconds(61);
    expect((await (await deletion(phone, email))()).status).toBe(204);
    expect([await state(requestId), await alertsLeft(orderId), await state(theirRequest)]).toEqual(["FAILED", 0, "PENDING"]);
  });

  it("ends the requests of unpaid orders on two devices, and closes only the one on the device that deletes", async () => {
    const { browser, guest } = await guestBrowser();
    const { customer, email } = await account(browser);
    const other = await guestBrowser();
    await anotherSession(customer.customerId, other.browser);
    const orders: { orderId: string; requestId: string }[] = [];
    for (const here of [{ browser, guest }, other]) {
      await addToCart(here.guest, shop.cleanser.id, 1);
      const orderId = await payAt(here.browser, await readyCheckout(here.guest), PHONES.fail);
      await drainJobs();
      await settleAndDrain();
      orders.push({ orderId, requestId: await askToCancel(here.browser, orderId) });
    }
    expect((await (await deletion(browser, email))()).status).toBe(204);
    const [mine, elsewhere] = await Promise.all(orders.map(async ({ orderId, requestId }) => ({
      request: (await db().operation.findUniqueOrThrow({ where: { id: requestId } })).state,
      closed: (await db().order.findUniqueOrThrow({ where: { id: orderId } })).guestAccessRevokedAt,
    })));
    expect(mine).toEqual({ request: "FAILED", closed: expect.any(Date) });
    expect(elsewhere).toEqual({ request: "FAILED", closed: null });
  });

  /** The first shopper's payment has no answer yet, its stock hold is over, and they deleted the account elsewhere. */
  const deletedWhilePaying = async () => {
    const first = await unpaidWithRequest(PHONES.neverSettles);
    const staff = await staffIdentity("ADMIN");
    const { expiresAt } = await db().reservation.findFirstOrThrow({ where: { orderId: first.orderId } });
    advanceSeconds((expiresAt.getTime() - now().getTime()) / 1000 + 1);
    await drainJobs();
    const attempt = await db().paymentAttempt.findFirstOrThrow({ where: { orderId: first.orderId } });
    expect(attempt.state).toBe("PENDING");
    expect((await (await deletion(first.phone, first.email))()).status).toBe(204);
    expect((await getStaffOrder(staff, first.orderId)).cancellationRequest).toMatchObject({ operationId: first.requestId });
    expect(await alertsLeft(first.orderId)).toBe(1);
    expect(await closings()).toEqual([]);
    return { ...first, attempt, staff };
  };

  it("lets staff still see the request when the deleted shopper's payment succeeds after all", async () => {
    const { alerts, attempt, orderId, requestId, staff, theirDevice } = await deletedWhilePaying();
    expect(await applyVerifiedSuccess(attempt.id, {
      amountRwf: Number(attempt.amountRwf), currency: "RWF", providerTransactionId: "late", providerStatus: "COMPLETED", evidenceRef: "late",
    })).toBe("APPLIED");
    await drainJobs();
    expect(await getStaffOrder(staff, orderId)).toMatchObject({ state: "PAID", cancellationRequest: { operationId: requestId } });
    expect(alerts.sentTo(theirDevice.endpoint)).toBeGreaterThan(0);
  });

  it.each([["another account", true], ["a guest", false]] as const)(
    "does not carry it over when that payment fails and %s pays, whose own request then stays", async (_who, withAccount) => {
      const { alerts, attempt, browser, guest, orderId, requestId, staff, theirDevice } = await deletedWhilePaying();
      await applyVerifiedFailure(attempt.id, { failureCode: "PAYER_DECLINED", providerStatus: "FAILED" });
      expect((await getStaffOrder(staff, orderId)).cancellationRequest).toMatchObject({ operationId: requestId });

      if (withAccount) await account(browser);
      expect(await payAt(browser, await readyCheckout(guest, DEST_3KM, THEIRS), PHONES.fail)).toBe(orderId);
      expect((await db().operation.findUniqueOrThrow({ where: { id: requestId } })).state).toBe("FAILED");
      expect(await closings()).toMatchObject([{ afterSummary: { reason: "PAID_BY_SOMEBODY_ELSE" }, reason: "Somebody else paid for this order afterwards." }]);
      await drainJobs();
      await settleAndDrain();
      const mine = device();
      await enroll({ guestSession: guest, orderSessionTokens: [], customer: null }, { orderId, subscription: mine, locale: "en" });
      const own = await askToCancel(browser, orderId);
      // Paying again is the same shopper's retry.
      expect(await payAt(browser, await readyCheckout(guest, DEST_3KM, THEIRS))).toBe(orderId);
      await drainJobs();
      await settleAndDrain();
      expect(await open(browser, orderId)).toMatchObject({ status: 200, body: { state: "PAID", cancellationRequest: { operationId: own, state: "PENDING" } } });
      expect(alerts.sentTo(mine.endpoint)).toBeGreaterThan(0);
      expect(alerts.sentTo(theirDevice.endpoint)).toBe(0);
      expect(await closings()).toHaveLength(1);
    });

  it("ends the first shopper's claim too when accounts were switched off before the next person pays", async () => {
    const { alerts, browser, guest, customer, orderId, phone, theirDevice, requestId } = await unpaidWithRequest();
    await signOut(browser);
    await setShopperAccountsForTests(false);
    expect(await payAt(browser, await readyCheckout(guest, DEST_3KM, THEIRS))).toBe(orderId);
    await drainJobs();
    await settleAndDrain();
    await onlyTheirs(orderId);
    await setShopperAccountsForTests(true);
    expect((await open(phone, orderId)).status).toBe(404);
    expect((await history(phone)).body.items).toEqual([]);
    expect(await claims(orderId)).toMatchObject([{ customerId: customer.customerId, revokedReason: "CHECKOUT_RETRIED" }]);
    expect((await db().operation.findUniqueOrThrow({ where: { id: requestId } })).state).toBe("FAILED");
    expect(alerts.sentTo(theirDevice.endpoint)).toBe(0);
    expect(await open(browser, orderId)).toMatchObject({ status: 200, body: { state: "PAID", cancellationRequest: null } });
  });

  it("keeps the first shopper's order as it was when the next payment is refused for stock", async () => {
    const { browser, guest, customer, orderId, phone, requestId } = await unpaidWithRequest();
    await signOut(browser);
    const ready = await readyCheckout(guest, DEST_3KM, THEIRS);
    const before = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    // The last unit goes while the payment waits for the stock: by then the claim and the order were already changed.
    let paying!: ReturnType<TestBrowser["call"]>;
    await transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM commerce.inventory_lots WHERE variant_id = ${shop.cleanser.id}::uuid ORDER BY id FOR UPDATE`;
      paying = browser.call(payRoute, "POST", `/checkouts/${ready.checkout.id}/payments`, {
        params: { checkoutId: ready.checkout.id },
        body: { expectedRevision: ready.checkout.revision, quoteId: ready.quote.id, acceptedTotalRwf: ready.total, method: "MTN_MOMO_RWA", payerPhone: PHONES.success },
      });
      await untilWaiting(1);
      await tx.inventoryLot.updateMany({ where: { variantId: shop.cleanser.id }, data: { isActive: false } });
    });
    expect(await paying).toMatchObject({ status: 409, body: { code: "STOCK_CHANGED" } });
    expect((await db().operation.findUniqueOrThrow({ where: { id: requestId } })).state).toBe("PENDING");
    expect(await alertsLeft(orderId)).toBe(1);
    expect(await claims(orderId)).toMatchObject([{ customerId: customer.customerId, revokedAt: null }]);
    expect(await db().order.findUniqueOrThrow({ where: { id: orderId } })).toEqual(before);
    expect(await open(phone, orderId)).toMatchObject({ status: 200, body: { recipient: { name: "Test Recipient" }, cancellationRequest: { operationId: requestId, state: "PENDING" } } });
    expect(await closings()).toEqual([]);
  });

  /** Two requests that wait for the same order's checkout or row, and get it in the given turn. */
  const inTurn = async (orderId: string, lock: "checkouts" | "orders", sends: (() => Promise<unknown>)[]) => {
    const { checkoutId } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    const running: Promise<unknown>[] = [];
    await transaction(async (tx) => {
      if (lock === "checkouts") await tx.$queryRaw`SELECT id FROM commerce.checkouts WHERE id = ${checkoutId}::uuid FOR UPDATE`;
      else await tx.$queryRaw`SELECT id FROM commerce.orders WHERE id = ${orderId}::uuid FOR UPDATE`;
      for (const send of sends) {
        running.push(send());
        await untilWaiting(running.length);
      }
    });
    await Promise.all(running);
  };

  it.each([
    ["the sign-out here", "sign-out", false],
    ["the deletion here", "deletion", false],
    ["the deletion on another device", "deletion", true],
  ] as const)("makes no cancellation request that waited behind %s", async (_what, way, fromOtherDevice) => {
    const { browser, guest } = await guestBrowser();
    const { customer, email } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const orderId = await payAt(browser, await readyCheckout(guest), PHONES.fail);
    await drainJobs();
    await settleAndDrain();
    const asking = fromOtherDevice ? await anotherSession(customer.customerId) : browser;
    const remove = way === "deletion" ? await deletion(browser, email) : () => signOut(browser);
    const { version } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    let left = 0;
    let asked: Awaited<ReturnType<TestBrowser["call"]>> | undefined;
    await inTurn(orderId, "checkouts", [
      async () => { left = (await remove()).status; },
      async () => {
        asked = await asking.call(cancellationRoute.POST, "POST", `/orders/${orderId}/cancellation-requests`, {
          params: { orderId }, body: { expectedVersion: version, reason: "Not needed any more" },
        });
      },
    ]);
    expect([left, asked!.status]).toEqual([204, 404]);
    expect(await db().operation.count({ where: { orderId } })).toBe(0);
    expect(await db().auditEvent.count({ where: { action: "CANCELLATION_REQUESTED" } })).toBe(0);
  });

  const plentyOfStock = async () => (await createProduct({
    sellerId: shop.seller.id, locationId: shop.location.id, dataOrigin: "SYNTHETIC_DEMO", brand: "Test Brand", description: "Test product",
    categorySlug: "skincare", slug: "plenty", title: "Plenty", variants: [{ sku: "T-PLENTY", priceRwf: 9000, lots: [{ quantity: 30 }] }],
  })).variants[0]!.id;

  it("never lets staff cancel the next payer's order on the request of the shopper before them", async () => {
    const { browser, guest } = await guestBrowser();
    const plenty = await plentyOfStock();
    const staff = await staffIdentity("ADMIN");
    const deadlocks = await deadlocksDuring(async () => {
      for (let round = 0; round < 20; round++) {
        startFreshRateLimitWindow(3600);
        const { customer } = await account(browser);
        await addToCart(guest, plenty, 1);
        const orderId = await payAt(browser, await readyCheckout(guest), PHONES.fail);
        await drainJobs();
        await settleAndDrain();
        const requestId = await askToCancel(browser, orderId);
        await signOut(browser);
        const ready = await readyCheckout(guest, DEST_3KM, THEIRS);
        const { version } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
        let paid!: Awaited<ReturnType<TestBrowser["call"]>>;
        let cancelled = "";
        const pay = async () => {
          paid = await browser.call(payRoute, "POST", `/checkouts/${ready.checkout.id}/payments`, {
            params: { checkoutId: ready.checkout.id },
            body: { expectedRevision: ready.checkout.revision, quoteId: ready.quote.id, acceptedTotalRwf: ready.total, method: "MTN_MOMO_RWA", payerPhone: PHONES.success },
          });
        };
        const cancel = async () => {
          cancelled = await applyOrderCommand(staff, orderId, { action: "CANCEL", expectedVersion: version, reason: "Customer asked" }, key(), null)
            .then(() => "done", (error: { code: string }) => error.code);
        };
        const payFirst = round % 2 === 0;
        await inTurn(orderId, "checkouts", payFirst ? [pay, cancel] : [cancel, pay]);
        const request = await db().operation.findUniqueOrThrow({ where: { id: requestId } });
        if (payFirst) {
          expect([paid.status, cancelled, request.state]).toEqual([202, "VERSION_CONFLICT", "FAILED"]);
          await drainJobs();
          await settleAndDrain();
          expect((await db().order.findUniqueOrThrow({ where: { id: orderId } })).state).toBe("PAID");
          await onlyTheirs(orderId);
        } else {
          expect([paid.status, cancelled, request.state]).toEqual([409, "done", "SUCCEEDED"]);
          expect(await claims(orderId)).toMatchObject([{ customerId: customer.customerId, revokedAt: null }]);
          expect(await db().order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ state: "CANCELLED", recipientName: "Test Recipient" });
        }
      }
    });
    expect(deadlocks).toBe(0);
    expect(await closings()).toHaveLength(10);
  }, 120_000);

  it("deletes an account elsewhere while the next person pays here, in either turn", async () => {
    const { browser, guest } = await guestBrowser();
    const plenty = await plentyOfStock();
    const deadlocks = await deadlocksDuring(async () => {
      for (let round = 0; round < 20; round++) {
        startFreshRateLimitWindow(3600);
        const { customer, email } = await account(browser);
        await addToCart(guest, plenty, 1);
        const orderId = await payAt(browser, await readyCheckout(guest), PHONES.fail);
        await drainJobs();
        await settleAndDrain();
        const requestId = await askToCancel(browser, orderId);
        const remove = await deletion(await anotherSession(customer.customerId), email);
        browser.cookies.delete(ACCOUNT_COOKIE);
        const ready = await readyCheckout(guest, DEST_3KM, THEIRS);
        const pay = async () => expect(await payAt(browser, ready)).toBe(orderId);
        const leave = async () => expect((await remove()).status).toBe(204);
        const payFirst = round % 2 === 0;
        await inTurn(orderId, "orders", payFirst ? [pay, leave] : [leave, pay]);
        expect((await db().operation.findUniqueOrThrow({ where: { id: requestId } })).state).toBe("FAILED");
        expect(await claims(orderId)).toMatchObject([{ revokedReason: payFirst ? "CHECKOUT_RETRIED" : "ACCOUNT_DELETED" }]);
        await drainJobs();
        await settleAndDrain();
        expect(await open(browser, orderId)).toMatchObject({ status: 200, body: { state: "PAID", cancellationRequest: null } });
      }
    });
    expect(deadlocks).toBe(0);
    expect((await closings()).map((event) => (event.afterSummary as { reason: string }).reason).sort()).toEqual([
      ...Array(10).fill("ACCOUNT_DELETED"), ...Array(10).fill("PAID_BY_SOMEBODY_ELSE"),
    ]);
  }, 120_000);

  it("keeps the payer's own cancellation request and alerts when they pay again, also after signing in again", async () => {
    const { alerts, browser, guest, customer, orderId, theirDevice, requestId } = await unpaidWithRequest();
    expect(await payAt(browser, await readyCheckout(guest), PHONES.fail)).toBe(orderId);
    await drainJobs();
    await settleAndDrain();
    await signOut(browser);
    await anotherSession(customer.customerId, browser);
    expect(await payAt(browser, await readyCheckout(guest))).toBe(orderId);
    await drainJobs();
    await settleAndDrain();
    expect(await open(browser, orderId)).toMatchObject({ body: { state: "PAID", cancellationRequest: { operationId: requestId, state: "PENDING" }, canRequestCancellation: false } });
    expect(alerts.sentTo(theirDevice.endpoint)).toBeGreaterThan(0);
    expect(await closings()).toEqual([]);
  });

  it("leaves a guest's own checkout as it is when a payment fails", async () => {
    const { browser, guest } = await guestBrowser();
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const orderId = await payAt(browser, ready, PHONES.fail);
    // Without an account nothing is left, so signing out changes nothing.
    expect((await signOut(browser)).status).toBe(204);
    await drainJobs();
    await settleAndDrain();
    expect((await open(browser, orderId)).status).toBe(200);
    expect(await readCheckout(browser, ready.checkout.id)).toMatchObject({ status: 200, body: {
      state: "EDITING", revision: ready.checkout.revision, recipient: { name: "Test Recipient", phone: RECIPIENT_PHONE }, destinationConfirmed: true,
      orderId, lastAttempt: { state: "FAILED" },
    } });
    expect(await signedOut()).toEqual([]);
  });

  it("never offers an order that is saved to somebody", async () => {
    const { browser, guest } = await guestBrowser();
    const order = await placeOrder(guest, oneLine());
    await account(browser);
    expect(ids((await history(browser)).body.onThisBrowser)).toEqual([order.id]);
    const friend = await account();
    await openLink(friend.browser, order.id);
    expect((await claim(friend.browser, order.id)).status).toBe(200);
    expect((await history(browser)).body).toEqual({ items: [], nextCursor: null, onThisBrowser: [] });
  });
});

describe("checkout while signed in", () => {
  it("saves an order placed while signed in, once across payment retries", async () => {
    const { browser, guest } = await guestBrowser();
    const { customer } = await account(browser);
    await addToCart(guest, shop.cleanser.id, 1);
    const orderId = await payAt(browser, await readyCheckout(guest), PHONES.fail);
    await drainJobs();
    await settleAndDrain();
    expect(await claims(orderId)).toMatchObject([{ customerId: customer.customerId, proof: "CHECKOUT", revokedAt: null }]);
    expect(await payAt(browser, await readyCheckout(guest), PHONES.fail)).toBe(orderId);
    await drainJobs();
    await settleAndDrain();
    expect(await payAt(browser, await readyCheckout(guest))).toBe(orderId);
    await drainJobs();
    await settleAndDrain();
    expect((await db().order.findUniqueOrThrow({ where: { id: orderId } })).state).toBe("PAID");
    expect(await claims(orderId)).toMatchObject([{ customerId: customer.customerId, revokedAt: null }]);
    expect(await db().auditEvent.count({ where: { action: "ORDER_CLAIMED", entityId: orderId } })).toBe(1);
  });

  it.each(["another account", "a guest"])("ends the first account's claim when %s pays the order on the same phone", async (who) => {
    const { browser, guest } = await guestBrowser();
    const first = await account(browser);
    const firstPhone = new TestBrowser();
    firstPhone.cookies.set(ACCOUNT_COOKIE, browser.cookies.get(ACCOUNT_COOKIE)!);
    await addToCart(guest, shop.cleanser.id, 1);
    const orderId = await payAt(browser, await readyCheckout(guest), PHONES.fail);
    await drainJobs();
    await settleAndDrain();
    expect((await open(firstPhone, orderId)).status).toBe(200);

    const second = who === "a guest" ? null : await account(browser);
    if (!second) browser.cookies.delete(ACCOUNT_COOKIE);
    const theirs = { name: "Second Shopper", phone: "+250788555222", email: "second@example.com", landmark: "Green gate" };
    expect(await payAt(browser, await readyCheckout(guest, undefined, theirs))).toBe(orderId);
    expect((await open(firstPhone, orderId)).status).toBe(404);
    expect((await history(firstPhone)).body).toEqual({ items: [], nextCursor: null, onThisBrowser: [] });
    expect(await claims(orderId)).toMatchObject([
      { customerId: first.customer.customerId, revokedReason: "CHECKOUT_RETRIED", revokedAt: expect.any(Date) },
      ...(second ? [{ customerId: second.customer.customerId, proof: "CHECKOUT", revokedAt: null }] : []),
    ]);
    expect((await open(browser, orderId)).body.recipient.name).toBe("Second Shopper");
    expect(await db().auditEvent.count({ where: { action: "ORDER_CLAIM_ENDED", entityId: orderId } })).toBe(1);
  });

  it("takes the payment as a guest's when the account cannot be read", async () => {
    const { guest } = await guestBrowser();
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const { attemptId } = await startPayment(guest, ready.checkout.id, {
      expectedRevision: ready.checkout.revision, quoteId: ready.quote.id, acceptedTotalRwf: ready.total, method: "MTN_MOMO_RWA", payerPhone: PHONES.success,
    }, key(), null, undefined, () => Promise.reject(new Error("The session store is down")));
    expect((await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } })).state).toBe("CREATED");
    expect(await db().orderClaim.count()).toBe(0);
  });

  it("leaves a guest's order unsaved", async () => {
    const { browser, guest } = await guestBrowser();
    await addToCart(guest, shop.cleanser.id, 1);
    expect(await claims(await payAt(browser, await readyCheckout(guest)))).toEqual([]);
  });

  it("still takes payment when the account was deleted during checkout", async () => {
    const forget = { deletedAt: now(), email: null, displayName: null };
    const request = (ready: Awaited<ReturnType<typeof readyCheckout>>) => ({
      expectedRevision: ready.checkout.revision, quoteId: ready.quote.id, acceptedTotalRwf: ready.total, method: "MTN_MOMO_RWA" as const, payerPhone: PHONES.success,
    });
    // Deleted just before the payment transaction.
    const first = await guestBrowser();
    const one = await account(first.browser);
    await addToCart(first.guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(first.guest);
    const { attemptId } = await startPayment(first.guest, ready.checkout.id, request(ready), key(), null, undefined, async () => {
      const customer = await resolveCustomer(first.browser.cookies.get(ACCOUNT_COOKIE));
      expect(customer).not.toBeNull();
      await db().customerProfile.update({ where: { id: one.customer.customerId }, data: forget });
      return customer;
    });
    expect((await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } })).state).toBe("CREATED");

    // The deletion holds the account while the payment waits for it.
    const second = await guestBrowser();
    const two = await account(second.browser);
    await addToCart(second.guest, shop.cleanser.id, 1);
    const later = await readyCheckout(second.guest);
    let paying!: Promise<string>;
    await transaction(async (tx) => {
      await lockCustomer(tx, two.customer.customerId);
      paying = payAt(second.browser, later);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tx.customerProfile.update({ where: { id: two.customer.customerId }, data: forget });
    });
    expect(await claims(await paying)).toEqual([]);
    expect(await db().orderClaim.count()).toBe(0);
    await drainJobs();
    await settleAndDrain();
    expect(await db().order.count({ where: { state: "PAID" } })).toBe(2);
  });

  it("runs the same checkout statements as before while accounts are off, and answers 404 everywhere", async () => {
    const statements = async (signedIn: boolean) => {
      const { browser, guest } = await guestBrowser();
      if (signedIn) await account(browser);
      await setShopperAccountsForTests(false);
      await addToCart(guest, shop.cleanser.id, 1);
      const ready = await readyCheckout(guest);
      const { queries, error } = await captureSql(() => payAt(browser, ready));
      expect(error).toBeUndefined();
      const read = await captureSql(async () => expect((await readCheckout(browser, ready.checkout.id)).status).toBe(200));
      expect(read.error).toBeUndefined();
      return { sql: queries.map((q) => q.query), read: read.queries.map((q) => q.query), browser };
    };
    await statements(false); // warms the payment method cache
    const guest = await statements(false);
    expect(guest.sql.join("\n")).not.toMatch(/customer_(profiles|sessions|codes)|order_claims/);
    // Reading the checkout reads its order once and no receipts, as before there were accounts.
    expect(guest.read.join("\n")).not.toMatch(/customer_(profiles|sessions|codes)|order_claims|payment_receipts/);
    expect(guest.read.filter((sql) => sql.includes('FROM "commerce"."orders"'))).toHaveLength(1);
    await setShopperAccountsForTests(true);
    const leftover = await statements(true);
    expect(leftover.sql).toEqual(guest.sql);
    expect(leftover.read).toEqual(guest.read);
    expect(await db().orderClaim.count()).toBe(0);

    const { browser } = leftover;
    const { id: orderId } = await db().order.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
    expect((await open(browser, orderId)).status).toBe(200);
    const codeId = randomUUID();
    const answers = await Promise.all([
      history(browser), claim(browser, orderId), askClaimCode(browser, "BB-2345-6789"), enterClaimCode(browser, codeId, "123456"),
      browser.call(reorderRoute.POST, "POST", `/orders/${orderId}/reorder`, { params: { orderId }, body: { expectedVersion: 1 } }),
    ]);
    expect(answers.map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
  });
});
