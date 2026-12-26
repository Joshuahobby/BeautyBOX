import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as orderReviewsRoute from "@/app/api/v1/orders/[orderId]/reviews/route";
import * as productTargetRoute from "@/app/api/v1/orders/[orderId]/reviews/products/[targetId]/route";
import * as shopTargetRoute from "@/app/api/v1/orders/[orderId]/reviews/shops/[targetId]/route";
import * as productReviewsRoute from "@/app/api/v1/catalog/products/[slug]/reviews/route";
import * as productRoute from "@/app/api/v1/catalog/products/[slug]/route";
import * as shopRoute from "@/app/api/v1/shops/[slug]/route";
import * as shopReviewsRoute from "@/app/api/v1/shops/[slug]/reviews/route";
import * as reportsRoute from "@/app/api/v1/reviews/[reviewId]/reports/route";
import * as staffReviewsRoute from "@/app/api/v1/staff/reviews/route";
import * as decisionRoute from "@/app/api/v1/staff/reviews/[reviewId]/decision/route";
import * as settingsRoute from "@/app/api/v1/staff/settings/route";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { issueCode } from "@/modules/customers/codes";
import { deleteAccount } from "@/modules/customers/deletion";
import type { CustomerContext } from "@/modules/customers/identity";
import { requestHash } from "@/modules/idempotency/idempotency";
import { decideReview, staffReviews } from "@/modules/reviews/moderation";
import { syncFirstPartySlices } from "@/modules/orders/vendor-orders";
import { getOrderReviews, removeReview, saveReview } from "@/modules/reviews/reviews";
import { recomputeProductRating, recomputeShopRating } from "@/modules/reviews/ratings";
import { REPORT_REASONS, reportReview } from "@/modules/reviews/public";
import { purgeReviewReports } from "@/modules/reviews/retention";
import { acceptReturn } from "@/modules/returns/returns";
import { runHousekeepingSafely } from "@/modules/ops/housekeeping";
import { currentSettings, policySwitches } from "@/modules/settings/settings";
import { maskPhone } from "@/modules/shared/phone";
import type { StaffIdentity } from "@/modules/staff/identity";
import { encryptField } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { account, copyOrder } from "./account-order-helpers";
import { setShopperAccountsForTests, shopperCode, TestBrowser } from "./customer-helpers";
import { advanceSeconds, expectDomainError, key, ownerQuery, resetDatabase, seedShop } from "./harness";
import { approvedVendor, call, seedThirdPartyOrder, staffIdentity, type ThirdPartySellerSeed } from "./vendor-helpers";

// Phase 2 M4b Task 7, DR-204: verified reviews of what was delivered.

const logged = vi.hoisted(() => [] as string[]);
vi.mock("@/server/log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/log")>();
  return { ...actual, logEvent: (level: string, event: string, fields: Record<string, unknown> = {}) => { logged.push(JSON.stringify({ level, event, fields })); } };
});

const WORDS = "Soft skin after one week";
const NAME = "Amina U.";
const ONE: ThirdPartySellerSeed = { subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }] };
const units = (quantity: number): ThirdPartySellerSeed => ({ subtotalRwf: 1_000n * BigInt(quantity), lines: [{ quantity, unitPriceRwf: 1_000n }] });

let ops: StaffIdentity;
beforeEach(async () => {
  logged.length = 0;
  await resetDatabase();
  setAdaptersForTests({ email: new FakeEmailAdapter() });
  await seedShop();
  await setShopperAccountsForTests(true, true, { reviews_enabled: true, marketplace_enabled: true });
  ops = await staffIdentity("OPERATIONS");
});

// ---- fixtures ---------------------------------------------------------------------------------

type Stars = 1 | 2 | 3 | 4 | 5;
type Extra = { body?: string; displayName?: string; expectedVersion?: number | null };
const claim = (orderId: string, customer: CustomerContext) =>
  db().orderClaim.create({ data: { orderId, customerId: customer.customerId, proof: "ORDER_SESSION" } });

async function parts(orderId: string) {
  const lines = await db().orderLine.findMany({ where: { orderId }, include: { variant: { include: { product: true } } } });
  const slices = await db().vendorOrder.findMany({ where: { orderId }, orderBy: { sliceIndex: "asc" } });
  return slices.map((slice) => {
    const line = lines.find((l) => l.variant.product.sellerId === slice.sellerId)!;
    return { orderId, lineId: line.id, productId: line.variant.productId, slug: line.variant.product.slug, vendorOrderId: slice.id, sellerId: slice.sellerId };
  });
}
type Part = Awaited<ReturnType<typeof parts>>[number];

/** An order of one shop, or of the shops given, saved to the account. Its shops are open to shoppers. */
async function order(customer: CustomerContext | null, sellers: ThirdPartySellerSeed[] = [ONE], state: "PAID" | "DISPATCHED" | "DELIVERED" = "DELIVERED") {
  const { orderId, sellerIds } = await seedThirdPartyOrder({ sellers, state });
  await db().seller.updateMany({ where: { id: { in: sellerIds } }, data: { visibleToShoppers: true } });
  if (customer) await claim(orderId, customer);
  return parts(orderId);
}
/** The same basket bought again. */
async function again(part: Part, customer: CustomerContext) {
  const [orderId] = await copyOrder(part.orderId, 1);
  await claim(orderId!, customer);
  return (await parts(orderId!))[0]!;
}

const reviewProduct = (customer: CustomerContext, part: Part, stars: Stars, extra: Extra = {}, k = key()) =>
  saveReview(customer, part.orderId, { kind: "PRODUCT", orderLineId: part.lineId }, { expectedVersion: null, stars, ...extra }, k);
const reviewShop = (customer: CustomerContext, part: Part, stars: Stars, extra: Extra = {}, k = key()) =>
  saveReview(customer, part.orderId, { kind: "SHOP", vendorOrderId: part.vendorOrderId }, { expectedVersion: null, stars, ...extra }, k);
type Decision = Parameters<typeof decideReview>[2]["decision"];
async function decide(reviewId: string, decision: Decision, expectedVersion?: number, k = key()) {
  const version = expectedVersion ?? ((await db().productReview.findUnique({ where: { id: reviewId } })) ?? (await db().vendorShopReview.findUniqueOrThrow({ where: { id: reviewId } }))).version;
  return decideReview(ops, reviewId, { decision, reason: "Checked by staff", expectedVersion: version }, k);
}

const productRating = async (id: string) => {
  const p = await db().product.findUniqueOrThrow({ where: { id } });
  return { sum: p.productRatingSum, count: p.productRatingCount };
};
const shopRating = async (id: string) => {
  const s = await db().seller.findUniqueOrThrow({ where: { id } });
  return { sum: s.shopRatingSum, count: s.shopRatingCount };
};
/** Worked out here from the rows, without the code under test. */
function freshRating(rows: { customerId: string; stars: number; ratingState: string; removedAt: Date | null; createdAt: Date; id: string }[]) {
  const newest = new Map<string, number>();
  const order = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
  for (const row of order) if (row.ratingState === "COUNTED" && !row.removedAt && !newest.has(row.customerId)) newest.set(row.customerId, row.stars);
  return { sum: [...newest.values()].reduce((a, b) => a + b, 0), count: newest.size };
}

const publicProduct = (slug: string, query = "", browser = new TestBrowser()) =>
  browser.call(productReviewsRoute.GET, "GET", `/catalog/products/${slug}/reviews${query}`, { params: { slug } });
const publicShop = async (sellerId: string) => {
  const { slug } = await db().seller.findUniqueOrThrow({ where: { id: sellerId } });
  return new TestBrowser().call(shopReviewsRoute.GET, "GET", `/shops/${slug}/reviews`, { params: { slug: slug! } });
};
const report = (reviewId: string, reason = "OFFENSIVE", browser = new TestBrowser()) =>
  browser.call(reportsRoute.POST, "POST", `/reviews/${reviewId}/reports`, { params: { reviewId }, body: { reason } });

