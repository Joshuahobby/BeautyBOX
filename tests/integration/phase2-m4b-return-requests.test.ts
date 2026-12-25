import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as requestsRoute from "@/app/api/v1/orders/[orderId]/return-requests/route";
import * as cancelRoute from "@/app/api/v1/orders/[orderId]/return-requests/[requestId]/cancel/route";
import * as staffRequestsRoute from "@/app/api/v1/staff/return-requests/route";
import * as decisionRoute from "@/app/api/v1/staff/return-requests/[requestId]/decision/route";
import * as staffSettings from "@/app/api/v1/staff/settings/route";
import { POST as recordReturnRoute } from "@/app/api/v1/staff/orders/[orderId]/returns/route";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { FakeSmsAdapter } from "@/adapters/sms/fake";
import type { OrderViewer } from "@/modules/orders/access";
import { getCustomerOrderView } from "@/modules/orders/customer-views";
import { sellerBalances } from "@/modules/ledger/ledger";
import { opsSummary } from "@/modules/ops/summary";
import { attentionCounts } from "@/modules/staff/overview";
import { approvePayout, reservePayout, resolvePayout } from "@/modules/payouts/payouts";
import { listPayoutEligibleSellers } from "@/modules/payouts/read";
import { applyOrderCommand } from "@/modules/fulfillment/commands";
import { deleteAccount } from "@/modules/customers/deletion";
import { issueCode } from "@/modules/customers/codes";
import type { CustomerContext } from "@/modules/customers/identity";
import { heldEarnings, heldForReturnRequests, type PayoutRecord } from "@/modules/returns/holds";
import { decideRefund, requestRefund } from "@/modules/refunds/refunds";
import { getOrderReturns } from "@/modules/returns/read";
import {
  cancelReturnRequest, createReturnRequest, decideReturnRequest, getReturnOptions, listReturnRequests, refundNews, type ReturnRequestView, showsReturns,
} from "@/modules/returns/requests";
import { runHousekeepingSafely } from "@/modules/ops/housekeeping";
import { eraseReturnWords } from "@/modules/returns/retention";
import { acceptReturn, type AcceptReturnInput } from "@/modules/returns/returns";
import { now, setClockForTests } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { commandTransaction } from "@/modules/shared/locks";
import type { StaffIdentity } from "@/modules/staff/identity";
import { getVendorMoney } from "@/modules/vendors/money";
import { encryptField, newOpaqueToken } from "@/server/crypto";
import { createPrismaClient, db, isCommandTimeout, setDbForTests, transaction } from "@/server/db";
import { account, openLink } from "./account-order-helpers";
import { setShopperAccountsForTests, shopperCode, TestBrowser } from "./customer-helpers";
import { advanceSeconds, drainJobs, key, ownerQuery, resetDatabase, seedShop, startFreshRateLimitWindow } from "./harness";
import { MoneyLeft, randomOf } from "../support/money-left";
import { call, captureSql, seedThirdPartyOrder, staffIdentity, type ThirdPartySellerSeed } from "./vendor-helpers";

// Phase 2 M4b Task 6 (DR-203): a shopper asks for a return from the order page. A request moves no money: it
// keeps the 7 days, holds back that shop's earnings from that order, and is recorded by Operations with the
// same acceptReturn as every other return. Real PostgreSQL and route handlers; nothing is sent.

const HOUR = 3_600_000;
const DAY_SECONDS = 86_400;
const SEALED = "A change of mind return is accepted only for an unopened, sealed item.";

let ops: StaffIdentity;
let admin: StaffIdentity;
let finance: StaffIdentity;
let email: FakeEmailAdapter;

const switchRequests = (on: boolean) => setShopperAccountsForTests(true, true, { return_requests_enabled: on });

beforeEach(async () => {
  await resetDatabase();
  email = new FakeEmailAdapter();
  setAdaptersForTests({ email, sms: new FakeSmsAdapter({ persist: false }) });
  await seedShop();
  await switchRequests(true);
  startFreshRateLimitWindow();
  ops = await staffIdentity("OPERATIONS");
  admin = await staffIdentity("ADMIN");
  finance = await staffIdentity("FINANCE");
});
afterEach(() => setAdaptersForTests({}));

// ---- fixtures ---------------------------------------------------------------------------------

/** 3 units of 1,000 sold as a bundle for 2,999: units 1 and 2 are worth 1,000, unit 3 is worth 999. */
const bundle = (): ThirdPartySellerSeed => ({ subtotalRwf: 2_999n, lines: [{ quantity: 3, unitPriceRwf: 1_000n, bundleSavingRwf: 1n }] });
const single = (price: bigint, over: Partial<ThirdPartySellerSeed> = {}): ThirdPartySellerSeed =>
  ({ subtotalRwf: price, lines: [{ quantity: 1, unitPriceRwf: price }], ...over });

/** A delivered order (delivery fee RWF 2,000), its lines per seller in seed order, and the guest who placed it. */
async function delivered(sellers: ThirdPartySellerSeed[]) {
  const seeded = await seedThirdPartyOrder({ sellers, state: "DELIVERED", paid: true });
  const rows = await db().orderLine.findMany({ where: { orderId: seeded.orderId }, include: { variant: { include: { product: true } } } });
  const lines = seeded.sellerIds.map((id) => rows.find((row) => row.variant.product.sellerId === id)!);
  const order = await db().order.findUniqueOrThrow({ where: { id: seeded.orderId } });
  const viewer: OrderViewer = {
    guestSession: { id: order.guestSessionId!, expiresAt: new Date(now().getTime() + 30 * DAY_SECONDS * 1000) }, orderSessionTokens: [], customer: null,
  };
  return { ...seeded, lines, line: lines[0]!, viewer, order };
}
type Delivered = Awaited<ReturnType<typeof delivered>>;

type RequestInput = Parameters<typeof createReturnRequest>[2];
const asking = (lines: { id: string; quantity?: number }[], over: Partial<RequestInput> = {}): RequestInput =>
  ({ reason: "FAULTY", sealed: false, lines: lines.map((line) => ({ orderLineId: line.id, quantity: line.quantity ?? 1 })), details: "", ...over });
const ask = (order: Delivered, input: RequestInput = asking([{ id: order.line.id }]), viewer = order.viewer) =>
  createReturnRequest(viewer, order.orderId, input, key());
const decide = (request: ReturnRequestView, decision: "APPROVE" | "DECLINE" | "CLOSE", message = "", staff = ops) =>
  decideReturnRequest(staff, request.id, { decision, message, expectedVersion: request.version }, key());
const record = (orderId: string, lines: { id: string; quantity?: number }[], over: Partial<AcceptReturnInput> = {}, staff = ops) =>
  acceptReturn(staff, {
    orderId, lines: lines.map((line) => ({ orderLineId: line.id, quantity: line.quantity ?? 1 })), reason: "FAULTY", sealed: false,
    disposition: "WRITE_OFF", collectionFeeRwf: 0, note: "Checked at the shop", ...over,
  }, key(), null);
const stored = (id: string) => db().returnRequest.findUniqueOrThrow({ where: { id } });
const refused = (promise: Promise<unknown>) => promise.then(() => { throw new Error("Expected a refusal"); }, (error: unknown) => error as Error & { code?: string });

async function giveDestination(sellerId: string) {
  const at = now().getTime();
  await db().seller.update({
    where: { id: sellerId },
    data: {
      payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField("0788 123 457"), payoutDestinationMasked: "0788 ••• 457",
      payoutAccountHolderName: "Test Owner", payoutDestinationVersion: 1,
      payoutAccountUpdatedAt: new Date(at - 72 * HOUR), payoutDestinationVerifiedAt: new Date(at - 60 * HOUR),
    },
  });
}
const held = (sellerId: string) => transaction((tx) => heldForReturnRequests(tx, sellerId, now()));
const matured = async (sellerId: string) => (await transaction((tx) => sellerBalances(tx, sellerId))).maturedRwf;
const reserve = (sellerId: string, amountRwf?: number) => reservePayout(finance, { sellerId, ...(amountRwf === undefined ? {} : { amountRwf }) }, key(), null);
/** The payout minimum of the test shop is above these small orders. */
const lowMinimum = () => setShopperAccountsForTests(true, true, { return_requests_enabled: true, min_payout_rwf: 1_000 });
/** An earning that can be paid out before the 7 days are over, as with "Faster payout". */
const FAST = { fastPayoutEnabled: true, commissionBpsOverride: 1_000 };

// ---- the window -------------------------------------------------------------------------------

