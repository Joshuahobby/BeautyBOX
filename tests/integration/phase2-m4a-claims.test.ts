import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import * as deletionRoute from "@/app/api/v1/account/deletion/route";
import * as deletionCodeRoute from "@/app/api/v1/account/deletion-code/route";
import * as claimCodesRoute from "@/app/api/v1/account/claim-codes/route";
import * as verifyRoute from "@/app/api/v1/account/claim-codes/[codeId]/verify/route";
import * as ordersRoute from "@/app/api/v1/account/orders/route";
import * as sessionRoute from "@/app/api/v1/account/session/route";
import * as checkoutRoute from "@/app/api/v1/checkouts/[checkoutId]/route";
import { POST as payRoute } from "@/app/api/v1/checkouts/[checkoutId]/payments/route";
import * as orderRoute from "@/app/api/v1/orders/[orderId]/route";
import * as accessLinkRoute from "@/app/api/v1/orders/[orderId]/access-link/route";
import * as cancellationRoute from "@/app/api/v1/orders/[orderId]/cancellation-requests/route";
import * as choiceRoute from "@/app/api/v1/orders/[orderId]/choice/route";
import * as claimRoute from "@/app/api/v1/orders/[orderId]/claim/route";
import * as reorderRoute from "@/app/api/v1/orders/[orderId]/reorder/route";
import { lockCustomerCodes } from "@/modules/customers/codes";
import { ACCOUNT_COOKIE, lockCustomer, openCustomerSession, resolveCustomer } from "@/modules/customers/identity";
import { applyOrderCommand } from "@/modules/fulfillment/commands";
import { reissueOrderAccess } from "@/modules/orders/access-reissue";
import { revokeOrderAccess } from "@/modules/orders/private-links";
import { applyVerifiedSuccess } from "@/modules/payments/outcomes";
import { startPayment } from "@/modules/payments/start-payment";
import { now } from "@/modules/shared/clock";
import { db, transaction } from "@/server/db";
import { account, copyOrder, guestBrowser, openLink, placeOrder, RECIPIENT_PHONE } from "./account-order-helpers";
import { askCode, enterCode, setShopperAccountsForTests, shopperAddress, shopperCode, shopperMail, TestBrowser, wrongCode } from "./customer-helpers";
import {
  addToCart, advanceSeconds, drainJobs, key, ownerQuery, PHONES, readyCheckout, resetDatabase, seedShop, settleAndDrain,
  startFreshRateLimitWindow, type Shop,
} from "./harness";
import { captureSql, staffIdentity } from "./vendor-helpers";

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
afterEach(() => setAdaptersForTests({}));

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
const untilWaiting = (count: number) => vi.waitFor(async () => expect(await lockWaits()).toBe(count), { timeout: 5_000, interval: 25 });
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
      id: order.id, reference: order.reference, createdAt: order.createdAt.toISOString(), state: "PAID", totalRwf: Number(order.totalRwf),
      itemTitles: ["Test Cleanser", "Test Lip"], moreItems: 0,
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

  it("closes the paid orders of the account in this browser, and nothing else", async () => {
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
    expect(await signedOut()).toMatchObject([{ action: "CUSTOMER_SIGNED_OUT", entityId: owner.customer.customerId, afterSummary: { ordersClosed: 3 } }]);
    for (const id of [order.id, linkedId, cancelledId]) expect((await open(browser, id)).status, id).toBe(404);
    expect((await open(browser, unsavedId)).status).toBe(200);
    expect((await open(elsewhere.browser, linkedId)).status).toBe(200);

    const next = await account(browser);
    expect(ids((await history(browser)).body.onThisBrowser)).toEqual([unsavedId]);
    for (const id of [order.id, linkedId, cancelledId]) expect((await open(browser, id)).status, id).toBe(404);
    expect((await claim(browser, order.id)).status).toBe(404);

    // The checkout left open here can still be paid, and is then the new shopper's.
    expect((await open(browser, unpaidId)).status).toBe(200);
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

  it("closes a cancelled order and one on hold that were never paid, but not one that can be paid again", async () => {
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
    expect(await signedOut()).toMatchObject([{ afterSummary: { ordersClosed: 2 } }]);
    for (const { orderId, checkoutId } of [cancelled, held]) {
      expect((await open(browser, orderId)).status).toBe(404);
      expect((await readCheckout(browser, checkoutId)).status).toBe(404);
    }
    expect((await open(browser, retryable.orderId)).status).toBe(200);
    expect((await readCheckout(browser, retryable.checkoutId)).status).toBe(200);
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
    expect(await readCheckout(browser, ready.checkout.id)).toMatchObject({ status: 200, body: { state: "EDITING" } });

    expect(await payAt(browser, await readyCheckout(guest))).toBe(orderId);
    expect((await open(browser, orderId)).status).toBe(200);
    await drainJobs();
    await settleAndDrain();
    expect(await open(browser, orderId)).toMatchObject({ status: 200, body: { state: "PAID" } });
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

    const theirs = { name: "Second Shopper", phone: "+250788555222", email: "second@example.com", landmark: "Green gate" };
    expect(await payAt(browser, await readyCheckout(guest, undefined, theirs))).toBe(orderId);
    await drainJobs();
    await settleAndDrain();
    expect(await open(browser, orderId)).toMatchObject({ status: 200, body: { state: "PAID", recipient: { name: "Second Shopper" } } });
    expect(await claims(orderId)).toMatchObject([
      { revokedReason: "ACCOUNT_DELETED" }, { customerId: next.customer.customerId, proof: "CHECKOUT", revokedAt: null },
    ]);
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