// ---- who may review what ------------------------------------------------------------------------

describe("who may review", () => {
  it("accepts a review only for a delivered line of an order saved to this account", async () => {
    const { customer } = await account();
    const { customer: other } = await account();
    const [part] = await order(customer);
    const saved = await reviewProduct(customer, part!, 5, { body: WORDS, displayName: NAME });
    expect(saved).toMatchObject({ kind: "PRODUCT", stars: 5, body: WORDS, displayName: NAME, ratingState: "COUNTED", textState: "PENDING", version: 1 });
    expect(await reviewShop(customer, part!, 4)).toMatchObject({ kind: "SHOP", stars: 4, body: null, ratingState: "COUNTED", textState: "NONE" });

    for (const state of ["PAID", "DISPATCHED"] as const) {
      const [early] = await order(customer, [ONE], state);
      await expectDomainError(reviewProduct(customer, early!, 5), "ACTION_NOT_ALLOWED");
      await expectDomainError(reviewShop(customer, early!, 5), "ACTION_NOT_ALLOWED");
    }
    const [kept, dropped] = await order(customer, [ONE, ONE]);
    await ownerQuery(`UPDATE commerce.vendor_orders SET state = 'CANCELLED_BEFORE_PICKUP', cancelled_at = now(), cancellation_reason = 'Test', delivered_confirmed_at = NULL WHERE id = $1`, [dropped!.vendorOrderId]);
    await expectDomainError(reviewProduct(customer, dropped!, 5), "ACTION_NOT_ALLOWED");
    await expectDomainError(reviewShop(customer, dropped!, 5), "ACTION_NOT_ALLOWED");
    await reviewProduct(customer, kept!, 5);

    // Not saved to this account: the same 404 as something that does not exist.
    const [unclaimed] = await order(null);
    const [theirs] = await order(other);
    const missing = { ...part!, orderId: randomUUID() };
    for (const target of [unclaimed!, theirs!, missing, { ...part!, lineId: theirs!.lineId, vendorOrderId: theirs!.vendorOrderId }, { ...part!, lineId: kept!.lineId, vendorOrderId: kept!.vendorOrderId }]) {
      await expectDomainError(reviewProduct(customer, target, 5), "NOT_FOUND");
      await expectDomainError(reviewShop(customer, target, 5), "NOT_FOUND");
    }
    await expectDomainError(getOrderReviews(customer, theirs!.orderId), "NOT_FOUND");
    await db().orderClaim.updateMany({ where: { orderId: kept!.orderId }, data: { revokedAt: new Date(), revokedReason: "ACCESS_REISSUED" } });
    await expectDomainError(reviewShop(customer, kept!, 5), "NOT_FOUND");
  });

  it("answers through the routes only to the account, with every write guarded", async () => {
    const { browser, customer } = await account();
    const [part] = await order(customer);
    const path = `/orders/${part!.orderId}/reviews`;
    const params = { orderId: part!.orderId, targetId: part!.lineId };
    const put = (b: TestBrowser, opts: object = {}) =>
      b.call(productTargetRoute.PUT, "PUT", `${path}/products/${part!.lineId}`, { params, body: { stars: 5, body: WORDS, expectedVersion: null }, ...opts });

    expect((await put(new TestBrowser())).status).toBe(401);
    expect((await put(browser, { origin: "https://elsewhere.test" })).status).toBe(403);
    expect((await put(browser, { key: null })).status).toBe(400);
    for (const body of [{ stars: 6, expectedVersion: null }, { stars: 4.5, expectedVersion: null }, { stars: 5 }, { stars: 5, expectedVersion: null, ratingState: "COUNTED" }]) {
      expect((await put(browser, { body })).status).toBe(422);
    }
    const saved = await put(browser);
    expect([saved.status, saved.headers.get("cache-control")]).toEqual([200, "private, no-store, max-age=0"]);
    const read = await browser.call(orderReviewsRoute.GET, "GET", path, { params: { orderId: part!.orderId } });
    expect(read.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(read.body.products).toMatchObject([{ orderLineId: part!.lineId, canReview: true, refusal: null, expectedVersion: 1, review: { stars: 5, textState: "PENDING" } }]);
    expect(read.body.shops).toMatchObject([{ vendorOrderId: part!.vendorOrderId, canReview: true, expectedVersion: null, review: null }]);

    const shopParams = { orderId: part!.orderId, targetId: part!.vendorOrderId };
    expect((await browser.call(shopTargetRoute.PUT, "PUT", `${path}/shops/${part!.vendorOrderId}`, { params: shopParams, body: { stars: 3, expectedVersion: null } })).body).toMatchObject({ kind: "SHOP", stars: 3 });
    const { browser: stranger } = await account();
    const remove = (b: TestBrowser) => b.call(productTargetRoute.DELETE, "DELETE", `${path}/products/${part!.lineId}`, { params });
    expect((await remove(stranger)).status).toBe(404);
    expect((await remove(browser)).status).toBe(204);
    expect((await browser.call(shopTargetRoute.DELETE, "DELETE", `${path}/shops/${part!.vendorOrderId}`, { params: shopParams })).status).toBe(204);
    expect(await productRating(part!.productId)).toEqual({ sum: 0, count: 0 });
  });

  it("refuses a review after 90 days, and one for units all returned as a change of mind", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const deliveredAgo = (id: string, ago: string) => ownerQuery(`UPDATE commerce.vendor_orders SET delivered_confirmed_at = now() - $2::interval WHERE id = $1`, [id, ago]);
    await deliveredAgo(part!.vendorOrderId, "89 days 23 hours");
    const { version } = await reviewProduct(customer, part!, 5);
    await deliveredAgo(part!.vendorOrderId, "90 days 1 minute");
    await expectDomainError(reviewShop(customer, part!, 5), "ACTION_NOT_ALLOWED");
    await expectDomainError(reviewProduct(customer, part!, 1, { expectedVersion: version }), "ACTION_NOT_ALLOWED");
    expect((await getOrderReviews(customer, part!.orderId)).shops[0]).toMatchObject({ canReview: false, refusal: "TOO_LATE" });

    // BeautyBOX's own part has no time of its own: its trip has.
    const [own] = await order(customer, [{ ...ONE, firstParty: true }]);
    await transaction((tx) => syncFirstPartySlices(tx, own!.orderId)); // the seed leaves out this step of a delivery
    await reviewProduct(customer, own!, 4);
    await ownerQuery(`UPDATE commerce.fulfillments SET delivered_confirmed_at = now() - interval '91 days' WHERE order_id = $1`, [own!.orderId]);
    await expectDomainError(reviewShop(customer, own!, 4), "ACTION_NOT_ALLOWED");

    const giveBack = (p: Part, quantity: number, reason: "CHANGE_OF_MIND" | "FAULTY") =>
      acceptReturn(ops, { orderId: p.orderId, lines: [{ orderLineId: p.lineId, quantity }], reason, sealed: reason === "CHANGE_OF_MIND", disposition: "RETURN_TO_SELLER", collectionFeeRwf: 0, note: "Synthetic return" }, key(), null);
    const [two] = await order(customer, [units(2)]);
    await giveBack(two!, 1, "CHANGE_OF_MIND");
    const partly = await reviewProduct(customer, two!, 5);
    await giveBack(two!, 1, "CHANGE_OF_MIND");
    await expectDomainError(reviewProduct(customer, two!, 4, { expectedVersion: partly.version }), "ACTION_NOT_ALLOWED");
    await expectDomainError(reviewShop(customer, two!, 5), "ACTION_NOT_ALLOWED");
    expect((await getOrderReviews(customer, two!.orderId)).products[0]).toMatchObject({ canReview: false, refusal: "RETURNED" });
    const [faulty] = await order(customer, [units(2)]);
    await giveBack(faulty!, 2, "FAULTY");
    await reviewProduct(customer, faulty!, 1);
  });

  it("keeps counting a review written before everything went back as a change of mind (DR-207)", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    await reviewProduct(customer, part!, 2);
    await reviewShop(customer, part!, 3);
    await acceptReturn(ops, { orderId: part!.orderId, lines: [{ orderLineId: part!.lineId, quantity: 1 }], reason: "CHANGE_OF_MIND", sealed: true, disposition: "RETURN_TO_SELLER", collectionFeeRwf: 0, note: "Synthetic return" }, key(), null);

    // Worked out again after the return, as the next review of the same product or shop would do.
    await transaction((tx) => recomputeProductRating(tx, part!.productId));
    await transaction((tx) => recomputeShopRating(tx, part!.sellerId));
    expect(await productRating(part!.productId)).toEqual({ sum: 2, count: 1 });
    expect(await shopRating(part!.sellerId)).toEqual({ sum: 3, count: 1 });
    expect((await getOrderReviews(customer, part!.orderId)).products[0]).toMatchObject({ canReview: false, refusal: "RETURNED", review: { stars: 2 } });

    // Staff can still hide it, and its writer can still take it away.
    await decide((await db().productReview.findUniqueOrThrow({ where: { orderLineId: part!.lineId } })).id, "HIDE_REVIEW");
    expect(await productRating(part!.productId)).toEqual({ sum: 0, count: 0 });
    await removeReview(customer, (await db().vendorShopReview.findUniqueOrThrow({ where: { vendorOrderId: part!.vendorOrderId } })).id, key());
    expect(await shopRating(part!.sellerId)).toEqual({ sum: 0, count: 0 });
  });

  it("refuses a review of your own shop", async () => {
    const mine = await account(new TestBrowser(), "own.er+shop@gmail.com");
    const refused = async (part: Part) => {
      await expectDomainError(reviewProduct(mine.customer, part, 5), "ACTION_NOT_ALLOWED");
      await expectDomainError(reviewShop(mine.customer, part, 5), "ACTION_NOT_ALLOWED");
      expect((await getOrderReviews(mine.customer, part.orderId)).products[0]).toMatchObject({ canReview: false, refusal: "OWN_SHOP" });
    };
    const member = (part: Part, data: { email?: string; authUserId?: string; isActive?: boolean }) =>
      db().sellerMembership.create({ data: { authUserId: randomUUID(), email: `${randomUUID()}@example.test`, displayName: "Member", sellerId: part.sellerId, ...data } });

    const [byMail] = await order(mine.customer);
    await member(byMail!, { email: "OwnEr@Gmail.com" });
    await refused(byMail!);
    await ownerQuery(`DELETE FROM commerce.seller_memberships WHERE seller_id = $1`, [byMail!.sellerId]);

    const [byAccount] = await order(mine.customer);
    const supabaseUserId = randomUUID();
    await db().customerProfile.update({ where: { id: mine.customer.customerId }, data: { supabaseUserId } });
    await member(byAccount!, { authUserId: supabaseUserId, isActive: false });
    await refused(byAccount!);
    await ownerQuery(`DELETE FROM commerce.seller_memberships WHERE seller_id = $1`, [byAccount!.sellerId]);

    const contactPhone = (part: Part, phone: string | null) => db().seller.update({
      where: { id: part.sellerId }, data: { contactPhoneEncrypted: phone && encryptField(phone), contactPhoneMasked: phone && maskPhone(phone) },
    });
    const [byRecipient] = await order(mine.customer);
    await contactPhone(byRecipient!, "+250788555111");
    await db().paymentAttempt.updateMany({ where: { orderId: byRecipient!.orderId }, data: { payerPhoneEncrypted: encryptField("+250788000222"), payerPhoneMasked: maskPhone("+250788000222") } });
    await refused(byRecipient!);
    await contactPhone(byRecipient!, "+250788000222");
    await refused(byRecipient!);

    // Checked again at every save, not only the first.
    await contactPhone(byRecipient!, null);
    const { version } = await reviewShop(mine.customer, byRecipient!, 5);
    await member(byRecipient!, { email: "owner@gmail.com" });
    await expectDomainError(reviewShop(mine.customer, byRecipient!, 5, { expectedVersion: version }), "ACTION_NOT_ALLOWED");
  });

  it("takes the shop's part of the order before the shop, like every order command", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    let saving: Promise<unknown> | undefined;
    await transaction(async (tx) => {
      const [backend] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      // What an order command does: the part first, the shop later.
      await tx.$queryRaw`SELECT id FROM commerce.vendor_orders WHERE id = ${part!.vendorOrderId}::uuid FOR UPDATE`;
      saving = reviewShop(customer, part!, 5);
      saving.catch(() => undefined);
      await expect.poll(async () => (await ownerQuery(`SELECT 1 FROM pg_stat_activity a WHERE $1::int = ANY(pg_blocking_pids(a.pid))`, [backend!.pid])).rowCount, { timeout: 8_000 }).toBeGreaterThan(0);
      await tx.$queryRaw`SELECT id FROM commerce.sellers WHERE id = ${part!.sellerId}::uuid FOR UPDATE NOWAIT`;
    }, { attempts: 1 });
    await saving;
    expect(await shopRating(part!.sellerId)).toEqual({ sum: 5, count: 1 });
  });

  it("holds a review by any other seller for staff", async () => {
    const { customer, email } = await account();
    const elsewhere = await approvedVendor();
    const [part] = await order(customer);
    const counted = await reviewShop(customer, part!, 5);
    await db().sellerMembership.updateMany({ where: { sellerId: elsewhere.sellerId }, data: { email: email.toUpperCase() } });
    const held = await reviewProduct(customer, part!, 1, { body: WORDS });
    expect(held.ratingState).toBe("HELD");
    expect(await db().productReview.findUniqueOrThrow({ where: { id: held.reviewId } })).toMatchObject({ ratingState: "HELD", flag: "SELLER" });
    expect(await productRating(part!.productId)).toEqual({ sum: 0, count: 0 });
    expect((await publicProduct(part!.slug)).body.items).toEqual([]);
    // An edit is checked too, and then stops counting.
    expect((await reviewShop(customer, part!, 4, { expectedVersion: counted.version })).ratingState).toBe("HELD");
    expect(await shopRating(part!.sellerId)).toEqual({ sum: 0, count: 0 });

    // It stays held when removed and written again, also once the shopper sells no more.
    await removeReview(customer, held.reviewId, key());
    await db().sellerMembership.updateMany({ where: { sellerId: elsewhere.sellerId }, data: { email: "nobody@example.test" } });
    const { products: [item] } = await getOrderReviews(customer, part!.orderId);
    expect(item).toMatchObject({ review: null, canReview: true });
    expect((await reviewProduct(customer, part!, 1, { expectedVersion: item!.expectedVersion })).ratingState).toBe("HELD");
    await decide(held.reviewId, "RESTORE");
    expect(await productRating(part!.productId)).toEqual({ sum: 1, count: 1 });

    // By phone: the number the order was paid with is another shop's.
    const { customer: payer } = await account();
    const [paid] = await order(payer);
    await db().seller.update({ where: { id: elsewhere.sellerId }, data: { contactPhoneEncrypted: encryptField("+250788555111"), contactPhoneMasked: maskPhone("+250788555111") } });
    expect((await reviewProduct(payer, paid!, 1)).ratingState).toBe("HELD");
  });
});

