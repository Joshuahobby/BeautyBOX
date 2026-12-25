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
import { sellerBalances } from "@/modules/ledger/ledger";
import { opsSummary } from "@/modules/ops/summary";
import { approvePayout, reservePayout, resolvePayout } from "@/modules/payouts/payouts";
import { listPayoutEligibleSellers } from "@/modules/payouts/read";
import { deleteAccount } from "@/modules/customers/deletion";
import { issueCode } from "@/modules/customers/codes";
import type { CustomerContext } from "@/modules/customers/identity";
import { getOrderReturns } from "@/modules/returns/read";
import {
  cancelReturnRequest, createReturnRequest, decideReturnRequest, getReturnOptions, heldForReturnRequests, type ReturnRequestView,
} from "@/modules/returns/requests";
import { acceptReturn, type AcceptReturnInput } from "@/modules/returns/returns";
import { now, setClockForTests } from "@/modules/shared/clock";
import type { StaffIdentity } from "@/modules/staff/identity";
import { getVendorMoney } from "@/modules/vendors/money";
import { encryptField, newOpaqueToken } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { account, openLink } from "./account-order-helpers";
import { setShopperAccountsForTests, shopperCode, TestBrowser } from "./customer-helpers";
import { advanceSeconds, drainJobs, key, ownerQuery, resetDatabase, seedShop, startFreshRateLimitWindow } from "./harness";
import { call, seedThirdPartyOrder, staffIdentity, type ThirdPartySellerSeed } from "./vendor-helpers";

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
const held = (sellerId: string) => transaction((tx) => heldForReturnRequests(tx, sellerId));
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
      expect(await getReturnOptions(order.viewer, order.orderId)).toMatchObject({ canAsk: false, requests: [{ state: "REQUESTED" }] });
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
    expect(both.find((result): result is PromiseRejectedResult => result.status === "rejected")!.reason).toMatchObject({ code: "VALIDATION_ERROR" });
    const request = (both.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<ReturnRequestView>).value;

    // One unit is left, for a request or for a return recorded without one.
    expect((await getReturnOptions(order.viewer, order.orderId)).lines).toMatchObject([{ quantity: 3, requestableQuantity: 1 }]);
    expect((await getOrderReturns(ops, order.orderId)).lines).toMatchObject([{ returnedQuantity: 0, returnableQuantity: 1 }]);
    expect(await refused(record(order.orderId, [{ id: order.line.id, quantity: 2 }]))).toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringMatching(/return request/) });
    await record(order.orderId, [{ id: order.line.id }]);
    expect(await refused(ask(order))).toMatchObject({ code: "VALIDATION_ERROR" });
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

  it("answers 404 on every route while return requests are off", async () => {
    const order = await delivered([bundle()]);
    const request = await ask(order);
    await switchRequests(false);
    const params = { orderId: order.orderId };
    const browser = new TestBrowser();
    await openLink(browser, order.orderId);
    const before = await db().rateLimitBucket.count();
    const answers = [
      await browser.call(requestsRoute.GET, "GET", "/orders/x/return-requests", { params }),
      // Before the origin, the key or the body is looked at.
      await browser.call(requestsRoute.POST, "POST", "/orders/x/return-requests", { params, origin: "https://evil.example", key: null, body: {} }),
      await browser.call(cancelRoute.POST, "POST", "/orders/x/return-requests/y/cancel", { params: { ...params, requestId: request.id }, key: null }),
      await call(staffRequestsRoute.GET, "GET", "/staff/return-requests"),
      await call(decisionRoute.POST, "POST", "/staff/return-requests/y/decision", { params: { requestId: request.id }, key: null }),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([404, 404, 404, 404, 404]);
    expect(await db().rateLimitBucket.count()).toBe(before);
    // The shop's money stays held, and Operations can still finish what was asked.
    expect(await record(order.orderId, [{ id: order.line.id }], { returnRequestId: request.id })).toMatchObject({ dryRun: false });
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
    expect((await getReturnOptions(order.viewer, order.orderId)).requests.map((r) => [r.state, r.estimate, r.recordedRefundRwf]).sort()).toEqual([
      ["COMPLETED", null, 1_000], ["COMPLETED", null, 2_999],
    ]);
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

  it("waits for the shop's row in every step that starts, ends or reads a hold, so that none falls inside a payout", async () => {
    await lowMinimum();
    const order = await delivered([single(20_000n, FAST)]);
    const sellerId = order.sellerIds[0]!;
    await giveDestination(sellerId);
    advanceSeconds(49 * 3_600);
    let request!: ReturnRequestView;
    const again = async () => { request = await ask(order); };
    const steps: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["ask", async () => undefined, again],
      ["cancel", async () => undefined, () => cancelReturnRequest(order.viewer, order.orderId, request.id, key())],
      ["decline", again, () => decide(request, "DECLINE", "Not faulty")],
      ["close", async () => { await again(); request = await decide(request, "APPROVE"); }, () => decide(request, "CLOSE", "Not faulty")],
      ["reserve a payout", async () => undefined, () => reserve(sellerId)],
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
    expect(events).toEqual(["RETURN_REQUESTED", "RETURN_APPROVED", "RETURN_DECLINED", "RETURN_REQUESTED", "RETURN_DECLINED", "RETURN_REQUESTED"].map((event) => [event, "ACCEPTED"]));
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
    expect(await refused(deletion(customer))).toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringContaining(order.order.reference) });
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

/** Deletes the account with a code of its own. */
async function deletion(customer: CustomerContext): Promise<void> {
  startFreshRateLimitWindow(3600);
  const browserToken = newOpaqueToken();
  const { codeId } = await issueCode({ purpose: "DELETE_ACCOUNT", email: customer.email, customerId: customer.customerId, sessionId: customer.sessionId, browserToken });
  const input = { codeId, code: await shopperCode(customer.email), confirm: "DELETE" as const };
  return deleteAccount(customer, input, browserToken, { guestSession: null, orderSessionTokens: [] });
}