describe("the return window", () => {
  it("accepts a request at 168 hours and refuses it one second later", async () => {
    const order = await delivered([bundle()]);
    const fulfillment = await db().fulfillment.findFirstOrThrow({ where: { orderId: order.orderId } });
    const last = new Date(fulfillment.deliveredConfirmedAt!.getTime() + 168 * HOUR);
    let at = last;
    const restore = setClockForTests(() => at);
    try {
      const options = await getReturnOptions(order.viewer, order.orderId);
      expect(options).toMatchObject({ canAsk: true, askBy: last.toISOString() });
      expect(await ask(order)).toMatchObject({ state: "REQUESTED", createdAt: last.toISOString() });
      at = new Date(last.getTime() + 1_000);
      expect(await refused(ask(order))).toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringMatching(/7-day return window/) });
      expect(await getReturnOptions(order.viewer, order.orderId)).toMatchObject({
        canAsk: false, lines: [{ quantity: 3, requestableQuantity: 0, valueRwf: [] }], requests: [{ state: "REQUESTED" }],
      });
      expect(await db().returnRequest.count()).toBe(1);
    } finally {
      restore();
    }
  });

  it("lets Operations record the return on day 9 for a request made on day 7", async () => {
    const order = await delivered([bundle()]);
    advanceSeconds(7 * DAY_SECONDS - 60);
    const request = await decide(await ask(order), "APPROVE");
    advanceSeconds(2 * DAY_SECONDS);
    const view = await record(order.orderId, [{ id: order.line.id }], { returnRequestId: request.id });
    // No administrator and no reason for a late return.
    expect(view).toMatchObject({ outsideWindowReason: null, refundRwf: 999 + 2_000 });
    expect(await db().returnRecord.findUniqueOrThrow({ where: { id: view.id! } })).toMatchObject({ returnRequestId: request.id, outsideWindowReason: null });
    expect(await stored(request.id)).toMatchObject({ state: "COMPLETED", version: request.version + 1 });
  });

  it("shows Operations on day 9 what each open request still waits for, whatever the window", async () => {
    const order = await delivered([bundle(), single(15_000n, { firstParty: true })]);
    const [shops, own] = order.lines;
    advanceSeconds(7 * DAY_SECONDS - 60);
    const request = await decide(await ask(order, asking([{ id: shops!.id, quantity: 3 }, { id: own!.id }], { reason: "CHANGE_OF_MIND", sealed: true, details: "Too dark" })), "APPROVE", "On Monday");
    advanceSeconds(2 * DAY_SECONDS);
    await record(order.orderId, [{ id: shops!.id }], { returnRequestId: request.id, reason: "CHANGE_OF_MIND", sealed: true, collectionFeeRwf: 500 });
    const view = await getOrderReturns(ops, order.orderId);
    // Without a request the fields keep their meaning: the window is over, and every unit is taken.
    expect(view).toMatchObject({ withinWindow: false, canRecord: false });
    expect(view.lines.map((line) => line.returnableQuantity)).toEqual([0, 0]);
    expect(view.openRequests).toEqual([{
      id: request.id, state: "APPROVED", reason: "CHANGE_OF_MIND", sealed: true, createdAt: request.createdAt, canRecord: true, maxCollectionFeeRwf: 1_500,
      lines: expect.arrayContaining([
        { orderLineId: shops!.id, title: shops!.title, sku: shops!.sku, attributes: {}, quantity: 2, sellerType: "THIRD_PARTY" },
        { orderLineId: own!.id, title: own!.title, sku: own!.sku, attributes: {}, quantity: 1, sellerType: "FIRST_PARTY" },
      ]),
    }]);
    // The shopper's words and our message are not needed to record a return, and Finance reads this too.
    expect(JSON.stringify(view)).not.toMatch(/Too dark|On Monday/);
    expect((await getOrderReturns(finance, order.orderId)).openRequests).toMatchObject([{ canRecord: false }]);
    expect((await getOrderReturns(admin, order.orderId)).openRequests).toMatchObject([{ canRecord: true }]);
    await record(order.orderId, [{ id: shops!.id, quantity: 2 }], { returnRequestId: request.id, reason: "CHANGE_OF_MIND", sealed: true });
    expect((await getOrderReturns(ops, order.orderId)).openRequests).toMatchObject([{ lines: [{ orderLineId: own!.id }] }]);
    await record(order.orderId, [{ id: own!.id }], { returnRequestId: request.id, reason: "CHANGE_OF_MIND", sealed: true });
    expect((await getOrderReturns(ops, order.orderId)).openRequests).toEqual([]);
  });

  it("still needs an ADMIN reason on day 9 without a request", async () => {
    const order = await delivered([bundle()]);
    advanceSeconds(9 * DAY_SECONDS);
    expect(await refused(record(order.orderId, [{ id: order.line.id }]))).toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringMatching(/Only an administrator/) });
    expect(await refused(record(order.orderId, [{ id: order.line.id }], { outsideWindowReason: "Late rider" }))).toMatchObject({ code: "FORBIDDEN" });
    expect(await record(order.orderId, [{ id: order.line.id }], { outsideWindowReason: "Late rider" }, admin)).toMatchObject({ outsideWindowReason: "Late rider" });
  });
});

// ---- what can be asked ------------------------------------------------------------------------