// ---- ratings ------------------------------------------------------------------------------------

describe("ratings", () => {
  it("counts one customer once per product however often they buy", async () => {
    const { customer } = await account();
    const [first] = await order(customer);
    const bought = [first!];
    for (let i = 0; i < 9; i++) bought.push(await again(first!, customer));
    const ids: string[] = [];
    for (const part of bought) {
      ids.push((await reviewProduct(customer, part, 5)).reviewId);
      await reviewShop(customer, part, 5);
    }
    expect(await productRating(first!.productId)).toEqual({ sum: 5, count: 1 });
    expect(await shopRating(first!.sellerId)).toEqual({ sum: 5, count: 1 });

    // When the newest stops counting, the next newest counts again.
    await reviewProduct(customer, bought[8]!, 2, { expectedVersion: 1 });
    expect(await productRating(first!.productId)).toEqual({ sum: 5, count: 1 });
    await decide(ids[9]!, "HIDE_REVIEW");
    expect(await productRating(first!.productId)).toEqual({ sum: 2, count: 1 });
    await removeReview(customer, ids[8]!, key());
    expect(await productRating(first!.productId)).toEqual({ sum: 5, count: 1 });
    await decide(ids[9]!, "RESTORE");
    const { customer: second } = await account();
    await reviewProduct(second, await again(first!, second), 2);
    expect(await productRating(first!.productId)).toEqual({ sum: 7, count: 2 });
    expect((await new TestBrowser().call(productRoute.GET, "GET", `/catalog/products/${first!.slug}`, { params: { slug: first!.slug } })).body)
      .toMatchObject({ ratingCount: 2, ratingAverage: 3.5 });
  });

  it("says that it is busy when somebody else holds the product, and then nothing has changed", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const mine = await reviewProduct(customer, part!, 5, { body: WORDS });
    await transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM commerce.products WHERE id = ${part!.productId}::uuid FOR UPDATE`;
      const answers = await Promise.allSettled([
        reviewProduct(customer, part!, 1, { expectedVersion: mine.version }), decide(mine.reviewId, "PUBLISH_TEXT", mine.version),
      ]);
      expect(answers.map((a) => (a.status === "rejected" ? [a.reason.code, a.reason.message] : a.status))).toEqual([
        ["CONFLICT", "We could not do this just now. Nothing has changed. Please try again in a moment."],
        ["CONFLICT", "The product or shop of this review is being updated. Please try again in a moment."],
      ]);
    }, { attempts: 1, timeoutMs: 40_000 });
    expect(await db().productReview.findUniqueOrThrow({ where: { id: mine.reviewId } })).toMatchObject({ stars: 5, textState: "PENDING", version: mine.version });
    // The same two, once the product is free.
    await decide(mine.reviewId, "PUBLISH_TEXT", mine.version);
    await reviewProduct(customer, part!, 1, { expectedVersion: mine.version + 1 });
    expect(await productRating(part!.productId)).toEqual({ sum: 1, count: 1 });
  });

  it("keeps sum and count exact under 20 parallel saves, edits, removals and hides", async () => {
    const people = await Promise.all(Array.from({ length: 5 }, async () => (await account()).customer));
    const [first] = await order(people[0]!);
    // Per person: one review to edit, one to remove, one to hide, and one order still without a review.
    const work: (() => Promise<unknown>)[] = [];
    const stars = (n: number) => ((n % 5) + 1) as Stars;
    for (const [i, person] of people.entries()) {
      const [edit, drop, hide, fresh] = [i === 0 ? first! : await again(first!, person), await again(first!, person), await again(first!, person), await again(first!, person)];
      const [e, d, h] = [await reviewProduct(person, edit, stars(i)), await reviewProduct(person, drop, stars(i + 1)), await reviewProduct(person, hide, stars(i + 2))];
      const [se, sd, sh] = [await reviewShop(person, edit, stars(i)), await reviewShop(person, drop, stars(i + 1)), await reviewShop(person, hide, stars(i + 2))];
      work.push(
        () => Promise.all([reviewProduct(person, edit, stars(i + 3), { expectedVersion: e.version }), reviewShop(person, edit, stars(i + 3), { expectedVersion: se.version })]),
        () => Promise.all([removeReview(person, d.reviewId, key()), removeReview(person, sd.reviewId, key())]),
        () => Promise.all([decide(h.reviewId, "HIDE_REVIEW", h.version), decide(sh.reviewId, "HIDE_REVIEW", sh.version)]),
        () => Promise.all([reviewProduct(person, fresh, stars(i + 4)), reviewShop(person, fresh, stars(i + 4))]),
      );
    }
    expect(work).toHaveLength(20);
    await Promise.all(work.map((run) => run()));

    const product = await productRating(first!.productId);
    const shop = await shopRating(first!.sellerId);
    expect(product).toEqual(freshRating(await db().productReview.findMany({ where: { productId: first!.productId } })));
    expect(shop).toEqual(freshRating(await db().vendorShopReview.findMany({ where: { sellerId: first!.sellerId } })));
    expect(product.count).toBe(5);
    await transaction(async (tx) => { await recomputeProductRating(tx, first!.productId); });
    await transaction(async (tx) => { await recomputeShopRating(tx, first!.sellerId); });
    expect([await productRating(first!.productId), await shopRating(first!.sellerId)]).toEqual([product, shop]);
  });

  it("does not change the product version or the shop's updated time when a rating changes", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const state = async () => {
      const { productRatingSum: _s, productRatingCount: _c, ...product } = await db().product.findUniqueOrThrow({ where: { id: part!.productId } });
      const { shopRatingSum: _t, shopRatingCount: _d, ...seller } = await db().seller.findUniqueOrThrow({ where: { id: part!.sellerId } });
      return { product, seller };
    };
    const before = await state();
    const [p, s] = [await reviewProduct(customer, part!, 5), await reviewShop(customer, part!, 5)];
    expect(await productRating(part!.productId)).toEqual({ sum: 5, count: 1 });
    await reviewProduct(customer, part!, 3, { expectedVersion: p.version });
    await decide(s.reviewId, "HIDE_REVIEW");
    await removeReview(customer, p.reviewId, key());
    expect(await productRating(part!.productId)).toEqual({ sum: 0, count: 0 });
    expect(await state()).toEqual(before);
  });
});

// ---- words --------------------------------------------------------------------------------------

describe("words", () => {
  it("counts stars at once and shows text only after a staff check; an edit goes back to the check", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const saved = await reviewProduct(customer, part!, 5, { body: WORDS, displayName: NAME });
    expect(await productRating(part!.productId)).toEqual({ sum: 5, count: 1 });
    const shown = async () => (await publicProduct(part!.slug)).body.items[0];
    // Nothing typed is public before the check, the name included.
    expect(await shown()).toMatchObject({ stars: 5, body: null, displayName: null });
    await decide(saved.reviewId, "PUBLISH_TEXT", saved.version);
    expect(await shown()).toMatchObject({ stars: 5, body: WORDS, displayName: NAME });

    const { products: [item] } = await getOrderReviews(customer, part!.orderId);
    const edited = await reviewProduct(customer, part!, 4, { body: "Other words", displayName: NAME, expectedVersion: item!.expectedVersion });
    expect(edited.textState).toBe("PENDING");
    expect(await shown()).toMatchObject({ stars: 4, body: null, displayName: null });
    await decide(saved.reviewId, "PUBLISH_TEXT", edited.version);
    await decide(saved.reviewId, "HIDE_TEXT");
    expect(await shown()).toMatchObject({ stars: 4, body: null, displayName: null });
    expect(await productRating(part!.productId)).toEqual({ sum: 4, count: 1 });
  });

  it("never publishes words staff did not see, when a decision and an edit meet", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const saved = await reviewProduct(customer, part!, 5, { body: WORDS });
    await reviewProduct(customer, part!, 5, { body: "Changed meanwhile", expectedVersion: saved.version });
    await expectDomainError(decide(saved.reviewId, "PUBLISH_TEXT", saved.version), "VERSION_CONFLICT");
    await expectDomainError(reviewProduct(customer, part!, 1, { expectedVersion: saved.version }), "VERSION_CONFLICT");
    await expectDomainError(reviewProduct(customer, part!, 1), "VERSION_CONFLICT");

    let version = (await db().productReview.findUniqueOrThrow({ where: { id: saved.reviewId } })).version;
    for (let round = 0; round < 5; round++) {
      const body = `Round ${round}`;
      const seen = (await db().productReview.findUniqueOrThrow({ where: { id: saved.reviewId } })).body;
      const results = await Promise.allSettled([decide(saved.reviewId, "PUBLISH_TEXT", version), reviewProduct(customer, part!, 5, { body, expectedVersion: version })]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const row = await db().productReview.findUniqueOrThrow({ where: { id: saved.reviewId } });
      if (row.textState === "PUBLISHED") {
        expect(row.body).toBe(seen);
        await decide(saved.reviewId, "HIDE_TEXT");
      }
      version = (await db().productReview.findUniqueOrThrow({ where: { id: saved.reviewId } })).version;
    }
  });

  it("refuses phone numbers, e-mail addresses, links and order numbers in the text or name", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    for (const text of ["0788 123 456", "0788.123.456", "+250 788 123 456", "me@example.test", "https://example.test", "cheap.rw", "BB-7K3M-9QWX"]) {
      const inBody = await expectRefused(() => reviewProduct(customer, part!, 5, { body: `Good ${text}` }));
      expect(inBody.fieldErrors).toMatchObject([{ field: "body" }]);
      expect(JSON.stringify([inBody.message, inBody.fieldErrors])).not.toContain(text);
      expect((await expectRefused(() => reviewShop(customer, part!, 5, { displayName: text }))).fieldErrors).toMatchObject([{ field: "displayName" }]);
    }
    expect(await db().productReview.count()).toBe(0);
    await reviewProduct(customer, part!, 5, { body: "Used it 30 days, paid 12 000 RWF for 50ml. Byiza cyane!" });
  });

  it("keeps a hidden review hidden when it is removed and written again", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const saved = await reviewProduct(customer, part!, 1, { body: WORDS, displayName: NAME });
    await decide(saved.reviewId, "HIDE_REVIEW");
    await removeReview(customer, saved.reviewId, key());
    expect(await db().productReview.findUniqueOrThrow({ where: { id: saved.reviewId } })).toMatchObject({ body: null, displayName: null, textState: "NONE", ratingState: "HIDDEN" });
    await expectDomainError(decide(saved.reviewId, "RESTORE"), "ACTION_NOT_ALLOWED");
    const { products: [item] } = await getOrderReviews(customer, part!.orderId);
    await expectDomainError(reviewProduct(customer, part!, 1), "VERSION_CONFLICT");
    const back = await reviewProduct(customer, part!, 1, { body: WORDS, expectedVersion: item!.expectedVersion });
    expect(back).toMatchObject({ reviewId: saved.reviewId, ratingState: "HIDDEN" });
    expect(await productRating(part!.productId)).toEqual({ sum: 0, count: 0 });
    expect((await publicProduct(part!.slug)).body.items).toEqual([]);
  });

  it("does a repeated request once, and refuses its key for something else", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const k = key();
    const [a, b] = await Promise.all([reviewProduct(customer, part!, 5, { body: WORDS }, k), reviewProduct(customer, part!, 5, { body: WORDS }, k)]);
    expect(a).toEqual(b);
    expect(a.version).toBe(1);
    await expectDomainError(reviewProduct(customer, part!, 4, { body: WORDS }, k), "IDEMPOTENCY_CONFLICT");
    const d = key();
    expect(await decide(a.reviewId, "PUBLISH_TEXT", 1, d)).toEqual(await decide(a.reviewId, "PUBLISH_TEXT", 1, d));
    const r = key();
    await removeReview(customer, a.reviewId, r);
    await removeReview(customer, a.reviewId, r);
    await removeReview(customer, a.reviewId, key());
    expect((await db().productReview.findUniqueOrThrow({ where: { id: a.reviewId } })).version).toBe(3);
    expect(await db().auditEvent.count({ where: { entityId: a.reviewId } })).toBe(3);
    const { customer: stranger } = await account();
    await expectDomainError(removeReview(stranger, a.reviewId, key()), "NOT_FOUND");
  });
});

// ---- privacy ------------------------------------------------------------------------------------

describe("privacy", () => {
  it("shows only the chosen name, the month and 'Verified purchase' in public", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const [p, s] = [await reviewProduct(customer, part!, 5, { body: WORDS, displayName: NAME }), await reviewShop(customer, part!, 4, { body: WORDS })];
    await decide(p.reviewId, "PUBLISH_TEXT");
    await decide(s.reviewId, "PUBLISH_TEXT");
    await db().productReview.update({ where: { id: p.reviewId }, data: { createdAt: new Date("2026-11-30T22:30:00Z") } }); // already December in Kigali
    const product = await publicProduct(part!.slug);
    expect(product.headers.get("cache-control")).toBe("public, max-age=30, stale-while-revalidate=60");
    expect(product.body).toEqual({
      ratingCount: 1, ratingAverage: 5, nextCursor: null,
      items: [{ reviewId: p.reviewId, stars: 5, displayName: NAME, body: WORDS, month: "2026-12", label: "Verified purchase" }],
    });
    expect((await publicShop(part!.sellerId)).body).toEqual({
      ratingCount: 1, ratingAverage: 4, nextCursor: null,
      items: [{ reviewId: s.reviewId, stars: 4, displayName: null, body: WORDS, month: expect.stringMatching(/^\d{4}-\d{2}$/), label: "Verified purchase" }],
    });
    // Neither the logs nor the audit rows hold what the shopper typed.
    const audits = await db().auditEvent.findMany({ where: { entityId: { in: [p.reviewId, s.reviewId] } } });
    expect(audits.map((a) => a.action).sort()).toEqual(["REVIEW_DECIDED", "REVIEW_DECIDED", "REVIEW_SAVED", "REVIEW_SAVED"]);
    const kept = JSON.stringify([audits, logged, await db().idempotencyRecord.findMany()]);
    for (const typed of [WORDS, NAME]) expect(kept).not.toContain(typed);
  });

  it("pages by 10, newest first, with a cursor that says no time", async () => {
    const { customer } = await account();
    const [first] = await order(customer);
    const ids = [(await reviewProduct(customer, first!, 5)).reviewId];
    for (let i = 0; i < 11; i++) ids.unshift((await reviewProduct(customer, await again(first!, customer), 5)).reviewId);
    // Two at the same moment, over the page's edge.
    const at = (await db().productReview.findUniqueOrThrow({ where: { id: ids[9]! } })).createdAt;
    await db().productReview.update({ where: { id: ids[10]! }, data: { createdAt: at } });
    const one = await publicProduct(first!.slug);
    expect(one.body.items).toHaveLength(10);
    expect(one.body.nextCursor).toBe(one.body.items[9].reviewId);
    const two = await publicProduct(first!.slug, `?cursor=${one.body.nextCursor}`);
    expect(two.body.nextCursor).toBeNull();
    const seen = [...one.body.items, ...two.body.items].map((r: { reviewId: string }) => r.reviewId);
    expect([...seen].sort()).toEqual([...ids].sort());
    expect(seen.slice(0, 9)).toEqual(ids.slice(0, 9));
    for (const cursor of ["x", randomUUID()]) expect((await publicProduct(first!.slug, `?cursor=${cursor}`)).status).toBe(400);
  });

  it("hides a suspended shop's reviews, and its shopper can still remove theirs", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const [p, s] = [await reviewProduct(customer, part!, 5), await reviewShop(customer, part!, 5)];
    expect([(await publicProduct(part!.slug)).status, (await publicShop(part!.sellerId)).status]).toEqual([200, 200]);
    await db().seller.update({ where: { id: part!.sellerId }, data: { status: "SUSPENDED" } });
    expect([(await publicProduct(part!.slug)).status, (await publicShop(part!.sellerId)).status, (await report(p.reviewId)).status, (await report(s.reviewId)).status]).toEqual([404, 404, 404, 404]);
    await removeReview(customer, p.reviewId, key());
    await removeReview(customer, s.reviewId, key());
    expect([await productRating(part!.productId), await shopRating(part!.sellerId)]).toEqual([{ sum: 0, count: 0 }, { sum: 0, count: 0 }]);
  });

  it("shows and takes reports only for what shoppers can see now", async () => {
    const { customer } = await account();
    const [own, part] = await order(customer, [{ ...ONE, firstParty: true }, ONE]);
    await transaction((tx) => syncFirstPartySlices(tx, own!.orderId));
    const [ownReview, p, s] = [await reviewProduct(customer, own!, 5), await reviewProduct(customer, part!, 5), await reviewShop(customer, part!, 5)];
    const { slug } = await db().seller.findUniqueOrThrow({ where: { id: part!.sellerId } });
    /** Status of: the product's reviews, the shop's reviews, a report on each. */
    const seen = async () => [
      (await publicProduct(part!.slug)).status, (await publicShop(part!.sellerId)).status, (await report(p.reviewId)).status, (await report(s.reviewId)).status,
    ];
    const reports = () => db().reviewReport.count();

    // The marketplace is off: only BeautyBOX's own product is left.
    await setShopperAccountsForTests(true, true, { reviews_enabled: true, marketplace_enabled: false });
    expect(await seen()).toEqual([404, 404, 404, 404]);
    expect((await publicProduct(own!.slug)).body.items).toMatchObject([{ reviewId: ownReview.reviewId }]);
    await setShopperAccountsForTests(true, true, { reviews_enabled: true, marketplace_enabled: true });

    // The product is not approved, which also takes it off the shop (a database rule): the shop stays open.
    for (const state of ["PENDING_REVIEW", "REJECTED", "SUSPENDED"]) {
      await ownerQuery(`UPDATE commerce.products SET publish_state = 'DRAFT', moderation_state = $2::commerce."ProductModerationState" WHERE id = $1`, [part!.productId, state]);
      expect([(await publicProduct(part!.slug)).status, (await report(p.reviewId)).status, (await publicShop(part!.sellerId)).status], state).toEqual([404, 404, 200]);
    }
    await ownerQuery(`UPDATE commerce.products SET publish_state = 'PUBLISHED', moderation_state = 'APPROVED' WHERE id = $1`, [part!.productId]);

    // The owner paused the shop: its page says only that, so its reviews and products are not shown either.
    await db().seller.update({ where: { id: part!.sellerId }, data: { isPaused: true } });
    const page = await new TestBrowser().call(shopRoute.GET, "GET", `/shops/${slug}`, { params: { slug: slug! } });
    expect(page.body).toEqual({ status: "PAUSED", shopName: expect.any(String), slug });
    expect(await seen()).toEqual([404, 404, 404, 404]);
    expect(await reports()).toBe(0);
    await db().seller.update({ where: { id: part!.sellerId }, data: { isPaused: false } });
    expect(await seen()).toEqual([200, 200, 200, 200]);
    expect(await reports()).toBe(2);
  });

  it("keeps the stars and removes the words and name when the account is deleted", async () => {
    const { customer, email } = await account();
    const [part] = await order(customer);
    const [p, s] = [await reviewProduct(customer, part!, 5, { body: WORDS, displayName: NAME }), await reviewShop(customer, part!, 4, { body: WORDS, displayName: NAME })];
    const published = await decide(p.reviewId, "PUBLISH_TEXT");
    const { codeId } = await issueCode({ purpose: "DELETE_ACCOUNT", email, browserToken: "browser", customerId: customer.customerId, sessionId: customer.sessionId });
    await deleteAccount(customer, { codeId, code: await shopperCode(email), confirm: "DELETE" }, "browser", { guestSession: null, orderSessionTokens: [] });
    const cleared = { body: null, displayName: null, textState: "NONE", ratingState: "COUNTED", removedAt: null };
    expect(await db().productReview.findUniqueOrThrow({ where: { id: p.reviewId } })).toMatchObject({ ...cleared, stars: 5 });
    expect(await db().vendorShopReview.findUniqueOrThrow({ where: { id: s.reviewId } })).toMatchObject({ ...cleared, stars: 4 });
    expect([await productRating(part!.productId), await shopRating(part!.sellerId)]).toEqual([{ sum: 5, count: 1 }, { sum: 4, count: 1 }]);
    expect((await publicProduct(part!.slug)).body.items).toMatchObject([{ stars: 5, body: null, displayName: null }]);
    await expectDomainError(decide(p.reviewId, "HIDE_TEXT", published.version), "VERSION_CONFLICT");

    // Whoever saves the order next cannot write over it.
    const { customer: next } = await account();
    await claim(part!.orderId, next);
    expect((await getOrderReviews(next, part!.orderId)).products[0]).toMatchObject({ canReview: false, refusal: "ALREADY_REVIEWED", review: null, expectedVersion: null });
    await expectDomainError(reviewProduct(next, part!, 1), "ACTION_NOT_ALLOWED");
  });
});

// ---- how long reports are kept (DR-206) ----------------------------------------------------------

describe("the reports of a review", () => {
  const NINETY_DAYS = 90 * 86_400;
  const left = async () => (await db().reviewReport.findMany({ orderBy: { createdAt: "asc" } })).map((r) => r.productReviewId ?? r.shopReviewId);

  it("go 90 days after staff dealt with them, and an open one stays", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const [p, s] = [await reviewProduct(customer, part!, 5, { body: WORDS }), await reviewShop(customer, part!, 5)];
    await decide(p.reviewId, "PUBLISH_TEXT");
    for (const id of [p.reviewId, s.reviewId]) expect((await report(id)).status).toBe(200);
    await decide(p.reviewId, "PUBLISH_TEXT");
    const review = await db().productReview.findUniqueOrThrow({ where: { id: p.reviewId } });
    advanceSeconds(NINETY_DAYS - 60);
    expect(await purgeReviewReports()).toBe(0);
    advanceSeconds(120);
    await runHousekeepingSafely();
    expect(await left()).toEqual([s.reviewId]);
    advanceSeconds(10 * NINETY_DAYS);
    expect(await purgeReviewReports()).toBe(0);
    expect(await db().productReview.findUniqueOrThrow({ where: { id: p.reviewId } })).toEqual(review);
  });

  it("go 90 days after the writer removed the review, because nobody can deal with them any more", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const [p, s] = [await reviewProduct(customer, part!, 5), await reviewShop(customer, part!, 5)];
    for (const id of [p.reviewId, s.reviewId]) expect((await report(id)).status).toBe(200);
    advanceSeconds(2 * NINETY_DAYS);
    await removeReview(customer, p.reviewId, key());
    await removeReview(customer, s.reviewId, key());
    advanceSeconds(NINETY_DAYS - 60);
    expect(await purgeReviewReports()).toBe(0);
    advanceSeconds(120);
    expect(await purgeReviewReports()).toBe(2);
    expect(await left()).toEqual([]);
  });
});

describe("a report", () => {
  it("leaves its reason and the visitor's code nowhere else, so that deleting it is enough", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const p = await reviewProduct(customer, part!, 5);
    expect((await report(p.reviewId, "LOOKS_FAKE")).status).toBe(200);
    const { reporterHash } = await db().reviewReport.findFirstOrThrow();
    const kept = await db().idempotencyRecord.findMany({ where: { scope: { startsWith: "review-report:" } } });
    expect(kept).toHaveLength(1);
    // Not a plain hash either: with five reasons, that one is found in five tries.
    const guesses = ["", reporterHash].flatMap((reporter) => REPORT_REASONS.map((reason) =>
      requestHash("reportReview", { reviewId: p.reviewId, reason, ...(reporter ? { reporter } : {}) })));
    expect(guesses).not.toContain(kept[0]!.requestHash);
    const everything = JSON.stringify([kept, await db().auditEvent.findMany(), logged]);
    for (const secret of [reporterHash, "LOOKS_FAKE"]) expect(everything).not.toContain(secret);
  });

  it("is not taken twice with one key and another reason", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const p = await reviewProduct(customer, part!, 5);
    const k = key();
    await reportReview(p.reviewId, "OTHER", "visitor-1", k);
    await reportReview(p.reviewId, "OTHER", "visitor-1", k);
    await expectDomainError(reportReview(p.reviewId, "OFFENSIVE", "visitor-1", k), "IDEMPOTENCY_CONFLICT");
    await expectDomainError(reportReview(p.reviewId, "OTHER", "visitor-2", k), "IDEMPOTENCY_CONFLICT");
    expect(await db().reviewReport.count()).toBe(1);
  });
});

describe("the policies after a switch went off again (DR-206)", () => {
  it("go on saying what we keep, and nothing before the first time", async () => {
    const now = async () => policySwitches(await currentSettings());
    await resetDatabase();
    await seedShop();
    await setShopperAccountsForTests(true);
    expect(await now()).toEqual({ accounts: true, returnRequests: false, reviews: false, requestsKept: false, reviewsKept: false });
    await setShopperAccountsForTests(true, true, { reviews_enabled: true });
    expect(await now()).toEqual({ accounts: true, returnRequests: false, reviews: true, requestsKept: false, reviewsKept: true });
    await setShopperAccountsForTests(true, true, { reviews_enabled: false });
    expect(await now()).toEqual({ accounts: true, returnRequests: false, reviews: false, requestsKept: false, reviewsKept: true });
    expect(await policySwitches(null)).toMatchObject({ accounts: false, reviews: false, reviewsKept: true });
  });
});

// ---- reports and staff --------------------------------------------------------------------------

describe("reports and staff", () => {
  it("takes one report per visitor and never hides a review by itself", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const [p, s] = [await reviewProduct(customer, part!, 5, { body: WORDS }), await reviewShop(customer, part!, 5)];
    const published = await decide(p.reviewId, "PUBLISH_TEXT");
    const visitor = new TestBrowser();
    const first = await report(p.reviewId, "LOOKS_FAKE", visitor);
    expect([first.status, first.body]).toEqual([200, { reviewId: p.reviewId, kind: "PRODUCT", received: true }]);
    expect((await report(p.reviewId, "OTHER", visitor)).body).toEqual(first.body);
    expect((await report(s.reviewId, "OTHER", visitor)).body).toMatchObject({ kind: "SHOP" });
    for (let i = 0; i < 12; i++) expect((await report(p.reviewId, "OFFENSIVE", new TestBrowser(`203.0.113.${i + 1}`))).status).toBe(200);
    const rows = await db().reviewReport.findMany({ where: { productReviewId: p.reviewId } });
    expect(rows).toHaveLength(13);
    expect(rows.filter((r) => r.reason === "LOOKS_FAKE")).toHaveLength(1);
    expect(JSON.stringify([rows, await db().auditEvent.findMany(), logged])).not.toMatch(/203\.0\.113|198\.51\.100/);
    expect((await publicProduct(part!.slug)).body.items).toMatchObject([{ body: WORDS }]);
    expect(await productRating(part!.productId)).toEqual({ sum: 5, count: 1 });

    expect((await report(p.reviewId, "BORING")).status).toBe(422);
    expect((await report(randomUUID())).status).toBe(404);
    expect((await report("x")).status).toBe(404);
    expect((await visitor.call(reportsRoute.POST, "POST", "/r", { params: { reviewId: p.reviewId }, body: { reason: "OTHER" }, origin: "https://elsewhere.test" })).status).toBe(403);

    // Staff look, keep it, and the reports are closed; the same visitor cannot report it again.
    const queue = await staffReviews(ops, { filter: "REPORTED" });
    expect(queue.items.map((i) => [i.kind, i.openReports]).sort()).toEqual([["PRODUCT", 13], ["SHOP", 1]]);
    await decide(p.reviewId, "PUBLISH_TEXT", published.version);
    await report(p.reviewId, "OTHER", visitor);
    expect(await db().reviewReport.count({ where: { productReviewId: p.reviewId, resolvedAt: null } })).toBe(0);
    expect((await staffReviews(ops, { filter: "REPORTED" })).items.map((i) => i.reviewId)).toEqual([s.reviewId]);
    await decide(p.reviewId, "HIDE_REVIEW");
    expect((await report(p.reviewId)).status).toBe(404);
    const spammer = new TestBrowser();
    const answers = [];
    for (let i = 0; i < 11; i++) answers.push((await report(s.reviewId, "OTHER", spammer)).status);
    expect(answers.at(-1)).toBe(429);
  });

  it("closes a report and changes nothing else when staff keep the review as it is", async () => {
    const { customer, email } = await account();
    const [part, second] = await order(customer, [ONE, ONE]);
    const state = (id: string) => db().productReview.findUniqueOrThrow({ where: { id } });
    const open = (id: string) => db().reviewReport.count({ where: { productReviewId: id, resolvedAt: null } });
    const offered = async (id: string) => (await staffReviews(ops, { filter: "REPORTED" })).items.find((i) => i.reviewId === id)!.decisions;
    const keep = async (id: string, decision: Decision) => {
      const before = await state(id);
      const rating = await productRating(before.productId);
      expect(await open(id)).toBe(1);
      expect(await offered(id)).toContain(decision);
      expect(await decide(id, decision)).toEqual({ reviewId: id, kind: "PRODUCT", ratingState: before.ratingState, textState: before.textState, version: before.version });
      expect(await state(id)).toEqual(before);
      expect([await productRating(before.productId), await open(id)]).toEqual([rating, 0]);
      expect((await staffReviews(ops, { filter: "REPORTED" })).items.map((i) => i.reviewId)).not.toContain(id);
      expect(await db().auditEvent.findFirstOrThrow({ where: { entityId: id, action: "REVIEW_DECIDED" }, orderBy: { occurredAt: "desc" } })).toMatchObject({ afterSummary: { decision } });
      await expectDomainError(decide(id, decision), "ACTION_NOT_ALLOWED"); // nothing is open any more
    };

    // Abusive words are hidden, the honest stars stay, and somebody else reports the review.
    const { reviewId } = await reviewProduct(customer, part!, 2, { body: WORDS });
    await decide(reviewId, "HIDE_TEXT");
    expect((await report(reviewId)).status).toBe(200);
    await keep(reviewId, "HIDE_TEXT");
    expect(await productRating(part!.productId)).toEqual({ sum: 2, count: 1 });
    expect((await publicProduct(part!.slug)).body.items).toMatchObject([{ stars: 2, body: null }]);

    // A report that arrives while staff hide the whole review.
    await decide(reviewId, "HIDE_REVIEW");
    await db().reviewReport.create({ data: { productReviewId: reviewId, reason: "OTHER", reporterHash: "late" } });
    await keep(reviewId, "HIDE_REVIEW");

    // Reported, then written again by somebody who sells elsewhere by now: held, with new words to read.
    const other = await reviewProduct(customer, second!, 4, { body: WORDS });
    await report(other.reviewId);
    const elsewhere = await approvedVendor();
    await db().sellerMembership.updateMany({ where: { sellerId: elsewhere.sellerId }, data: { email } });
    expect(await reviewProduct(customer, second!, 4, { body: "New words", expectedVersion: other.version })).toMatchObject({ ratingState: "HELD", textState: "PENDING" });
    await keep(other.reviewId, "KEEP");
  });

  it("lists the reported reviews by their first open report, page by page", async () => {
    const { customer } = await account();
    const [one, two] = await order(customer, [ONE, ONE]);
    const [a, b, c, closed] = [await reviewProduct(customer, one!, 5, { body: WORDS }), await reviewShop(customer, one!, 4), await reviewProduct(customer, two!, 3), await reviewShop(customer, two!, 2)];
    const from = (host: number) => new TestBrowser(`203.0.113.${host}`);
    await report(closed.reviewId, "OTHER", from(1));
    await decide(closed.reviewId, "RESTORE");
    await report(c.reviewId, "OFFENSIVE", from(1));
    await report(b.reviewId, "OTHER", from(1));
    await report(c.reviewId, "LOOKS_FAKE", from(2));
    const first = await staffReviews(ops, { filter: "REPORTED", limit: 1 });
    expect(first.items).toMatchObject([{ reviewId: c.reviewId, openReports: 2, reportReasons: ["LOOKS_FAKE", "OFFENSIVE"] }]);
    const second = await staffReviews(ops, { filter: "REPORTED", limit: 1, cursor: first.nextCursor! });
    expect(second).toMatchObject({ items: [{ reviewId: b.reviewId, kind: "SHOP", openReports: 1 }], nextCursor: null });
    // The other lists say how often each review is reported, too.
    await report(a.reviewId, "OTHER", from(3));
    expect((await staffReviews(ops, { filter: "WAITING" })).items).toMatchObject([{ reviewId: a.reviewId, openReports: 1 }]);
    expect((await staffReviews(ops, { filter: "ALL" })).items.map((i) => [i.reviewId, i.openReports])).toEqual([[closed.reviewId, 0], [c.reviewId, 2], [b.reviewId, 1], [a.reviewId, 1]]);
  });

  it("lets only reviews.moderate read and decide, with a safe reason, one page at a time", async () => {
    const { customer } = await account();
    const [part] = await order(customer);
    const [p, s] = [await reviewProduct(customer, part!, 5, { body: WORDS, displayName: NAME }), await reviewShop(customer, part!, 2, { body: "Slow" })];
    const token = async (role: Parameters<typeof staffIdentity>[0]) => `${(await staffIdentity(role)).authUserId}:aal2`;
    const list = async (staff: string | undefined, query = "") => call(staffReviewsRoute.GET, "GET", `/staff/reviews${query}`, { staff });
    const decision = (staff: string, body: object, reviewId = p.reviewId) =>
      call(decisionRoute.POST, "POST", `/staff/reviews/${reviewId}/decision`, { staff, params: { reviewId }, body: { decision: "PUBLISH_TEXT", reason: "Fine", expectedVersion: 1, ...body } });
    const finance = await token("FINANCE");
    expect([(await list(undefined)).status, (await list(finance)).status, (await decision(finance, {})).status]).toEqual([401, 403, 403]);

    const support = await token("SUPPORT");
    const page = await list(support, "?filter=WAITING&limit=1");
    expect(page.body.items).toMatchObject([{ reviewId: p.reviewId, kind: "PRODUCT", stars: 5, body: WORDS, displayName: NAME, decisions: ["PUBLISH_TEXT", "HIDE_TEXT", "HIDE_REVIEW"] }]);
    const rest = await list(support, `?filter=WAITING&limit=1&cursor=${page.body.nextCursor}`);
    expect(rest.body).toMatchObject({ items: [{ reviewId: s.reviewId, kind: "SHOP" }], nextCursor: null });
    expect(JSON.stringify(page.body)).not.toContain(customer.email);

    expect((await decision(support, { reason: " " })).status).toBe(422);
    expect((await decision(support, { reason: "Call 0788123456" })).status).toBe(422);
    expect((await decision(support, {}, randomUUID())).status).toBe(404);
    expect((await decision(support, { decision: "RESTORE" })).body).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    const done = await decision(support, {});
    expect([done.status, done.body]).toEqual([200, { reviewId: p.reviewId, kind: "PRODUCT", ratingState: "COUNTED", textState: "PUBLISHED", version: 2 }]);
    expect((await list(support, "?filter=WAITING")).body.items).toHaveLength(1);
    expect((await list(support, "?filter=ALL")).body.items.map((i: { reviewId: string }) => i.reviewId)).toEqual([s.reviewId, p.reviewId]);
    expect(await db().auditEvent.findFirstOrThrow({ where: { entityId: p.reviewId, action: "REVIEW_DECIDED" } }))
      .toMatchObject({ entityType: "product_review", reason: "Fine", afterSummary: { decision: "PUBLISH_TEXT" } });
  });
});

// ---- the switch ---------------------------------------------------------------------------------

describe("the reviewsEnabled switch", () => {
  it("answers 404 on every new route while it is off, and products and shops then show no rating", async () => {
    const { browser, customer } = await account();
    const [part] = await order(customer);
    const { reviewId } = await reviewProduct(customer, part!, 5);
    const product = () => browser.call(productRoute.GET, "GET", `/catalog/products/${part!.slug}`, { params: { slug: part!.slug } });
    await reviewShop(customer, part!, 4);
    const { slug } = await db().seller.findUniqueOrThrow({ where: { id: part!.sellerId } });
    const shop = async () => (await browser.call(shopRoute.GET, "GET", `/shops/${slug}`, { params: { slug: slug! } })).body.shop;
    expect((await product()).body).toMatchObject({ ratingCount: 1, ratingAverage: 5 });
    expect(await shop()).toMatchObject({ ratingCount: 1, ratingAverage: 4 });
    await setShopperAccountsForTests(true, true, { reviews_enabled: false });
    const staff = `${ops.authUserId}:aal2`;
    const params = { orderId: part!.orderId, targetId: part!.lineId };
    const seller = await db().seller.findUniqueOrThrow({ where: { id: part!.sellerId } });
    const answers = [
      await browser.call(orderReviewsRoute.GET, "GET", "/x", { params }),
      ...(await Promise.all([productTargetRoute, shopTargetRoute].flatMap((route) => [
        browser.call(route.PUT, "PUT", "/x", { params, body: {} }), browser.call(route.DELETE, "DELETE", "/x", { params }),
      ]))),
      await publicProduct(part!.slug), await publicShop(seller.id), await report(reviewId),
      await new TestBrowser().call(reportsRoute.POST, "POST", "/x", { params: { reviewId }, origin: null, key: null }),
      await call(staffReviewsRoute.GET, "GET", "/x", { staff }), await call(staffReviewsRoute.GET, "GET", "/x"),
      await call(decisionRoute.POST, "POST", "/x", { staff, params: { reviewId }, body: {} }),
    ];
    expect(answers.map((a) => [a.status, a.body.code])).toEqual(answers.map(() => [404, "NOT_FOUND"]));
    expect((await product()).body).toMatchObject({ ratingCount: 0, ratingAverage: null });
    expect(await shop()).toMatchObject({ ratingCount: 0, ratingAverage: null });

    // Reading goes on without shopper accounts, writing does not.
    await setShopperAccountsForTests(false, true, { reviews_enabled: true });
    expect((await publicProduct(part!.slug)).status).toBe(200);
    expect((await browser.call(productTargetRoute.PUT, "PUT", "/x", { params, body: { stars: 5, expectedVersion: 1 } })).status).toBe(404);
  });

  it("is kept when a settings update leaves it out", async () => {
    const staff = `${(await staffIdentity("ADMIN")).authUserId}:aal2`;
    const save = async (change: object) => {
      const { version, publicationBlocks: _p, reviewsEnabled: _r, ...settings } = (await call(settingsRoute.GET, "GET", "/staff/settings", { staff })).body;
      return call(settingsRoute.PUT, "PUT", "/staff/settings", { staff, body: { expectedVersion: version, reason: "Test", settings: { ...settings, ...change } } });
    };
    expect((await save({})).body.reviewsEnabled).toBe(true);
    expect((await save({ reviewsEnabled: false })).body.reviewsEnabled).toBe(false);
    expect((await save({})).body.reviewsEnabled).toBe(false);
    expect((await save({ reviewsEnabled: "yes" })).status).toBe(422);
    expect((await save({ reviewsEnabled: true })).body.reviewsEnabled).toBe(true);
  });
});

async function expectRefused(run: () => Promise<unknown>) {
  try { await run(); } catch (error) {
    const refused = error as Error & { code?: string; fieldErrors?: { field: string; message: string }[] };
    expect(refused.code).toBe("VALIDATION_ERROR");
    return refused;
  }
  throw new Error("The review was not refused");
}