describe("asking for a return", () => {
  it("refuses a change of mind for an opened item, with the approved policy wording", async () => {
    const order = await delivered([bundle()]);
    const line = [{ id: order.line.id }];
    expect(await refused(ask(order, asking(line, { reason: "CHANGE_OF_MIND", sealed: false })))).toMatchObject({ code: "ACTION_NOT_ALLOWED", message: SEALED });
    expect(await db().returnRequest.count()).toBe(0);
    const request = await ask(order, asking(line, { reason: "CHANGE_OF_MIND", sealed: true }));
    expect(request).toMatchObject({ reason: "CHANGE_OF_MIND", sealed: true });
    // What Operations finds may differ: opened goods are not a change of mind, broken ones are refunded as such.
    expect(await refused(record(order.orderId, line, { returnRequestId: request.id, reason: "CHANGE_OF_MIND", sealed: false }))).toMatchObject({ message: SEALED });
    expect(await record(order.orderId, line, { returnRequestId: request.id, reason: "DAMAGED" })).toMatchObject({ reason: "DAMAGED" });
    expect(await stored(request.id)).toMatchObject({ reason: "CHANGE_OF_MIND", sealed: true, state: "COMPLETED" });
  });

  it("never lets open requests and recorded returns exceed the units delivered", async () => {
    const order = await delivered([bundle()]);
    const two = asking([{ id: order.line.id, quantity: 2 }]);
    const both = await Promise.allSettled([ask(order, two), ask(order, two)]);
    expect(both.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    // The refusal names the item: the shopper may have chosen several.
    const left = `You can still return 1 of ${order.line.title}.`;
    expect(both.find((result): result is PromiseRejectedResult => result.status === "rejected")!.reason)
      .toMatchObject({ code: "VALIDATION_ERROR", message: left, fieldErrors: [{ field: "lines[0].quantity", message: left }] });
    const request = (both.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<ReturnRequestView>).value;

    // One unit is left, for a request or for a return recorded without one.
    expect((await getReturnOptions(order.viewer, order.orderId)).lines).toMatchObject([{ quantity: 3, requestableQuantity: 1 }]);
    expect((await getOrderReturns(ops, order.orderId)).lines).toMatchObject([{ returnedQuantity: 0, returnableQuantity: 1 }]);
    expect(await refused(record(order.orderId, [{ id: order.line.id, quantity: 2 }]))).toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringMatching(/return request/) });
    await record(order.orderId, [{ id: order.line.id }]);
    expect(await refused(ask(order))).toMatchObject({ code: "VALIDATION_ERROR", message: `${order.line.title} can no longer be returned, or a return was already asked for.` });
    // The request takes its own two units, never a third.
    expect(await refused(record(order.orderId, [{ id: order.line.id, quantity: 3 }], { returnRequestId: request.id }))).toMatchObject({ code: "VALIDATION_ERROR" });
    await record(order.orderId, [{ id: order.line.id, quantity: 2 }], { returnRequestId: request.id });
    expect(await db().returnLine.aggregate({ _sum: { quantity: true } })).toEqual({ _sum: { quantity: 3 } });

    // A request that ended frees its units again.
    const next = await delivered([bundle()]);
    const all = asking([{ id: next.line.id, quantity: 3 }]);
    const first = await ask(next, all);
    expect(await refused(ask(next, all))).toMatchObject({ code: "VALIDATION_ERROR" });
    await cancelReturnRequest(next.viewer, next.orderId, first.id, key());
    expect(await ask(next, all)).toMatchObject({ state: "REQUESTED" });
  });

  it("lets a guest with a private link ask, and answers 404 to anyone else", async () => {
    const order = await delivered([bundle()]);
    const path = `/orders/${order.orderId}/return-requests`;
    const params = { orderId: order.orderId };
    const body = asking([{ id: order.line.id }], { details: "The pump\u202e does not work" });
    const guest = new TestBrowser();
    await openLink(guest, order.orderId);
    const options = await guest.call(requestsRoute.GET, "GET", path, { params });
    expect(options).toMatchObject({ status: 200, body: { orderId: order.orderId, canAsk: true, requests: [] } });
    expect(options.headers.get("cache-control")).toContain("no-store");

    const idempotencyKey = key();
    const asked = await guest.call(requestsRoute.POST, "POST", path, { params, body, key: idempotencyKey });
    expect(asked, JSON.stringify(asked.body)).toMatchObject({ status: 201, body: { state: "REQUESTED", details: "The pump does not work", version: 1 } });
    // The same key answers with the same request; another body with it is refused.
    expect(await guest.call(requestsRoute.POST, "POST", path, { params, body, key: idempotencyKey })).toMatchObject({ status: 201, body: { id: asked.body.id } });
    expect((await guest.call(requestsRoute.POST, "POST", path, { params, body: { ...body, details: "Other" }, key: idempotencyKey })).status).toBe(409);
    expect(await db().returnRequest.count()).toBe(1);

    const cancelPath = `${path}/${asked.body.id}/cancel`;
    const cancelParams = { ...params, requestId: asked.body.id as string };
    const stranger = (await account()).browser;
    for (const nobody of [new TestBrowser(), stranger]) {
      expect((await nobody.call(requestsRoute.GET, "GET", path, { params })).status).toBe(404);
      expect((await nobody.call(requestsRoute.POST, "POST", path, { params, body })).status).toBe(404);
      expect((await nobody.call(cancelRoute.POST, "POST", cancelPath, { params: cancelParams })).status).toBe(404);
    }
    // Another order's page cannot reach the request either.
    const other = await delivered([bundle()]);
    expect(await refused(cancelReturnRequest(other.viewer, other.orderId, asked.body.id, key()))).toMatchObject({ code: "NOT_FOUND" });

    expect((await guest.call(requestsRoute.POST, "POST", path, { params, body, origin: "https://evil.example" })).status).toBe(403);
    expect((await guest.call(requestsRoute.POST, "POST", path, { params, body, key: null })).status).toBe(400);
    expect(await guest.call(cancelRoute.POST, "POST", cancelPath, { params: cancelParams })).toMatchObject({ status: 200, body: { state: "CANCELLED", estimate: null } });
    // The order's own page closes, and its requests with it.
    await ownerQuery("UPDATE commerce.order_sessions SET revoked_at = now()");
    expect((await guest.call(requestsRoute.GET, "GET", path, { params })).status).toBe(404);
  });

  it("lets the signed-in shopper of a saved order ask, and nothing personal is audited", async () => {
    const order = await delivered([bundle()]);
    const { customer } = await account();
    await db().orderClaim.create({ data: { orderId: order.orderId, customerId: customer.customerId, proof: "GUEST_SESSION" } });
    const viewer: OrderViewer = { guestSession: null, orderSessionTokens: [], customer };
    const request = await ask(order, asking([{ id: order.line.id }], { details: "Call me on 0788 555 111" }), viewer);
    await decide(request, "DECLINE", "Sorry Amina, this was used.");
    const audits = JSON.stringify(await db().auditEvent.findMany({ where: { entityType: "return_request" } }));
    for (const action of ["RETURN_REQUEST_CREATED", "RETURN_REQUEST_DECLINED"]) expect(audits).toContain(action);
    for (const personal of ["0788", "Amina", "Synthetic Recipient", "buyer@example.com"]) expect(audits).not.toContain(personal);
    const keys = JSON.stringify(await db().idempotencyRecord.findMany());
    expect(keys).not.toContain("0788");
  });

  it("answers 404 on every route while return requests are off and nobody ever asked", async () => {
    const order = await delivered([bundle()]);
    const closed = { id: randomUUID() };
    await switchRequests(false);
    const params = { orderId: order.orderId };
    const browser = new TestBrowser();
    await openLink(browser, order.orderId);
    const before = await db().rateLimitBucket.count();
    const answers = [
      await browser.call(requestsRoute.GET, "GET", "/orders/x/return-requests", { params }),
      // Before the origin, the key or the body is looked at.
      await browser.call(requestsRoute.POST, "POST", "/orders/x/return-requests", { params, origin: "https://evil.example", key: null, body: {} }),
      await browser.call(cancelRoute.POST, "POST", "/orders/x/return-requests/y/cancel", { params: { ...params, requestId: closed.id }, key: null }),
      await call(staffRequestsRoute.GET, "GET", "/staff/return-requests"),
      await call(decisionRoute.POST, "POST", "/staff/return-requests/y/decision", { params: { requestId: closed.id }, key: null }),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([404, 404, 404, 404, 404]);
    expect(await db().rateLimitBucket.count()).toBe(before);
  });

  it("leaves nobody stranded when return requests are switched off while some are open", async () => {
    const [order, second, quiet] = [await delivered([bundle()]), await delivered([bundle()]), await delivered([bundle()])];
    const [first, other] = [await ask(order), await ask(second)];
    await switchRequests(false);
    const staff = `${ops.authUserId}:aal2`;
    const browser = new TestBrowser();
    for (const { orderId } of [order, second, quiet]) await openLink(browser, orderId);
    const paramsOf = (of: Delivered) => ({ orderId: of.orderId });
    const read = (of: Delivered) => browser.call(requestsRoute.GET, "GET", "/orders/x/return-requests", { params: paramsOf(of) });
    const list = () => call(staffRequestsRoute.GET, "GET", "/staff/return-requests", { staff });
    const decision = (request: ReturnRequestView, body: Record<string, unknown>) =>
      call(decisionRoute.POST, "POST", "/staff/return-requests/y/decision", { staff, params: { requestId: request.id }, body: { message: "", ...body } });

    // The order with an open request shows it, and nothing new can be asked, there or anywhere else.
    expect(await read(order)).toMatchObject({ status: 200, body: { canAsk: false, lines: [{ requestableQuantity: 0, valueRwf: [] }], requests: [{ id: first.id, state: "REQUESTED" }] } });
    expect((await read(quiet)).status).toBe(404);
    for (const of of [order, quiet]) {
      const body = asking([{ id: of.line.id }]);
      expect((await browser.call(requestsRoute.POST, "POST", "/orders/x/return-requests", { params: paramsOf(of), body })).status).toBe(404);
    }
    // A stranger who knows the order's id learns nothing: every answer is the one for an order without a request, whatever
    // the call lacks and however often it is made. The shopper's own calls are checked as always.
    const stranger = new TestBrowser();
    const cancelling = (who: TestBrowser, of: Delivered, over: Record<string, unknown>) =>
      who.call(cancelRoute.POST, "POST", "/orders/x/return-requests/y/cancel", { params: { ...paramsOf(of), requestId: first.id }, ...over });
    const buckets = await db().rateLimitBucket.findMany({ orderBy: [{ key: "asc" }] });
    const answers = async (of: Delivered) => {
      const all = [
        await stranger.call(requestsRoute.GET, "GET", "/orders/x/return-requests", { params: paramsOf(of) }),
        await cancelling(stranger, of, {}),
        await cancelling(stranger, of, { key: null }),
        await cancelling(stranger, of, { origin: "https://evil.example" }),
      ];
      return all.map(({ status, body }) => ({ status, error: { ...body.error, requestId: null } }));
    };
    const about = await answers(order);
    expect(about.map((answer) => answer.status)).toEqual([404, 404, 404, 404]);
    expect(about).toEqual(await answers(quiet));
    expect(await db().rateLimitBucket.findMany({ orderBy: [{ key: "asc" }] })).toEqual(buckets);
    expect([(await cancelling(browser, order, { key: null })).status, (await cancelling(browser, order, { origin: "https://evil.example" })).status]).toEqual([400, 403]);

    expect((await list()).body.items.map((item: { id: string }) => item.id)).toEqual([first.id, other.id]);
    expect(await decision(first, { decision: "APPROVE", expectedVersion: 1 })).toMatchObject({ status: 200, body: { state: "APPROVED" } });
    expect(await decision(first, { decision: "CLOSE", expectedVersion: 2, message: "The item was used." })).toMatchObject({ status: 200, body: { state: "DECLINED" } });
    expect(await read(order)).toMatchObject({ status: 200, body: { canAsk: false, requests: [{ id: first.id, state: "DECLINED", staffMessage: "The item was used." }] } });
    // One is still open: the list goes on, and its shopper can take it back.
    expect((await list()).status).toBe(200);
    const again = key();
    const cancelOther = () => browser.call(cancelRoute.POST, "POST", "/orders/x/return-requests/y/cancel", { params: { ...paramsOf(second), requestId: other.id }, key: again });
    expect(await cancelOther()).toMatchObject({ status: 200, body: { state: "CANCELLED" } });
    // It was the last open one. Whoever finished it, and sends the same again because no answer came, gets that answer.
    expect(await cancelOther()).toMatchObject({ status: 200, body: { state: "CANCELLED" } });
    expect((await list()).body.items.map((item: { state: string }) => item.state).sort()).toEqual(["CANCELLED", "DECLINED"]);
    expect((await read(quiet)).status).toBe(404);
  });

  it("answers staff who finish the last open request while off, also when they send it again", async () => {
    const request = await ask(await delivered([bundle()]));
    await switchRequests(false);
    const staff = `${ops.authUserId}:aal2`;
    const again = key();
    const decline = () => call(decisionRoute.POST, "POST", "/staff/return-requests/y/decision", {
      staff, params: { requestId: request.id }, body: { decision: "DECLINE", expectedVersion: 1, message: "We could not see the fault." }, key: again,
    });
    expect(await decline()).toMatchObject({ status: 200, body: { state: "DECLINED" } });
    expect(await decline()).toMatchObject({ status: 200, body: { state: "DECLINED" } });
  });

  it("tells staff which shoppers get no e-mail from us", async () => {
    const [reached, unreached] = [await delivered([bundle()]), await delivered([bundle()])];
    await ownerQuery("UPDATE commerce.orders SET recipient_email = CASE WHEN id = $1 THEN 'shopper@example.test' END WHERE id = ANY($2::uuid[])", [reached.orderId, [reached.orderId, unreached.orderId]]);
    const [first, second] = [await ask(reached), await ask(unreached)];
    const items = (await listReturnRequests(ops, { state: "OPEN" })).items;
    expect(items.map(({ id, hasEmail }) => [id, hasEmail])).toEqual([[first.id, true], [second.id, false]]);
  });

  it("takes at most 5 requests for an order, in whatever state they are, also when they come together", async () => {
    const order = await delivered([bundle()]);
    for (let round = 0; round < 3; round += 1) {
      await cancelReturnRequest(order.viewer, order.orderId, (await ask(order)).id, key());
    }
    expect(await getReturnOptions(order.viewer, order.orderId)).toMatchObject({ canAsk: true });
    // Three units are free, so only the limit stops the third of these.
    const together = await Promise.allSettled([ask(order), ask(order), ask(order)]);
    expect(together.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect(together.find((result): result is PromiseRejectedResult => result.status === "rejected")!.reason)
      .toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringMatching(/contact BeautyBOX/) });
    expect(await getReturnOptions(order.viewer, order.orderId)).toMatchObject({ canAsk: false, lines: [{ requestableQuantity: 0, valueRwf: [] }] });
    expect(await db().returnRequest.count({ where: { orderId: order.orderId } })).toBe(5);
    // Another order is not affected.
    expect(await ask(await delivered([bundle()]))).toMatchObject({ state: "REQUESTED" });
  });
});

// ---- the estimate -----------------------------------------------------------------------------

describe("the switches", () => {
  it("are off until the ADMIN switches them on, and a save that leaves them out keeps them", async () => {
    await switchRequests(false);
    const staff = `${admin.authUserId}:aal2`;
    const save = async (change: Record<string, unknown>) => {
      const { version, publicationBlocks: _p, returnRequestsEnabled: _r, reviewsEnabled: _v, ...rest } =
        (await call(staffSettings.GET, "GET", "/staff/settings", { staff })).body;
      return call(staffSettings.PUT, "PUT", "/staff/settings", { staff, body: { expectedVersion: version, settings: { ...rest, ...change }, reason: "Returns and reviews" } });
    };
    expect((await call(staffSettings.GET, "GET", "/staff/settings", { staff })).body).toMatchObject({ returnRequestsEnabled: false, reviewsEnabled: false });
    expect((await save({ returnRequestsEnabled: true })).body).toMatchObject({ returnRequestsEnabled: true, reviewsEnabled: false });
    expect((await save({ reviewsEnabled: true })).body).toMatchObject({ returnRequestsEnabled: true, reviewsEnabled: true });
    expect((await save({})).body).toMatchObject({ returnRequestsEnabled: true, reviewsEnabled: true });
    expect((await save({ returnRequestsEnabled: "yes" })).status).toBe(422);
    expect((await save({ returnRequestsEnabled: false, reviewsEnabled: false })).body).toMatchObject({ returnRequestsEnabled: false, reviewsEnabled: false });
  });
});

describe("the estimate", () => {
  it("estimates a broken bundle exactly as acceptReturn then refunds it", async () => {
    const order = await delivered([bundle()]);
    expect((await getReturnOptions(order.viewer, order.orderId))).toMatchObject({
      // What 1, 2 and 3 units back are worth: the short unit goes first.
      lines: [{ orderLineId: order.line.id, requestableQuantity: 3, valueRwf: [999, 1_999, 2_999] }], deliveryRefundRwf: 2_000, maxCollectionFeeRwf: 2_000,
    });
    const first = await ask(order);
    expect(first.estimate).toEqual({ itemsRwf: 999, deliveryRefundRwf: 2_000, maxCollectionFeeRwf: 0, minRefundRwf: 2_999, maxRefundRwf: 2_999 });
    // A second request waits behind the first: the next unit, and the delivery fee only once.
    const second = await ask(order);
    expect(second.estimate).toMatchObject({ itemsRwf: 1_000, deliveryRefundRwf: 0, maxRefundRwf: 1_000 });
    expect((await getReturnOptions(order.viewer, order.orderId))).toMatchObject({ lines: [{ requestableQuantity: 1, valueRwf: [1_000] }], deliveryRefundRwf: 0 });

    const returned = await record(order.orderId, [{ id: order.line.id }], { returnRequestId: first.id });
    expect(returned.refundRwf).toBe(first.estimate!.maxRefundRwf);
    const next = await record(order.orderId, [{ id: order.line.id }], { returnRequestId: second.id });
    expect(next.refundRwf).toBe(second.estimate!.maxRefundRwf);
    expect((await listReturnRequests(ops, { orderId: order.orderId })).items.map((r) => [r.state, r.estimate, r.recordedRefundRwf]).sort()).toEqual([
      ["COMPLETED", null, 1_000], ["COMPLETED", null, 2_999],
    ]);
    // The shopper is told no amount that Finance has not approved (RF-17).
    const told = (await getReturnOptions(order.viewer, order.orderId)).requests;
    expect(told).toHaveLength(2);
    for (const one of told) expect(one).not.toHaveProperty("recordedRefundRwf");
  });

  it("shows a change of mind as the items' value less a collection fee of up to the delivery fee", async () => {
    const order = await delivered([single(5_000n)]);
    const request = await ask(order, asking([{ id: order.line.id }], { reason: "CHANGE_OF_MIND", sealed: true }));
    expect(request.estimate).toEqual({ itemsRwf: 5_000, deliveryRefundRwf: 0, maxCollectionFeeRwf: 2_000, minRefundRwf: 3_000, maxRefundRwf: 5_000 });
    expect(await record(order.orderId, [{ id: order.line.id }], { returnRequestId: request.id, reason: "CHANGE_OF_MIND", sealed: true, collectionFeeRwf: 2_000 }))
      .toMatchObject({ refundRwf: request.estimate!.minRefundRwf });
    // Never below nothing, and one fee for one request, however many parts it is recorded in.
    const cheap = await delivered([{ subtotalRwf: 1_500n, lines: [{ quantity: 3, unitPriceRwf: 500n }] }]);
    const three = await ask(cheap, asking([{ id: cheap.line.id, quantity: 3 }], { reason: "CHANGE_OF_MIND", sealed: true }));
    expect(three.estimate).toMatchObject({ itemsRwf: 1_500, minRefundRwf: 0, maxRefundRwf: 1_500 });
    const part = { returnRequestId: three.id, reason: "CHANGE_OF_MIND" as const, sealed: true };
    await record(cheap.orderId, [{ id: cheap.line.id }], { ...part, collectionFeeRwf: 1_500 });
    expect((await getReturnOptions(cheap.viewer, cheap.orderId)).requests[0]!.estimate).toMatchObject({ itemsRwf: 1_000, maxCollectionFeeRwf: 500, minRefundRwf: 500 });
    expect(await refused(record(cheap.orderId, [{ id: cheap.line.id }], { ...part, collectionFeeRwf: 501 }))).toMatchObject({ code: "VALIDATION_ERROR" });
    await record(cheap.orderId, [{ id: cheap.line.id, quantity: 2 }], { ...part, collectionFeeRwf: 500 });
    expect(await stored(three.id)).toMatchObject({ state: "COMPLETED" });
  });
});

// ---- Operations -------------------------------------------------------------------------------

describe("Operations", () => {
  it("records one request through two returns when it mixes BeautyBOX and shop items", async () => {
    const order = await delivered([single(15_000n, { firstParty: true }), single(6_000n)]);
    const [own, shops] = order.lines;
    const request = await decide(await ask(order, asking([{ id: own!.id }, { id: shops!.id }])), "APPROVE");
    const first = await record(order.orderId, [{ id: own!.id }], { returnRequestId: request.id });
    expect(first.refundRwf).toBe(17_000);
    const after = await stored(request.id);
    expect(after).toMatchObject({ state: "APPROVED", version: request.version + 1 });
    // A part is recorded: the shopper cannot cancel any more, and the same item cannot be recorded twice.
    expect(await refused(cancelReturnRequest(order.viewer, order.orderId, request.id, key()))).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(await refused(record(order.orderId, [{ id: own!.id }], { returnRequestId: request.id }))).toMatchObject({ code: "VALIDATION_ERROR" });
    await record(order.orderId, [{ id: shops!.id }], { returnRequestId: request.id, disposition: "RETURN_TO_SELLER" });
    expect(await stored(request.id)).toMatchObject({ state: "COMPLETED" });
    expect(await db().returnRecord.count({ where: { returnRequestId: request.id } })).toBe(2);
    expect(await refused(record(order.orderId, [{ id: shops!.id }], { returnRequestId: request.id }))).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    // Not on another order, and not for an item the request does not name.
    const other = await delivered([bundle(), single(6_000n)]);
    const theirs = await ask(other);
    expect(await refused(record(order.orderId, [{ id: shops!.id }], { returnRequestId: theirs.id }))).toMatchObject({ code: "NOT_FOUND" });
    expect(await refused(record(other.orderId, [{ id: other.lines[1]!.id }], { returnRequestId: theirs.id }))).toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("approves, declines and closes with a message, each step once", async () => {
    const order = await delivered([bundle()]);
    const request = await ask(order);
    expect(await refused(decide(request, "DECLINE"))).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await refused(decide(request, "CLOSE", "Not yet"))).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(await refused(decide(request, "APPROVE", "", finance))).toMatchObject({ code: "FORBIDDEN" });
    const approveKey = key();
    const input = { decision: "APPROVE" as const, message: "Our rider comes on Monday.", expectedVersion: request.version };
    const approved = await decideReturnRequest(ops, request.id, input, approveKey);
    expect(approved).toMatchObject({ state: "APPROVED", staffMessage: "Our rider comes on Monday.", version: 2 });
    expect(await decideReturnRequest(ops, request.id, input, approveKey)).toEqual(approved);
    expect(await refused(decide(request, "DECLINE", "Too late"))).toMatchObject({ code: "VERSION_CONFLICT" });
    expect(await refused(decide(approved, "DECLINE", "Too late"))).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(await refused(decide(approved, "CLOSE"))).toMatchObject({ code: "VALIDATION_ERROR" });
    const closed = await decide(approved, "CLOSE", "The items were used.");
    expect(closed).toMatchObject({ state: "DECLINED", staffMessage: "The items were used.", estimate: null });
    for (const decision of ["APPROVE", "DECLINE", "CLOSE"] as const) {
      expect(await refused(decide(closed, decision, "Again"))).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    }
    expect(await refused(record(order.orderId, [{ id: order.line.id }], { returnRequestId: request.id }))).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });

  it("goes on when the build before M4b recorded units that a request waits for", async () => {
    const order = await delivered([bundle()]);
    const [first, second] = [await ask(order, asking([{ id: order.line.id, quantity: 2 }])), await ask(order)];
    // What that build writes: a return that names no request, for 2 of the 3 units.
    const recordWithout = (quantity: number, firstUnit: number) => db().returnRecord.create({ data: {
      orderId: order.orderId, receiptId: order.receiptId!, reason: "CHANGE_OF_MIND", sealedAttested: true, disposition: "WRITE_OFF", collectionFeeRwf: 0n,
      refundRwf: 0n, recordedByStaffId: ops.staffId, idempotencyKey: key(),
      lines: { create: [{ orderLineId: order.line.id, vendorOrderId: order.vendorOrderIds[0]!, quantity, firstUnit, lastUnit: firstUnit + quantity - 1, netRwf: 0n, commissionRwf: 0n }] },
    } });
    await recordWithout(2, 2);
    const list = async () => (await call(staffRequestsRoute.GET, "GET", "/staff/return-requests", { staff: `${ops.authUserId}:aal2` }));
    // One unit is left, for the request that came first.
    expect(await list()).toMatchObject({ status: 200, body: { items: [{ id: first.id, estimate: { itemsRwf: 1_000 } }, { id: second.id, estimate: { itemsRwf: 0, deliveryRefundRwf: 0, maxRefundRwf: 0 } }] } });
    expect(await getReturnOptions(order.viewer, order.orderId)).toMatchObject({ canAsk: false, lines: [{ requestableQuantity: 0 }] });
    expect(await getOrderReturns(ops, order.orderId)).toMatchObject({
      lines: [{ returnedQuantity: 2, returnableQuantity: 0 }],
      openRequests: [{ id: first.id, canRecord: true, lines: [{ quantity: 1 }] }, { id: second.id, canRecord: false, lines: [] }],
    });
    expect(await refused(record(order.orderId, [{ id: order.line.id }], { returnRequestId: second.id })))
      .toMatchObject({ code: "VALIDATION_ERROR", message: "Nothing of this item is left to record for this return request." });
    // The last unit completes the request that asked for two.
    await record(order.orderId, [{ id: order.line.id }], { returnRequestId: first.id });
    expect(await stored(first.id)).toMatchObject({ state: "COMPLETED" });
    // The other one waits for nothing: Operations closes it.
    expect(await decide(second, "DECLINE", "These items came back already.")).toMatchObject({ state: "DECLINED" });
    expect((await list()).status).toBe(200);
  });

  it("says plainly when every unit left is in an open request", async () => {
    const order = await delivered([bundle()]);
    const request = await ask(order, asking([{ id: order.line.id, quantity: 3 }]));
    expect(await refused(record(order.orderId, [{ id: order.line.id }]))).toMatchObject({
      code: "VALIDATION_ERROR", message: "All that is left of this item is in an open return request. Record it for that request.",
    });
    await record(order.orderId, [{ id: order.line.id, quantity: 3 }], { returnRequestId: request.id });
    expect(await refused(record(order.orderId, [{ id: order.line.id }]))).toMatchObject({ code: "VALIDATION_ERROR", message: "All of this item has already been returned." });
  });

  it("cannot remove an order from the queue while a request is open", async () => {
    const order = await delivered([bundle()]);
    const request = await ask(order);
    const remove = async () => {
      const { version } = await db().order.findUniqueOrThrow({ where: { id: order.orderId } });
      return applyOrderCommand(admin, order.orderId, { action: "DELETE_ORDER", expectedVersion: version, reason: "Clean up queue" }, key(), null);
    };
    expect(await refused(remove())).toMatchObject({ code: "ACTION_NOT_ALLOWED", message: "This order has an open return request. Finish or close it before removing this order." });
    await decide(request, "DECLINE", "The item was used.");
    await remove();
    expect((await db().order.findUniqueOrThrow({ where: { id: order.orderId } })).archivedAt).not.toBeNull();
  });

  it("lists the requests to staff who may read contacts, and records one through the staff route", async () => {
    const [first, second] = [await delivered([bundle()]), await delivered([bundle()])];
    const old = await ask(first);
    advanceSeconds(1);
    const recent = await decide(await ask(second), "APPROVE");
    const list = async (staff: StaffIdentity, query = "") => call(staffRequestsRoute.GET, "GET", `/staff/return-requests${query}`, { staff: `${staff.authUserId}:aal2` });
    const support = await staffIdentity("SUPPORT");
    expect((await list(finance)).status).toBe(403);
    const all = await list(support);
    expect(all).toMatchObject({ status: 200, body: { items: [{ id: old.id, orderReference: first.order.reference }, { id: recent.id }], nextCursor: null } });
    expect((await list(ops, "?state=APPROVED")).body.items.map((item: { id: string }) => item.id)).toEqual([recent.id]);
    expect((await list(ops, `?orderId=${first.orderId}`)).body.items.map((item: { id: string }) => item.id)).toEqual([old.id]);
    const page = await list(ops, "?limit=1");
    expect(page.body).toMatchObject({ items: [{ id: old.id }], nextCursor: old.id });
    expect((await list(ops, `?limit=1&cursor=${page.body.nextCursor}`)).body).toMatchObject({ items: [{ id: recent.id }], nextCursor: null });
    expect((await list(ops, "?state=OPEN")).status).toBe(422);
    expect((await opsSummary())).toMatchObject({ operations: { returnRequestsWaiting: 1 }, alerts: expect.arrayContaining(["RETURN_REQUESTS_WAITING"]) });

    const decision = (staff: StaffIdentity) => call(decisionRoute.POST, "POST", `/staff/return-requests/${old.id}/decision`, {
      staff: `${staff.authUserId}:aal2`, params: { requestId: old.id }, body: { decision: "APPROVE", message: "", expectedVersion: 1 },
    });
    expect((await decision(support)).status).toBe(403);
    expect(await decision(ops)).toMatchObject({ status: 200, body: { state: "APPROVED", staffMessage: null } });
    const recorded = await call(recordReturnRoute, "POST", `/staff/orders/${first.orderId}/returns`, {
      staff: `${ops.authUserId}:aal2`, params: { orderId: first.orderId },
      body: {
        lines: [{ orderLineId: first.line.id, quantity: 1 }], reason: "FAULTY", sealed: false, disposition: "WRITE_OFF", collectionFeeRwf: 0, note: "Broken",
        returnRequestId: old.id,
      },
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    expect(await stored(old.id)).toMatchObject({ state: "COMPLETED" });
    expect((await opsSummary()).alerts).not.toContain("RETURN_REQUESTS_WAITING");
  });
});

// ---- the shop's money -------------------------------------------------------------------------

describe("what Staff → Returns shows first", () => {
  it("is every open request, the oldest first over its pages, and the overview counts those without an answer", async () => {
    const orders = [await delivered([single(5_000n)]), await delivered([single(6_000n)]), await delivered([single(7_000n)]), await delivered([single(8_000n)])];
    const requests: ReturnRequestView[] = [];
    for (const order of orders) {
      requests.push(await ask(order));
      advanceSeconds(60);
    }
    await decide(requests[0]!, "APPROVE");
    await decide(requests[1]!, "DECLINE", "We could not see the fault.");
    const first = await listReturnRequests(ops, { state: "OPEN", limit: 2 });
    expect(first.items.map((item) => [item.id, item.state])).toEqual([[requests[0]!.id, "APPROVED"], [requests[2]!.id, "REQUESTED"]]);
    const second = await listReturnRequests(ops, { state: "OPEN", limit: 2, cursor: first.nextCursor! });
    expect(second).toMatchObject({ items: [{ id: requests[3]!.id }], nextCursor: null });
    expect((await attentionCounts(false, now())).returnRequests).toBe(2);
  });
});

describe("the closed requests on Staff → Returns", () => {
  it("are listed the newest first, over every page and with requests of the same moment", async () => {
    const order = await delivered([bundle()]);
    const other = await delivered([bundle()]);
    const closed: string[] = [];
    for (const from of [order, order, other, other, order]) {
      const request = await ask(from);
      await cancelReturnRequest(from.viewer, from.orderId, request.id, key());
      closed.push(request.id);
      advanceSeconds(60);
    }
    // The third and the fourth are from the same moment, on two pages when only the time is compared.
    await ownerQuery("UPDATE commerce.return_requests SET created_at = (SELECT created_at FROM commerce.return_requests WHERE id = $1) WHERE id = $2", [closed[2], closed[3]]);
    const same = closed.slice(2, 4).sort().reverse();
    const newest = [closed[4]!, ...same, closed[1]!, closed[0]!];
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await listReturnRequests(ops, { state: "CANCELLED", limit: 2, cursor });
      pages.push(page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(pages).toEqual([newest.slice(0, 2), newest.slice(2, 4), newest.slice(4)]);
    expect(pages[0]![1]).toBe(same[0]);

    // The other two ends as well; what is still open stays the oldest first.
    const [declined, late, done, last] = [await ask(order), await ask(other), await ask(order), await ask(other)];
    for (const request of [declined, late]) await decide(request, "DECLINE", "We could not see the fault.");
    await record(order.orderId, [{ id: order.line.id }], { returnRequestId: done.id });
    await record(other.orderId, [{ id: other.line.id }], { returnRequestId: last.id });
    await ownerQuery("UPDATE commerce.return_requests SET created_at = created_at + interval '1 minute' WHERE id = ANY($1::uuid[])", [[late.id, last.id]]);
    const ids = async (state: "DECLINED" | "COMPLETED") => (await listReturnRequests(ops, { state })).items.map((item) => item.id);
    expect(await ids("DECLINED")).toEqual([late.id, declined.id]);
    expect(await ids("COMPLETED")).toEqual([last.id, done.id]);
  });
});

// ---- what a page shows ------------------------------------------------------------------------

describe("the pages while return requests are off", () => {
  const lookups = async (fn: () => Promise<unknown>) => (await captureSql(fn)).queries.filter(({ query }) => !query.includes("settings_versions")).length;

  it("show an order the requests it has had, and staff the open ones, after one small lookup", async () => {
    const [answered, quiet] = [await delivered([single(5_000n)]), await delivered([single(6_000n)])];
    // On: everything shows, and nothing is looked up for it.
    expect([await showsReturns(quiet.orderId), await showsReturns()]).toEqual([true, true]);
    expect(await lookups(() => showsReturns(quiet.orderId))).toBe(0);
    const request = await ask(answered);
    await switchRequests(false);
    expect([await showsReturns(answered.orderId), await showsReturns(quiet.orderId), await showsReturns()]).toEqual([true, false, true]);
    // Our answer stays readable when nothing is open any more, and nothing new can be asked.
    await decide(request, "DECLINE", "We could not see the fault.");
    // Staff keep the page too, so that finishing the last one does not take it from under them.
    expect([await showsReturns(answered.orderId), await showsReturns(quiet.orderId), await showsReturns()]).toEqual([true, false, true]);
    expect(await getReturnOptions(answered.viewer, answered.orderId)).toMatchObject({ canAsk: false, requests: [{ state: "DECLINED", staffMessage: "We could not see the fault." }] });
    expect([await lookups(() => showsReturns(answered.orderId)), await lookups(() => showsReturns())]).toEqual([1, 1]);
  });

  it("show staff nothing when nobody ever asked: the overview needs only the answer that the menu already has", async () => {
    await switchRequests(false);
    expect(await showsReturns()).toBe(false);
    const counts = (await captureSql(() => attentionCounts(false, now()))).queries.filter(({ query }) => query.includes('"return_requests"'));
    expect(counts.map(({ query }) => /COUNT\(/.test(query))).toEqual([false]);
  });
});

describe("what the shopper is told about a refund", () => {
  const NONE = { checking: false, approved: false, direct: false, directPaid: false };
  const newsOf = async (id: string) => (await refundNews([id])).get(id) ?? NONE;
  const decideOn = async (orderId: string, decision: "APPROVE" | "REJECT") => {
    const refund = await db().refund.findFirstOrThrow({ where: { state: "REQUESTED", refundCase: { orderId } } });
    await decideRefund(finance, refund.id, { expectedVersion: refund.version, decision, reason: "Checked" }, key(), null);
  };
  /** Finance gave this much back before, so the payment can no longer pay all of a return. */
  const goodwill = async (order: Delivered, amountRwf: number) => {
    const receipt = await db().paymentReceipt.findFirstOrThrow({ where: { orderId: order.orderId } });
    await requestRefund(finance, { orderId: order.orderId, receiptId: receipt.id, amountRwf, reason: "Goodwill" }, key(), null);
    await decideOn(order.orderId, "APPROVE");
  };

  it("is that we are checking it until Finance approves it, also after a refusal (RF-17)", async () => {
    const order = await delivered([single(5_000n)]);
    const request = await ask(order);
    expect(await newsOf(request.id)).toEqual(NONE);
    await record(order.orderId, [{ id: order.line.id }], { returnRequestId: request.id });
    expect(await newsOf(request.id)).toEqual({ ...NONE, checking: true });
    await decideOn(order.orderId, "APPROVE");
    expect(await newsOf(request.id)).toEqual({ ...NONE, approved: true });

    const next = await delivered([single(5_000n)]);
    const second = await ask(next);
    await record(next.orderId, [{ id: next.line.id }], { returnRequestId: second.id });
    await decideOn(next.orderId, "REJECT");
    expect(await newsOf(second.id)).toEqual({ ...NONE, checking: true });
  });

  it("never points at a refund that the order page does not show: one that failed before a newer one from the same payment", async () => {
    const order = await delivered([single(5_000n), single(6_000n)]);
    const [first, second] = [await ask(order, asking([{ id: order.lines[0]!.id }])), await ask(order, asking([{ id: order.lines[1]!.id }]))];
    /** The refund for the return of this line is approved, and ends so. */
    const refund = async (line: string, request: string, state: "FAILED" | "SUCCEEDED") => {
      await record(order.orderId, [{ id: line }], { returnRequestId: request });
      const { id } = await db().refund.findFirstOrThrow({ where: { state: "REQUESTED", refundCase: { orderId: order.orderId } } });
      await decideOn(order.orderId, "APPROVE");
      await ownerQuery("UPDATE commerce.refunds SET state = $2::commerce.\"RefundState\" WHERE id = $1", [id, state]);
      return id;
    };
    const shown = async () => (await getCustomerOrderView(order.orderId, order.viewer)).refunds.map((r) => [r.id, r.state]);
    const failed = await refund(order.lines[0]!.id, first.id, "FAILED");
    expect(await shown()).toEqual([[failed, "FAILED"]]);
    expect(await newsOf(first.id)).toEqual({ ...NONE, approved: true });

    const paid = await refund(order.lines[1]!.id, second.id, "SUCCEEDED");
    expect(await shown()).toEqual([[paid, "SUCCEEDED"]]);
    expect([await newsOf(first.id), await newsOf(second.id)]).toEqual([{ ...NONE, checking: true }, { ...NONE, approved: true }]);
  });

  it("tells apart the two returns of one request", async () => {
    const order = await delivered([single(5_000n), single(6_000n)]);
    const request = await ask(order, asking(order.lines));
    await record(order.orderId, [{ id: order.lines[0]!.id }], { returnRequestId: request.id });
    await decideOn(order.orderId, "APPROVE");
    await record(order.orderId, [{ id: order.lines[1]!.id }], { returnRequestId: request.id });
    expect(await newsOf(request.id)).toEqual({ ...NONE, checking: true, approved: true });
  });

  it("is that BeautyBOX pays what the payment no longer can, which has no refund to wait for", async () => {
    // 5,000 and the delivery fee of 2,000 are owed.
    const all = await delivered([single(5_000n)]);
    const whole = await ask(all);
    await goodwill(all, 7_000);
    await record(all.orderId, [{ id: all.line.id }], { returnRequestId: whole.id });
    expect(await newsOf(whole.id)).toEqual({ ...NONE, direct: true });

    const some = await delivered([single(5_000n)]);
    const part = await ask(some);
    await goodwill(some, 4_000);
    await record(some.orderId, [{ id: some.line.id }], { returnRequestId: part.id });
    expect(await newsOf(part.id)).toEqual({ ...NONE, checking: true, direct: true });
  });

  it("is nothing when the collection cost as much as the item", async () => {
    const order = await delivered([single(1_500n)]);
    const request = await ask(order, asking([{ id: order.line.id }], { reason: "CHANGE_OF_MIND", sealed: true }));
    await record(order.orderId, [{ id: order.line.id }], { reason: "CHANGE_OF_MIND", sealed: true, collectionFeeRwf: 1_500, returnRequestId: request.id });
    expect(await newsOf(request.id)).toEqual(NONE);
  });
});

describe("the shop's earnings while a request is open", () => {
  it("holds back only that shop's earnings from that order, and frees them when the request closes", async () => {
    await lowMinimum();
    const order = await delivered([single(20_000n, FAST), single(30_000n, FAST)]);
    const [mine, theirs] = order.sellerIds as [string, string];
    await delivered([single(10_000n, { ...FAST, sellerId: mine })]);
    for (const id of [mine, theirs]) await giveDestination(id);
    advanceSeconds(49 * 3_600); // the 48-hour hold of "Faster payout" is over, the 7 days are not
    expect([await matured(mine), await matured(theirs)]).toEqual([27_000n, 27_000n]);
    expect(await held(mine)).toBe(0n);

    const request = await ask(order);
    expect([await held(mine), await held(theirs)]).toEqual([18_000n, 0n]);
    expect(await getVendorMoney({ sellerId: mine })).toMatchObject({ balances: { maturedRwf: 27_000 }, heldForReturnsRwf: 18_000 });
    expect((await listPayoutEligibleSellers(finance)).find((s) => s.sellerId === mine)).toMatchObject({ maturedRwf: 27_000, heldForReturnsRwf: 18_000 });
    // Too much: only the other order's 9,000 can go. The other shop is paid in full.
    expect(await refused(reserve(mine, 9_001))).toMatchObject({ payoutCode: "PAYOUT_OVER_BALANCE", message: expect.stringMatching(/RWF 9,000/) });
    expect(await reserve(theirs)).toMatchObject({ amountRwf: 27_000n });
    const paid = await reserve(mine);
    expect(paid.amountRwf).toBe(9_000n);
    // The payout took none of the held money, so all of it is still held afterwards.
    expect(await held(mine)).toBe(18_000n);
    const approved = await approvePayout(admin, paid.id, { expectedVersion: paid.version }, key(), null);
    await resolvePayout(finance, paid.id, { expectedVersion: approved.version, outcome: "PAID", note: "Sent", providerReference: "TX-1" }, key(), null);
    expect(await refused(reserve(mine))).toMatchObject({ payoutCode: "PAYOUT_BELOW_MINIMUM" });

    await decide(request, "DECLINE", "The item was used.");
    expect(await held(mine)).toBe(0n);
    expect(await getVendorMoney({ sellerId: mine })).toMatchObject({ heldForReturnsRwf: 0 });
    const freed = await reserve(mine);
    expect(freed.amountRwf).toBe(18_000n);

    // Asked again when that money has gone out: there is nothing left to hold, and later earnings are not touched.
    await ask(order);
    expect(await held(mine)).toBe(0n);
  });

  it("holds an earning that matures while the request is open, and what is left after a return", async () => {
    await lowMinimum();
    const order = await delivered([{ subtotalRwf: 20_000n, lines: [{ quantity: 2, unitPriceRwf: 10_000n }], ...FAST }]);
    const sellerId = order.sellerIds[0]!;
    await giveDestination(sellerId);
    const request = await ask(order, asking([{ id: order.line.id, quantity: 2 }]));
    expect(await held(sellerId)).toBe(0n); // not matured: it could not be paid out anyway
    // One unit goes back before the earning matures: 9,000 of its net and the 2,000 delivery fee.
    await record(order.orderId, [{ id: order.line.id }], { returnRequestId: request.id, disposition: "RETURN_TO_SELLER" });
    expect([await matured(sellerId), await held(sellerId)]).toEqual([-11_000n, 0n]);
    advanceSeconds(49 * 3_600);
    // The rest waits for the other unit.
    expect([await matured(sellerId), await held(sellerId)]).toEqual([7_000n, 7_000n]);
    expect(await refused(reserve(sellerId))).toMatchObject({ payoutCode: "PAYOUT_BELOW_MINIMUM" });
    await decide(await getReturnOptions(order.viewer, order.orderId).then((options) => options.requests[0]!), "CLOSE", "The second item was used.");
    expect((await reserve(sellerId)).amountRwf).toBe(7_000n);
  });

  it("does not hold what an earlier payout already paid out, also after a payout that failed", async () => {
    await lowMinimum();
    const order = await delivered([single(20_000n, FAST)]);
    const sellerId = order.sellerIds[0]!;
    await delivered([single(10_000n, { ...FAST, sellerId })]);
    await giveDestination(sellerId);
    advanceSeconds(49 * 3_600);
    const failed = await reserve(sellerId);
    const processing = await approvePayout(admin, failed.id, { expectedVersion: failed.version }, key(), null);
    await resolvePayout(finance, failed.id, { expectedVersion: processing.version, outcome: "FAILED", note: "Wrong number" }, key(), null);
    advanceSeconds(1);
    // Nothing went out: all 18,000 of the order is still here to hold.
    const request = await ask(order);
    expect(await held(sellerId)).toBe(18_000n);
    await cancelReturnRequest(order.viewer, order.orderId, request.id, key());
    advanceSeconds(1);
    // 25,000 of 27,000 goes out: at most the 2,000 left can still be this order's.
    await reserve(sellerId, 25_000);
    await ask(order);
    expect(await held(sellerId)).toBe(2_000n);
  });

  /** One shop whose earnings can be paid out whole, without commission, and at once unless its earnings have a hold. */
  const shopOf = async (prices: bigint[], holdHours = 0) => {
    await setShopperAccountsForTests(true, true, { return_requests_enabled: true, min_payout_rwf: 1_000, trusted_payout_hold_hours: holdHours });
    const free = { commissionBpsOverride: 0, fastPayoutEnabled: true };
    const orders = [await delivered([single(prices[0]!, free)])];
    const sellerId = orders[0]!.sellerIds[0]!;
    await giveDestination(sellerId);
    const earn = async (price: bigint, faster = true) => delivered([single(price, { ...free, sellerId, fastPayoutEnabled: faster })]);
    for (const price of prices.slice(1)) orders.push(await earn(price));
    return { sellerId, orders, earn };
  };
  const finish = async (payout: Awaited<ReturnType<typeof reserve>>, outcome: "PAID" | "FAILED") => {
    const approved = await approvePayout(admin, payout.id, { expectedVersion: payout.version }, key(), null);
    await resolvePayout(finance, payout.id, { expectedVersion: approved.version, outcome, note: "Checked", ...(outcome === "PAID" ? { providerReference: key() } : {}) }, key(), null);
  };

  it("keeps money held when a second request opens after partial payouts", async () => {
    const { sellerId, orders: [x, b], earn } = await shopOf([10_000n, 10_000n]);
    await finish(await reserve(sellerId, 10_000), "PAID");
    await ask(x!);
    expect(await held(sellerId)).toBe(10_000n);
    expect(await refused(reserve(sellerId))).toMatchObject({ payoutCode: "PAYOUT_BELOW_MINIMUM" });
    await earn(5_000n);
    await finish(await reserve(sellerId), "PAID");
    expect([await matured(sellerId), await held(sellerId)]).toEqual([10_000n, 10_000n]);
    await ask(b!);
    expect([await matured(sellerId), await held(sellerId)]).toEqual([10_000n, 10_000n]);
    expect(await refused(reserve(sellerId))).toMatchObject({ payoutCode: "PAYOUT_BELOW_MINIMUM" });
  });

  it.each([48, 168])("keeps the money that a return took before its own earning matured, with a hold of %i hours", async (hours) => {
    const { sellerId, orders: [x], earn } = await shopOf([20_000n], 48);
    advanceSeconds(49 * 3_600);
    // Another order goes back before its earning matured. Its charge counts at once, so for now it comes out of the first order's money.
    const w = await earn(10_000n, hours === 48);
    await record(w.orderId, [{ id: w.line.id }], { reason: "CHANGE_OF_MIND", sealed: true });
    expect(await matured(sellerId)).toBe(10_000n);
    await finish(await reserve(sellerId), "PAID");
    // The first order's 7 days end before 168 hours do, so then the shopper asks while nothing is on the balance.
    if (hours === 48) advanceSeconds(49 * 3_600);
    await ask(x!);
    if (hours === 168) {
      expect(await matured(sellerId)).toBe(0n);
      advanceSeconds(169 * 3_600);
    }
    // The other earning has matured and gave the 10,000 back. All of it is the first order's.
    expect([await matured(sellerId), await held(sellerId)]).toEqual([10_000n, 10_000n]);
    expect(await getVendorMoney({ sellerId })).toMatchObject({ balances: { maturedRwf: 10_000 }, heldForReturnsRwf: 10_000 });
    expect(await refused(reserve(sellerId))).toMatchObject({ payoutCode: "PAYOUT_BELOW_MINIMUM" });
  });

  it("holds too much rather than too little after a payout of the build before M4b", async () => {
    const { sellerId, orders: [x, b], earn } = await shopOf([10_000n, 10_000n]);
    const paid = await reserve(sellerId, 15_000);
    await finish(paid, "PAID");
    // What that build leaves out.
    await ownerQuery("UPDATE commerce.vendor_payouts SET payout_number = NULL, balance_left_rwf = NULL, earnings_counted = NULL WHERE id = $1", [paid.id]);
    await ask(x!);
    // Up to the whole earning, never more than there is.
    expect(await held(sellerId)).toBe(10_000n);
    expect(await getVendorMoney({ sellerId })).toMatchObject({ balances: { maturedRwf: 5_000 }, heldForReturnsRwf: 5_000 });
    await earn(8_000n);
    expect((await reserve(sellerId)).amountRwf).toBe(3_000n);
    await ask(b!);
    expect(await getVendorMoney({ sellerId })).toMatchObject({ balances: { maturedRwf: 10_000 }, heldForReturnsRwf: 10_000 });
  });

  it("frees a shop's earnings once its own items are recorded, while BeautyBOX's are still awaited", async () => {
    await shopOf([1_000n]);
    const order = await delivered([single(15_000n, { firstParty: true }), { subtotalRwf: 20_000n, lines: [{ quantity: 2, unitPriceRwf: 10_000n }], commissionBpsOverride: 0, fastPayoutEnabled: true }]);
    const [own, shops] = order.lines;
    const sellerId = order.sellerIds[1]!;
    const request = await ask(order, asking([{ id: own!.id }, { id: shops!.id }], { reason: "CHANGE_OF_MIND", sealed: true }));
    expect(await held(sellerId)).toBe(20_000n);
    await record(order.orderId, [{ id: shops!.id }], { returnRequestId: request.id, reason: "CHANGE_OF_MIND", sealed: true, disposition: "RETURN_TO_SELLER" });
    expect(await stored(request.id)).toMatchObject({ state: "APPROVED" });
    // The unit that was kept.
    expect([await matured(sellerId), await held(sellerId)]).toEqual([10_000n, 0n]);
    expect((await listPayoutEligibleSellers(finance)).find((s) => s.sellerId === sellerId)).toMatchObject({ maturedRwf: 10_000, heldForReturnsRwf: 0 });
  });

  it("finds the shops with an open request in one query for the payout list", async () => {
    const order = await delivered([single(20_000n, FAST), single(30_000n, FAST), single(5_000n, FAST), single(6_000n, FAST)]);
    advanceSeconds(49 * 3_600);
    const queries = async () => (await captureSql(() => listPayoutEligibleSellers(finance))).queries.length;
    const none = await queries();
    // The balances, and the open requests of all shops.
    expect(none).toBe(2);
    await ask(order);
    const list = await listPayoutEligibleSellers(finance);
    expect(list.filter((shop) => shop.heldForReturnsRwf > 0)).toMatchObject([{ sellerId: order.sellerIds[0], heldForReturnsRwf: 18_000 }]);
    // Only that shop is looked at further.
    expect(await queries()).toBe(none + 2);
  });

  // Without a hold, where seed 40 once found a second request that let go of held money. And with holds of 48 and 168
  // hours, where returns come before and after the earning matures: 9, 11, 13, 15 and 18 once found too little held.
  it.each([
    [1, "no"], [2, "no"], [3, "no"], [40, "no"], ...[1, 9, 11, 13, 15, 18].map((seed) => [seed, "48 and 168 hour"] as const),
  ] as const)("never frees or pays held money over a random history (seed %i, %s holds)", async (seed, holds) => {
    const next = randomOf(seed * 2_654_435_761);
    const timed = holds !== "no";
    const pick = <T>(list: T[]): T | undefined => list[Math.floor(next() * list.length)];
    const { sellerId, orders, earn } = await shopOf([10_000n, 7_000n], timed ? 48 : 0);
    const deliveredAt = new Map(orders.map((order) => [order.orderId, now()]));
    const open = new Map<string, ReturnRequestView>();
    const returned = new Set<string>();
    let outstanding: Awaited<ReturnType<typeof reserve>> | null = null;
    const log: string[] = [];
    // What is really left of each order, if the payouts took their money from orders at random. It follows the ledger.
    const really = new MoneyLeft(randomOf(seed));
    const followed = new Set<string>();
    let known = true;
    /** What finance sees, checked against the ledger itself each time. */
    const look = async () => {
      const { balances, heldForReturnsRwf } = await getVendorMoney({ sellerId });
      const at = now();
      const slices = orders.filter((order) => open.has(order.orderId)).map((order) => order.vendorOrderIds[0]!);
      const ledger = await db().vendorLedgerEntry.findMany({ where: { sellerId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      const matures = () => ledger.filter((e) => e.type === "EARNING" && e.availableAt <= at && really.pending.has(e.vendorOrderId!))
        .forEach((e) => really.matures(e.vendorOrderId!));
      const why = log.join(", ");
      matures();
      for (const entry of ledger.filter((e) => !followed.has(e.id))) {
        followed.add(entry.id);
        const amount = Math.abs(Number(entry.amountRwf));
        if (entry.type === "EARNING") really.earns(entry.vendorOrderId!, amount);
        else if (entry.type === "PAYOUT_DEBIT") {
          const short = really.pays(amount, slices);
          if (known) expect(short, `${why}, which needs held money`).toBe(0);
        }
        else if (entry.type === "PAYOUT_REVERSAL") known = really.fails() && known;
        else really.charges(entry.vendorOrderId!, amount);
      }
      matures();
      const earned: Record<string, number> = {};
      for (const e of ledger) if (e.vendorOrderId && (e.amountRwf < 0n || e.availableAt <= at)) earned[e.vendorOrderId] = (earned[e.vendorOrderId] ?? 0) + Number(e.amountRwf);
      expect(heldForReturnsRwf, why).toBeLessThanOrEqual(slices.reduce((sum, id) => sum + Math.max(0, earned[id] ?? 0), 0));
      expect(heldForReturnsRwf, why).toBeLessThanOrEqual(Math.max(0, balances.maturedRwf));
      // The whole record of every payout says the same as the part that is read.
      const all = await db().vendorPayout.findMany({ where: { sellerId, state: { notIn: ["FAILED", "CANCELLED"] } }, orderBy: { payoutNumber: "asc" } });
      const records = all.map((p): PayoutRecord => ({ balanceLeft: Number(p.balanceLeftRwf), earnings: p.earningsCounted as Record<string, number> }));
      const inAll = Number(await held(sellerId));
      expect(inAll, why).toBe(heldEarnings(records, earned, slices));
      if (known) expect(inAll, why).toBeGreaterThanOrEqual(really.left(slices));
      return { matured: balances.maturedRwf, held: heldForReturnsRwf };
    };
    const earnsNext = async () => {
      const price = 1_000 * (1 + Math.floor(next() * 12));
      const faster = !timed || next() < 0.5;
      const order = await earn(BigInt(price), faster);
      orders.push(order);
      deliveredAt.set(order.orderId, now());
      log.push(`${orders.length - 1} earns ${price}${faster ? "" : " on the long hold"}`);
      return order;
    };
    if (timed) {
      // The first two have matured when another one goes back before its own earning does. The rest is random.
      advanceSeconds(49 * 3_600);
      const early = await earnsNext();
      await record(early.orderId, [{ id: early.line.id }], { reason: "CHANGE_OF_MIND", sealed: true });
      returned.add(early.orderId);
      log.push("which is returned");
    }
    for (let step = 0; step < 22; step += 1) {
      if (timed && next() < 0.2) {
        const hours = 12 + Math.floor(next() * 60);
        advanceSeconds(hours * 3_600);
        log.push(`${hours} hours pass`);
      }
      const before = await look();
      const action = next();
      const quiet = orders.filter((order) => !open.has(order.orderId) && !returned.has(order.orderId)
        && now().getTime() - deliveredAt.get(order.orderId)!.getTime() < 167 * HOUR);
      if (action < 0.2) {
        await earnsNext();
      } else if (action < 0.45) {
        const order = pick(quiet);
        if (!order) continue;
        log.push(`${orders.indexOf(order)} opens`);
        open.set(order.orderId, await ask(order));
        expect((await look()).held, log.join(", ")).toBeGreaterThanOrEqual(before.held);
      } else if (action < 0.58) {
        const order = pick(orders.filter((o) => open.has(o.orderId)));
        if (!order) continue;
        const request = open.get(order.orderId)!;
        const how = pick(["cancelled", "declined", "recorded"])!;
        log.push(`${orders.indexOf(order)} ${how}`);
        if (how === "cancelled") await cancelReturnRequest(order.viewer, order.orderId, request.id, key());
        else if (how === "declined") await decide(request, "DECLINE", "The item was used.");
        else {
          await record(order.orderId, [{ id: order.line.id }], { returnRequestId: request.id });
          returned.add(order.orderId);
        }
        open.delete(order.orderId);
      } else if (action < 0.65) {
        // A clawback that no request asked for.
        const order = pick(quiet);
        if (!order) continue;
        log.push(`${orders.indexOf(order)} is returned`);
        await record(order.orderId, [{ id: order.line.id }]);
        returned.add(order.orderId);
      } else if (outstanding) {
        const how = pick(["PAID", "FAILED", "CANCELLED"] as const)!;
        log.push(`the payout is ${how}`);
        if (how === "CANCELLED") await resolvePayout(finance, outstanding.id, { expectedVersion: outstanding.version, outcome: how, note: "Not now" }, key(), null);
        else await finish(outstanding, how);
        outstanding = null;
      } else {
        const payable = before.matured - before.held;
        if (payable < 1_000) {
          expect(await refused(reserve(sellerId, 1_000)), log.join(", ")).toMatchObject({ payoutCode: "PAYOUT_BELOW_MINIMUM" });
          continue;
        }
        expect(await refused(reserve(sellerId, payable + 1)), log.join(", ")).toMatchObject({ payoutCode: "PAYOUT_OVER_BALANCE" });
        const amount = next() < 0.5 ? payable : 1_000 + Math.floor(next() * (payable - 999));
        log.push(`pays ${amount}`);
        outstanding = await reserve(sellerId, amount);
        expect(await look(), log.join(", ")).toEqual({ matured: before.matured - amount, held: before.held });
      }
    }
    await look();
  });

  it("waits for the shop's row in every step that starts, ends or reads a hold, so that none falls inside a payout", async () => {
    await lowMinimum();
    // Another shop's item is in the same order: recording it can be what completes a request.
    const order = await delivered([single(20_000n, FAST), { subtotalRwf: 12_000n, lines: [{ quantity: 2, unitPriceRwf: 6_000n }], ...FAST }]);
    const [mine, theirs] = order.lines;
    const sellerId = order.sellerIds[0]!;
    await giveDestination(sellerId);
    advanceSeconds(49 * 3_600);
    let request!: ReturnRequestView;
    const again = async () => { request = await ask(order); };
    const recordLine = (line: { id: string }) => record(order.orderId, [{ id: line.id }], { returnRequestId: request.id, disposition: "RETURN_TO_SELLER" });
    const steps: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["ask", async () => undefined, again],
      ["cancel", async () => undefined, () => cancelReturnRequest(order.viewer, order.orderId, request.id, key())],
      ["decline", again, () => decide(request, "DECLINE", "Not faulty")],
      ["close", async () => { await again(); request = await decide(request, "APPROVE"); }, () => decide(request, "CLOSE", "Not faulty")],
      ["reserve a payout", async () => undefined, () => reserve(sellerId)],
      ["record this shop's part, which the request does not end with", async () => { request = await ask(order, asking([{ id: mine!.id }, { id: theirs!.id }])); }, () => recordLine(mine!)],
      ["complete it with the other shop's part", async () => undefined, () => recordLine(theirs!)],
    ];
    for (const [name, prepare, step] of steps) {
      await prepare();
      let free = false;
      let holding: Promise<void> | undefined;
      await transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM commerce.sellers WHERE id = ${sellerId}::uuid FOR NO KEY UPDATE`;
        holding = step().then(() => expect(free, name).toBe(true));
        holding.catch(() => undefined);
        // Long enough for a step that does not wait to finish.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        free = true;
      });
      await holding;
    }
  });

  it("never reserves a payout that includes a held earning, under parallel load", async () => {
    await lowMinimum();
    for (let round = 0; round < 6; round += 1) {
      const order = await delivered([single(20_000n, FAST)]);
      const sellerId = order.sellerIds[0]!;
      await delivered([single(10_000n, { ...FAST, sellerId })]);
      await giveDestination(sellerId);
      advanceSeconds(49 * 3_600);
      const [asked, ...payouts] = await Promise.allSettled([ask(order), reserve(sellerId), reserve(sellerId), reserve(sellerId)]);
      expect(asked!.status, JSON.stringify(asked)).toBe("fulfilled");
      const made = payouts.filter((p): p is PromiseFulfilledResult<Awaited<ReturnType<typeof reserve>>> => p.status === "fulfilled");
      expect(made).toHaveLength(1);
      const amount = made[0]!.value.amountRwf;
      // The payout came first and took everything, or the request came first and kept its 18,000.
      expect([27_000n, 9_000n]).toContain(amount);
      expect([await matured(sellerId), await held(sellerId)]).toEqual(amount === 27_000n ? [0n, 0n] : [18_000n, 18_000n]);
    }
  });
});

// ---- messages, and the account ----------------------------------------------------------------

describe("e-mail and account", () => {
  it("sends one e-mail per step and never puts the shopper's details in it", async () => {
    const order = await delivered([bundle()]);
    const personal = "My number is 0788 555 111, the seal was broken";
    const requestKey = key();
    const input = asking([{ id: order.line.id }], { details: personal });
    const request = await createReturnRequest(order.viewer, order.orderId, input, requestKey);
    await createReturnRequest(order.viewer, order.orderId, input, requestKey);
    await drainJobs();
    expect(email.sent).toHaveLength(1);
    const approved = await decide(request, "APPROVE", "Rider Eric comes on Monday.");
    await drainJobs();
    expect(email.sent).toHaveLength(2);
    await decide(approved, "CLOSE", "The item was used by Amina.");
    await drainJobs();
    expect(email.sent).toHaveLength(3);
    const declined = await ask(order, input);
    await decide(declined, "DECLINE", "Used by Amina.");
    await drainJobs();
    expect(email.sent).toHaveLength(5);
    // Cancelling is the shopper's own step: they know it already.
    await cancelReturnRequest(order.viewer, order.orderId, (await ask(order)).id, key());
    await drainJobs();
    expect(email.sent).toHaveLength(6);

    const events = (await db().notification.findMany({ where: { event: { startsWith: "RETURN_" } }, orderBy: [{ createdAt: "asc" }] })).map((n) => [n.event, n.state]);
    expect(events).toEqual(["RETURN_REQUESTED", "RETURN_APPROVED", "RETURN_CLOSED", "RETURN_REQUESTED", "RETURN_DECLINED", "RETURN_REQUESTED"].map((event) => [event, "ACCEPTED"]));
    for (const message of email.sent) {
      expect(message.to).toBe("buyer@example.com");
      expect(message.subject).toContain(order.order.reference);
      const text = `${message.subject} ${message.text} ${message.html}`;
      for (const secret of [personal, "0788", "+250788555111", "seal was broken", "Eric", "Amina", "Blue gate"]) expect(text).not.toContain(secret);
    }
  });

  it("blocks account deletion while a request is open", async () => {
    const order = await delivered([bundle()]);
    const { customer } = await account();
    await db().orderClaim.create({ data: { orderId: order.orderId, customerId: customer.customerId, proof: "GUEST_SESSION" } });
    const viewer: OrderViewer = { guestSession: null, orderSessionTokens: [], customer };
    const request = await ask(order, undefined, viewer);
    expect(await refused(deletion(customer))).toMatchObject({ code: "ACTION_NOT_ALLOWED", message: `Order ${order.order.reference} has an open return request. You can delete your account when that request is finished.` });
    const approved = await decide(request, "APPROVE");
    expect(await refused(deletion(customer))).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    await decide(approved, "CLOSE", "The item was used.");
    await deletion(customer);
    // The request stays with the order, and the account's access to both is gone.
    expect(await stored(request.id)).toMatchObject({ state: "DECLINED" });
    expect(await refused(getReturnOptions(viewer, order.orderId))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("never lets a request and the deletion of its account both succeed", async () => {
    for (let round = 0; round < 4; round += 1) {
      const order = await delivered([bundle()]);
      const { customer } = await account();
      await db().orderClaim.create({ data: { orderId: order.orderId, customerId: customer.customerId, proof: "GUEST_SESSION" } });
      const viewer: OrderViewer = { guestSession: null, orderSessionTokens: [], customer };
      const [asked, deleted] = await Promise.allSettled([ask(order, undefined, viewer), deletion(customer)]);
      expect([asked.status, deleted.status].sort()).toEqual(["fulfilled", "rejected"]);
    }
  });
});

describe("a command that cannot finish", () => {
  it("says that an order is busy only when it had started, not when the database had no connection for it", async () => {
    const original = db();
    const one = createPrismaClient(process.env.DATABASE_URL!, 1);
    setDbForTests(one);
    try {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let started!: () => void;
      const holding = new Promise<void>((resolve) => { started = resolve; });
      const holder = one.$transaction(async () => { started(); await released; }, { timeout: 30_000 });
      await holding;
      // The only connection is taken: an error that is reported and logged, not a 409 about somebody's order.
      const error = await refused(commandTransaction(async () => undefined));
      release();
      await holder;
      expect(error).toMatchObject({ code: "P2028", message: expect.stringContaining("Unable to start a transaction") });
      expect(error).not.toBeInstanceOf(DomainError);
      // It had begun and took too long: everything is undone, and the person tries again.
      expect(isCommandTimeout(await refused(one.$transaction(async (tx) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        await tx.order.count();
      }, { timeout: 100 })))).toBe(true);
    } finally {
      setDbForTests(original);
      await one.$disconnect();
    }
  });
});

// ---- how long the words are kept --------------------------------------------------------------

describe("the words of a closed request (DR-206)", () => {
  /** One second before, or after, twelve months from `from`. */
  const twelveMonthsAfter = (from: Date, seconds: number) => {
    const then = new Date(from);
    then.setUTCFullYear(then.getUTCFullYear() + 1);
    advanceSeconds((then.getTime() - now().getTime()) / 1000 + seconds);
  };

  it("go twelve months after it was closed, however it was closed, and nothing else changes", async () => {
    // Away from a leap day, where JavaScript and PostgreSQL count a year differently.
    advanceSeconds((Date.UTC(now().getUTCFullYear() + 1, 0, 10) - now().getTime()) / 1000);
    const words = "It smells of <b>paint</b>";
    const orders = await Promise.all([1, 2, 3].map(() => delivered([single(5_000n)])));
    const [declined, cancelled, completed] = await Promise.all(orders.map((order) => ask(order, asking([{ id: order.line.id }], { details: words }))));
    await decide(declined!, "DECLINE", "We cannot take it back.");
    await cancelReturnRequest(orders[1]!.viewer, orders[1]!.orderId, cancelled!.id, key());
    await decide(completed!, "APPROVE", "We come tomorrow.");
    await record(orders[2]!.orderId, [{ id: orders[2]!.line.id }], { returnRequestId: completed!.id });
    const ids = [declined!.id, cancelled!.id, completed!.id];
    const before = await Promise.all(ids.map(stored));
    expect(before.map((row) => [row.state, row.details, row.staffMessage])).toEqual([
      ["DECLINED", words, "We cannot take it back."], ["CANCELLED", words, null], ["COMPLETED", words, "We come tomorrow."],
    ]);
    const times = before.map((row) => row.updatedAt.getTime());

    twelveMonthsAfter(new Date(Math.min(...times)), -1);
    expect(await eraseReturnWords()).toBe(0);
    twelveMonthsAfter(new Date(Math.max(...times)), 1);
    await runHousekeepingSafely();
    expect(await Promise.all(ids.map(stored))).toEqual(before.map((row) => ({ ...row, details: "", staffMessage: null })));
    expect(await eraseReturnWords()).toBe(0);
  });

  it("stay while the request is open, however old it is", async () => {
    const [waiting, approved] = await Promise.all([1, 2].map(() => delivered([single(5_000n)])));
    const [a, b] = [await ask(waiting!, asking([{ id: waiting!.line.id }], { details: "One" })), await ask(approved!, asking([{ id: approved!.line.id }], { details: "Two" }))];
    await decide(b, "APPROVE", "We come tomorrow.");
    advanceSeconds(800 * DAY_SECONDS);
    expect(await eraseReturnWords()).toBe(0);
    expect([(await stored(a.id)).details, (await stored(b.id)).details, (await stored(b.id)).staffMessage]).toEqual(["One", "Two", "We come tomorrow."]);
  });
});

/** Deletes the account with a code of its own. */
async function deletion(customer: CustomerContext): Promise<void> {
  startFreshRateLimitWindow(3600);
  const browserToken = newOpaqueToken();
  const { codeId } = await issueCode({ purpose: "DELETE_ACCOUNT", email: customer.email, customerId: customer.customerId, sessionId: customer.sessionId, browserToken });
  const input = { codeId, code: await shopperCode(customer.email), confirm: "DELETE" as const };
  return deleteAccount(customer, input, browserToken, { guestSession: null, orderSessionTokens: [] });
}
