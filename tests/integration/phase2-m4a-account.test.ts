import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { FakePaymentAdapter } from "@/adapters/payments/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { issueCode, verifyCode } from "@/modules/customers/codes";
import { deleteAccount, runIdentityDeletions } from "@/modules/customers/deletion";
import { favoriteIds } from "@/modules/customers/favorites";
import { resolveCustomer, type CustomerContext, ACCOUNT_COOKIE } from "@/modules/customers/identity";
import { GOOGLE_CONNECT_COOKIE } from "@/modules/customers/google";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { runHousekeepingSafely, runIdentityDeletionsSafely } from "@/modules/ops/housekeeping";
import { resolveStockHold } from "@/modules/orders/slice-commands";
import { applyVerifiedSuccess } from "@/modules/payments/outcomes";
import { recordDirectRefund } from "@/modules/refunds/direct";
import { resolveRefundMismatch } from "@/modules/refunds/mismatch";
import { decideRefund, requestRefund } from "@/modules/refunds/refunds";
import { acceptReturn } from "@/modules/returns/returns";
import { now } from "@/modules/shared/clock";
import { identityEmailHash } from "@/modules/shared/personas";
import { registerGoogleVendorAccount } from "@/modules/vendors/onboarding";
import { newOpaqueToken } from "@/server/crypto";
import { db } from "@/server/db";
import { ACCOUNT_HINT_COOKIE, CODE_BROWSER_COOKIE, KNOWN_BROWSER_COOKIE } from "@/server/http/customer";
import * as profileRoute from "@/app/api/v1/account/profile/route";
import * as addressesRoute from "@/app/api/v1/account/addresses/route";
import * as addressRoute from "@/app/api/v1/account/addresses/[addressId]/route";
import * as favoritesRoute from "@/app/api/v1/account/favorites/route";
import * as favoriteRoute from "@/app/api/v1/account/favorites/[productId]/route";
import * as deletionCodeRoute from "@/app/api/v1/account/deletion-code/route";
import { LIMITS } from "@/server/http/rate-limit";
import * as deletionRoute from "@/app/api/v1/account/deletion/route";
import * as sessionRoute from "@/app/api/v1/account/session/route";
import * as jobsRoute from "@/app/api/v1/internal/jobs/run/route";
import * as onboardingRoute from "@/app/api/v1/vendor/onboarding/route";
import {
  addToCart, advanceSeconds, DEST_5KM, drainJobs, expectDomainError, key, newCustomer, ownerQuery, pay, PHONES, readyCheckout, resetDatabase, seedShop,
  settleAndDrain, startFreshRateLimitWindow, type Shop,
} from "./harness";
import { setShopperAccountsForTests, shopperAddress, shopperCode, signIn, TestBrowser, useUp, wrongCode } from "./customer-helpers";
import { approvedVendor, call, captureSql, setMarketplaceForTests, signUp, staffIdentity, vendorStockProduct } from "./vendor-helpers";

// Phase 2 M4a Task 3, DR-201: saved addresses, favourites, and deleting an account with the sign-in
// identity behind it.

const logged = vi.hoisted(() => [] as string[]);
const levels = vi.hoisted(() => [] as string[]);
vi.mock("@/server/log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/log")>();
  return { ...actual, logEvent: (level: string, event: string, fields: Record<string, unknown> = {}) => { levels.push(`${level} ${event}`); logged.push(JSON.stringify({ event, fields })); } };
});

let shop: Shop;
let authAdmin: FakeAuthAdminAdapter;
beforeEach(async () => {
  logged.length = 0;
  levels.length = 0;
  await resetDatabase();
  authAdmin = new FakeAuthAdminAdapter();
  setAdaptersForTests({ email: new FakeEmailAdapter(), authAdmin });
  shop = await seedShop();
  startFreshRateLimitWindow(3600);
  await setShopperAccountsForTests(true, true, { vendor_signup_enabled: true });
});
afterEach(() => {
  setAdaptersForTests({});
  vi.restoreAllMocks();
});

type Shopper = { browser: TestBrowser; email: string; customer: CustomerContext };
async function shopper(name = "shopper", browser = new TestBrowser()): Promise<Shopper> {
  const email = shopperAddress(name);
  expect((await signIn(email, browser)).done.status).toBe(200);
  return { browser, email, customer: (await resolveCustomer(browser.cookies.get(ACCOUNT_COOKIE)))! };
}

const HOME = {
  label: "Home",
  recipient: { name: "Amina Uwase", phone: "+250788555111", landmark: "Blue gate", instructions: "Call first" },
  destination: DEST_5KM,
};
const addresses = {
  list: (b: TestBrowser) => b.call(addressesRoute.GET, "GET", "/account/addresses"),
  add: (b: TestBrowser, over: object = {}, opts: object = {}) => b.call(addressesRoute.POST, "POST", "/account/addresses", { body: { ...HOME, ...over }, ...opts }),
  replace: (b: TestBrowser, addressId: string, over: object = {}) =>
    b.call(addressRoute.PUT, "PUT", `/account/addresses/${addressId}`, { params: { addressId }, body: { ...HOME, ...over } }),
  remove: (b: TestBrowser, addressId: string) => b.call(addressRoute.DELETE, "DELETE", `/account/addresses/${addressId}`, { params: { addressId } }),
};
const favorites = {
  list: (b: TestBrowser) => b.call(favoritesRoute.GET, "GET", "/account/favorites"),
  ids: (b: TestBrowser) => b.call(favoritesRoute.GET, "GET", "/account/favorites?view=ids"),
  add: (b: TestBrowser, productId: string) => b.call(favoriteRoute.PUT, "PUT", `/account/favorites/${productId}`, { params: { productId } }),
  remove: (b: TestBrowser, productId: string) => b.call(favoriteRoute.DELETE, "DELETE", `/account/favorites/${productId}`, { params: { productId } }),
};
const titles = (answer: { body: Record<string, unknown> }) => (answer.body.items as { title: string }[]).map((item) => item.title);

/** Asks for a deletion code in the browser and reads it from the simulated mailbox. */
async function deletionCode({ browser, email }: Pick<Shopper, "browser" | "email">) {
  const asked = await browser.call(deletionCodeRoute.POST, "POST", "/account/deletion-code");
  expect(asked.status, JSON.stringify(asked.body)).toBe(202);
  return { codeId: asked.body.codeId as string, code: await shopperCode(email) };
}
const remove = (browser: TestBrowser, body: object) => browser.call(deletionRoute.POST, "POST", "/account/deletion", { body });
const deleteWithCode = async (who: Pick<Shopper, "browser" | "email">) => remove(who.browser, { ...(await deletionCode(who)), confirm: "DELETE" });

const NO_ACCESS = { guestSession: null, orderSessionTokens: [] };
/** The same through the module, without a browser. */
async function deleteDirectly(customer: CustomerContext) {
  const browserToken = newOpaqueToken();
  const { codeId } = await issueCode({ purpose: "DELETE_ACCOUNT", email: customer.email, customerId: customer.customerId, sessionId: customer.sessionId, browserToken });
  const input = { codeId, code: await shopperCode(customer.email), confirm: "DELETE" as const };
  return () => deleteAccount(customer, input, browserToken, NO_ACCESS);
}

const linkSupabase = (customer: CustomerContext, supabaseUserId: string) =>
  db().customerProfile.update({ where: { id: customer.customerId }, data: { supabaseUserId, googleSubject: `google-${supabaseUserId}` } });

/** An order claimed by the shopper, as Task 2's claim leaves it. */
async function claimedOrder(customer: CustomerContext, opts: { phone?: string } = {}) {
  const session = await newCustomer();
  await addToCart(session, shop.cleanser.id, 1);
  await pay(session, await readyCheckout(session), { phone: opts.phone });
  await drainJobs();
  await settleAndDrain();
  const order = await db().order.findFirstOrThrow({ where: { guestSessionId: session.id } });
  await db().orderClaim.create({ data: { orderId: order.id, customerId: customer.customerId, proof: "GUEST_SESSION" } });
  return order;
}

type Staff = Awaited<ReturnType<typeof staffIdentity>>;
async function command(staff: Staff, orderId: string, cmd: Record<string, unknown>) {
  const { version } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  return applyOrderCommand(staff, orderId, { reason: "Synthetic", ...cmd, expectedVersion: version } as OrderCommand, key(), null);
}
async function deliver(ops: Staff, orderId: string, onTheWay: () => Promise<void> = async () => undefined) {
  await command(ops, orderId, { action: "START_PREPARATION" });
  await command(ops, orderId, { action: "ASSIGN_RIDER", riderReference: "RIDER-7" });
  await command(ops, orderId, { action: "HAND_OVER", riderReference: "RIDER-7", occurredAt: new Date().toISOString() });
  await onTheWay();
  await command(ops, orderId, { action: "CONFIRM_DELIVERY", occurredAt: new Date().toISOString(), confirmationReference: "Signed" });
}

describe("the profile", () => {
  it("shows the account and changes the name only", async () => {
    const { browser, email } = await shopper();
    const patch = (body: object) => browser.call(profileRoute.PATCH, "PATCH", "/account/profile", { body });
    const read = async () => (await browser.call(profileRoute.GET, "GET", "/account/profile")).body;
    expect(await read()).toEqual({ email, displayName: null, googleConnected: false });
    expect((await patch({ displayName: "  Amina \n  Uwase " })).body).toEqual({ email, displayName: "Amina Uwase", googleConnected: false });
    expect((await patch({ displayName: "x".repeat(81) })).status).toBe(422);
    expect((await patch({ displayName: "A", email: "other@example.test" })).status).toBe(422);
    expect(await read()).toMatchObject({ email, displayName: "Amina Uwase" });
    expect((await patch({ displayName: " " })).body.displayName).toBeNull();
    expect(JSON.stringify(await db().auditEvent.findMany())).not.toContain("Amina");
  });
});

describe("addresses and favourites", () => {
  it("never reads or writes another customer's address or favourite", async () => {
    const [mine, theirs] = [await shopper("mine"), await shopper("theirs")];
    const saved = await addresses.add(theirs.browser);
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const id = saved.body.id as string;
    expect((await favorites.add(theirs.browser, shop.cleanser.productId)).status).toBe(204);

    expect((await addresses.list(mine.browser)).body).toEqual({ items: [] });
    for (const target of [id, randomUUID(), "not-an-id"]) {
      expect((await addresses.replace(mine.browser, target, { label: "Taken" })).status).toBe(404);
      expect((await addresses.remove(mine.browser, target)).status).toBe(404);
    }
    expect((await favorites.list(mine.browser)).body).toEqual({ items: [] });
    expect((await favorites.ids(mine.browser)).body).toEqual({ productIds: [] });
    // Taking away what is not on one's own list changes nobody else's.
    expect((await favorites.remove(mine.browser, shop.cleanser.productId)).status).toBe(204);
    // A product nobody can see answers like one that does not exist.
    for (const target of [shop.draft.productId, randomUUID(), "not-an-id"]) expect((await favorites.add(mine.browser, target)).status).toBe(404);

    expect((await addresses.list(theirs.browser)).body.items).toEqual([saved.body]);
    expect(titles(await favorites.list(theirs.browser))).toEqual(["Test Cleanser"]);

    const guest = new TestBrowser();
    for (const answer of [
      await addresses.list(guest), await addresses.add(guest), await addresses.replace(guest, id), await addresses.remove(guest, id),
      await favorites.list(guest), await favorites.add(guest, shop.cleanser.productId), await favorites.remove(guest, shop.cleanser.productId),
      await guest.call(profileRoute.GET, "GET", "/account/profile"), await guest.call(deletionCodeRoute.POST, "POST", "/account/deletion-code"),
      await remove(guest, { codeId: randomUUID(), code: "123456", confirm: "DELETE" }),
    ]) {
      expect(answer.status).toBe(401);
      expect(answer.body).toMatchObject({ reason: "SESSION_ENDED" });
    }
  });

  it("refuses a sixth address and a pin outside Rwanda", async () => {
    const { browser, customer } = await shopper();
    const outside = await addresses.add(browser, { destination: { lat: -1.2921, lng: 36.8219 } });
    expect(outside.status).toBe(422);
    expect(outside.body).toMatchObject({ code: "OUTSIDE_COVERAGE", fieldErrors: [{ field: "destination" }] });
    expect((await addresses.add(browser, { recipient: { ...HOME.recipient, phone: "+250288555111" } })).status).toBe(422);
    expect((await addresses.add(browser, { label: "  " })).status).toBe(422);

    // Several at once cannot get past the limit either.
    const answers = await Promise.all(Array.from({ length: 7 }, (_, i) => addresses.add(browser, { label: `Place ${i}` })));
    expect(answers.map((a) => a.status).sort()).toEqual([201, 201, 201, 201, 201, 409, 409]);
    expect(answers.find((a) => a.status === 409)!.body.message).toBe("You can save up to 5 addresses. Remove one to add another.");
    expect(await db().customerAddress.count({ where: { customerId: customer.customerId } })).toBe(5);

    // Changing one of the five still works, with the same pin rule.
    const { id } = answers.find((a) => a.status === 201)!.body;
    expect((await addresses.replace(browser, id, { destination: { lat: 48.85, lng: 2.35 } })).status).toBe(422);
    expect((await addresses.replace(browser, id, { label: "Office" })).body).toMatchObject({ id, label: "Office", recipient: HOME.recipient, destination: DEST_5KM });
    expect((await addresses.remove(browser, id)).status).toBe(204);
    expect((await addresses.add(browser)).status).toBe(201);
  });

  it("keeps one default address, and saves a repeated request once", async () => {
    const { browser } = await shopper();
    const items = async () => ((await addresses.list(browser)).body.items as { label: string; isDefault: boolean }[]).map((a) => `${a.label}${a.isDefault ? "*" : ""}`);
    const idempotencyKey = key();
    const first = await addresses.add(browser, {}, { key: idempotencyKey });
    const again = await addresses.add(browser, {}, { key: idempotencyKey });
    expect([again.status, again.body]).toEqual([201, first.body]);
    expect((await addresses.add(browser, { label: "Other" }, { key: idempotencyKey })).status).toBe(409);
    expect(await items()).toEqual(["Home*"]);
    advanceSeconds(1);
    const work = await addresses.add(browser, { label: "Work" });
    expect(await items()).toEqual(["Home*", "Work"]);
    await addresses.replace(browser, work.body.id, { label: "Work", isDefault: true });
    expect(await items()).toEqual(["Work*", "Home"]);
    // Removing the default leaves the newest of the others as the default.
    await addresses.remove(browser, work.body.id);
    expect(await items()).toEqual(["Home*"]);
    // Nothing personal is audited.
    const audits = JSON.stringify(await db().auditEvent.findMany());
    expect(audits).toContain("CUSTOMER_ADDRESS_SAVED");
    for (const personal of ["Amina", "788555111", "Blue gate", String(DEST_5KM.lat)]) expect(audits).not.toContain(personal);
  });

  it("lists only favourites that can be seen in the shop now", async () => {
    const { browser, customer } = await shopper();
    const vendor = await approvedVendor();
    const { productId } = await vendorStockProduct(vendor, 3);
    await setMarketplaceForTests(true);
    await db().seller.update({ where: { id: vendor.sellerId }, data: { visibleToShoppers: true } });
    expect((await favorites.add(browser, shop.cleanser.productId)).status).toBe(204);
    advanceSeconds(1);
    for (let i = 0; i < 2; i++) expect((await favorites.add(browser, productId)).status).toBe(204);
    expect(titles(await favorites.list(browser))).toEqual(["Test balm", "Test Cleanser"]);
    expect((await favorites.ids(browser)).body).toEqual({ productIds: [productId, shop.cleanser.productId] });

    await db().seller.update({ where: { id: vendor.sellerId }, data: { visibleToShoppers: false } });
    expect(titles(await favorites.list(browser))).toEqual(["Test Cleanser"]);
    await db().seller.update({ where: { id: vendor.sellerId }, data: { visibleToShoppers: true } });
    expect(titles(await favorites.list(browser))).toEqual(["Test balm", "Test Cleanser"]);

    // What is hidden can still be taken off the list.
    await db().seller.update({ where: { id: vendor.sellerId }, data: { visibleToShoppers: false } });
    expect((await favorites.remove(browser, productId)).status).toBe(204);
    expect(await favoriteIds(customer)).toEqual([shop.cleanser.productId]);
    // The audit trail outlives the account, so it never says which product.
    expect(JSON.stringify(await db().auditEvent.findMany({ where: { action: { startsWith: "CUSTOMER_FAVORITE" } } }))).not.toContain(productId);
  });

  it("leaves out a product without an option to buy, as the shop's own list does", async () => {
    const { browser } = await shopper();
    const { productId } = shop.cleanser;
    expect((await favorites.add(browser, productId)).status).toBe(204);
    await db().variant.updateMany({ where: { productId }, data: { isActive: false } });
    expect((await favorites.list(browser)).body).toEqual({ items: [] });
    expect((await favorites.add(browser, productId)).status).toBe(404);
  });

  it("cleans what the shopper types before it checks it", async () => {
    const { browser } = await shopper();
    const saved = await addresses.add(browser, {
      label: "\u202EHo\u200Bme\u0000",
      // 120 characters are allowed: the hidden ones do not count.
      recipient: { ...HOME.recipient, name: "\u2066" + "a".repeat(120) + "\u2069", landmark: "Blue\u200F\ngate", instructions: "Ring twice\r\nthen\u0007 wait\uFEFF" },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body).toMatchObject({ label: "Home", recipient: { name: "a".repeat(120), landmark: "Blue gate", instructions: "Ring twice\nthen wait" } });
    for (const over of [{ label: "\u200B\u2060" }, { recipient: { ...HOME.recipient, name: "\u200D\u202E" } }]) expect((await addresses.add(browser, over)).status).toBe(422);
    const patch = async (displayName: string) => (await browser.call(profileRoute.PATCH, "PATCH", "/account/profile", { body: { displayName } })).body.displayName;
    expect(await patch("\u202EAmina\u200B 👩\u200D🔬")).toBe("Amina 👩\u200D🔬");
    expect(await patch("\u200B")).toBeNull();
  });

  it("stops at 200 favourites", async () => {
    const { browser, customer } = await shopper();
    await ownerQuery(
      `WITH made AS (
         INSERT INTO commerce.products SELECT (jsonb_populate_record(NULL::commerce.products, to_jsonb(p) || jsonb_build_object(
           'id', gen_random_uuid(), 'slug', 'copy-' || n))).* FROM commerce.products p, generate_series(1, 200) n WHERE p.id = $1 RETURNING id)
       INSERT INTO commerce.customer_favorites (customer_id, product_id) SELECT $2::uuid, id FROM made`,
      [shop.cleanser.productId, customer.customerId],
    );
    const refused = await favorites.add(browser, shop.cleanser.productId);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe("You can save up to 200 favourites. Remove one to add another.");
  });

  it("refuses another site and a missing Idempotency-Key on every change", async () => {
    const { browser } = await shopper();
    const { id } = (await addresses.add(browser)).body;
    const productId = shop.cleanser.productId;
    const changes = [
      [profileRoute.PATCH, "PATCH", "/account/profile", {}, { displayName: "A" }],
      [addressesRoute.POST, "POST", "/account/addresses", {}, HOME],
      [addressRoute.PUT, "PUT", `/account/addresses/${id}`, { addressId: id }, HOME],
      [addressRoute.DELETE, "DELETE", `/account/addresses/${id}`, { addressId: id }, undefined],
      [favoriteRoute.PUT, "PUT", `/account/favorites/${productId}`, { productId }, undefined],
      [favoriteRoute.DELETE, "DELETE", `/account/favorites/${productId}`, { productId }, undefined],
      [deletionCodeRoute.POST, "POST", "/account/deletion-code", {}, undefined],
      [deletionRoute.POST, "POST", "/account/deletion", {}, { codeId: randomUUID(), code: "123456", confirm: "DELETE" }],
    ] as const;
    for (const [handler, method, path, params, body] of changes) {
      expect((await browser.call(handler, method, path, { params, body, origin: "https://evil.example" })).status, path).toBe(403);
      expect((await browser.call(handler, method, path, { params, body, key: null })).status, path).toBe(400);
    }
    const list = await addresses.list(browser);
    expect(list.body.items).toHaveLength(1);
    expect(list.headers.get("cache-control")).toMatch(/^private, no-store/);
    expect(await db().customerFavorite.count()).toBe(0);
    expect(await db().customerCode.count({ where: { purpose: "DELETE_ACCOUNT" } })).toBe(0);
  });
});

describe("two sessions of one shopper", () => {
  async function twoBrowsers() {
    const owner = await shopper("owner");
    const thief = new TestBrowser();
    expect((await signIn(owner.email, thief)).done.status).toBe(200);
    startFreshRateLimitWindow(3600);
    return { owner, thief };
  }
  const signOut = (browser: TestBrowser, query = "") => browser.call(sessionRoute.DELETE, "DELETE", `/account/session${query}`);
  const whoAmI = async (browser: TestBrowser) => (await browser.call(sessionRoute.GET, "GET", "/account/session")).body.customer;

  it("lets one delete the account and sign out while the other has used everything up", async () => {
    const { owner, thief } = await twoBrowsers();
    const last = (await signIn(owner.email)).browser;
    startFreshRateLimitWindow(3600);
    // Three codes, fifteen wrong guesses, then every other request.
    for (let i = 0; i < 3; i++) {
      const { codeId, code } = await deletionCode({ browser: thief, email: owner.email });
      for (let n = 1; n <= 5; n++) expect((await remove(thief, { codeId, code: wrongCode(code, n), confirm: "DELETE" })).status).toBe(401);
      advanceSeconds(61);
    }
    expect((await thief.call(deletionCodeRoute.POST, "POST", "/account/deletion-code")).status).toBe(429);
    let status = 0;
    for (let i = 0; i < 125 && status !== 429; i++) status = (await thief.call(sessionRoute.GET, "GET", "/account/session")).status;
    expect(status).toBe(429);
    expect((await signOut(thief)).status).toBe(429);

    expect((await signOut(last)).status).toBe(204);
    expect((await deleteWithCode(owner)).status).toBe(204);
  });

  it("has a tighter limit for changes, per session, that leaves reading and deletion alone", async () => {
    const { owner, thief } = await twoBrowsers();
    const productId = shop.cleanser.productId;
    for (let i = 0; i < 20; i++) {
      expect((await favorites.remove(thief, productId)).status).toBe(204);
      expect((await addresses.remove(thief, randomUUID())).status).toBe(404);
      expect((await thief.call(profileRoute.PATCH, "PATCH", "/account/profile", { body: { displayName: "A" } })).status).toBe(200);
    }
    for (const refused of [
      await favorites.add(thief, productId), await favorites.remove(thief, productId), await addresses.add(thief), await addresses.replace(thief, randomUUID()),
      await addresses.remove(thief, randomUUID()), await thief.call(profileRoute.PATCH, "PATCH", "/account/profile", { body: { displayName: "B" } }),
    ]) expect(refused.status).toBe(429);
    expect((await favorites.list(thief)).status).toBe(200);
    expect((await addresses.add(owner.browser)).status).toBe(201);
    expect((await deleteWithCode({ browser: thief, email: owner.email })).status).toBe(204);
  });

  it("signs out everywhere only when asked to, and says so once in the audit", async () => {
    const { owner, thief } = await twoBrowsers();
    const stranger = await shopper("stranger");
    for (const query of ["?everywhere=false", "?everywhere=", "?everywhere=TRUE", "?everywhere=1", "?everywhere=true&everywhere=true", "?all=true"]) {
      expect((await signOut(owner.browser, query)).status, query).toBe(422);
    }
    expect(await whoAmI(owner.browser)).toMatchObject({ email: owner.email });
    const done = await signOut(owner.browser, "?everywhere=true");
    expect(done.status).toBe(204);
    expect(done.headers.get("cache-control")).toMatch(/^private, no-store/);
    for (const cookie of [ACCOUNT_COOKIE, ACCOUNT_HINT_COOKIE]) expect(done.setCookies.some((line) => line.startsWith(`${cookie}=;`))).toBe(true);
    expect(await whoAmI(owner.browser)).toBeNull();
    expect(await whoAmI(thief)).toBeNull();
    expect(await whoAmI(stranger.browser)).toMatchObject({ email: stranger.email });
    const audits = () => db().auditEvent.findMany({ where: { action: "CUSTOMER_SIGNED_OUT_EVERYWHERE" } });
    expect(await audits()).toMatchObject([{ entityId: owner.customer.customerId, afterSummary: { sessions: 2 } }]);
    expect(await audits()).toHaveLength(1);
  });

  it("does not claim to have signed out everywhere without a live session", async () => {
    const { owner, thief } = await twoBrowsers();
    expect((await signOut(thief)).status).toBe(204);
    for (const token of [null, "x".repeat(43)]) {
      if (token) thief.cookies.set(ACCOUNT_COOKIE, token);
      const refused = await signOut(thief, "?everywhere=true");
      expect([refused.status, refused.body.code, refused.body.reason]).toEqual([401, "UNAUTHORIZED", "SESSION_ENDED"]);
      expect(refused.headers.get("cache-control")).toMatch(/no-store/);
      for (const cookie of [ACCOUNT_COOKIE, ACCOUNT_HINT_COOKIE]) expect(refused.setCookies.some((line) => line.startsWith(`${cookie}=;`))).toBe(true);
    }
    expect(await whoAmI(owner.browser)).toMatchObject({ email: owner.email });
    expect((await signOut(thief)).status).toBe(204);
  });

  it("counts deletion codes against the network's limit too", async () => {
    const { owner } = await twoBrowsers();
    startFreshRateLimitWindow(3600);
    await useUp("customerCodeAddress", "ip:" + owner.browser.ip, LIMITS.customerCodeAddress.limit);
    const refused = await owner.browser.call(deletionCodeRoute.POST, "POST", "/account/deletion-code");
    expect([refused.status, refused.body.code]).toEqual([429, "RATE_LIMITED"]);
    expect(await db().customerCode.count({ where: { purpose: "DELETE_ACCOUNT" } })).toBe(0);
  });
});

describe("deleting an account", () => {
  it("refuses deletion without the word DELETE or without a fresh DELETE_ACCOUNT code", async () => {
    const who = await shopper();
    const { codeId, code } = await deletionCode(who);
    for (const confirm of [undefined, "delete", "DELETE ", ""]) expect((await remove(who.browser, { codeId, code, confirm })).status).toBe(422);
    await expectDomainError(deleteAccount(who.customer, { codeId, code, confirm: "delete" as string as "DELETE" }, "x", NO_ACCESS), "VALIDATION_ERROR");
    const rejected = async (body: object) => {
      const answer = await remove(who.browser, { confirm: "DELETE", ...body });
      expect(answer.status).toBe(401);
      expect(answer.body).toMatchObject({ reason: "PROOF_REJECTED" });
    };
    await rejected({ codeId, code: wrongCode(code) });
    await rejected({ codeId: randomUUID(), code });
    // The right code of a sign-in is no deletion code.
    const browserToken = who.browser.cookies.get(CODE_BROWSER_COOKIE)!;
    const signInCode = await issueCode({ purpose: "SIGN_IN", email: who.email, browserToken });
    await rejected({ codeId: signInCode.codeId, code: await shopperCode(who.email) });
    advanceSeconds(601);
    await rejected({ codeId, code });
    expect(await db().customerProfile.count({ where: { deletedAt: null } })).toBe(1);
    expect((await who.browser.call(sessionRoute.GET, "GET", "/account/session")).body.customer).toMatchObject({ email: who.email });
  });

  it("never deletes an account with a deletion code made for another one", async () => {
    // One browser, first signed in to A and then to B.
    const browser = new TestBrowser();
    const a = await shopper("a", browser);
    const issued = await deletionCode(a);
    const codeCookie = browser.cookies.get(CODE_BROWSER_COOKIE)!;
    const b = await shopper("b", browser);
    browser.cookies.set(CODE_BROWSER_COOKIE, codeCookie);
    const answer = await remove(browser, { ...issued, confirm: "DELETE" });
    expect(answer.status).toBe(401);
    expect(answer.body).toMatchObject({ reason: "PROOF_REJECTED" });
    expect(await db().customerProfile.count({ where: { deletedAt: null, id: { in: [a.customer.customerId, b.customer.customerId] } } })).toBe(2);
    expect(browser.cookies.has(ACCOUNT_COOKIE)).toBe(true);
  });

  it("refuses deletion while a paid order, refund or return is unfinished", async () => {
    const who = await shopper();
    const order = await claimedOrder(who.customer);
    const setOrder = (data: object) => db().order.update({ where: { id: order.id }, data });
    const attempt = async () => {
      startFreshRateLimitWindow(3600);
      return deleteWithCode(who);
    };
    for (const state of ["PAID", "PREPARING", "ON_HOLD", "DISPATCHED"] as const) {
      await setOrder({ state });
      const refused = await attempt();
      expect(refused.status, state).toBe(409);
      expect(refused.body).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
      expect(refused.body.message).toContain(order.reference);
    }
    for (const [state, source] of [["CANCELLED", "CANCELLATION"], ["CANCELLED", "STOCK_HOLD"], ["DELIVERED", "RETURN"],
      ["DELIVERED", "PARTIAL_CANCEL"], ["DELIVERED", "OVERPAYMENT"], ["DELIVERED", "PAYMENT_REVIEW"]] as const) {
      await setOrder({ state });
      const open = await db().refundCase.create({ data: { orderId: order.id, source, reason: "Synthetic" } });
      const refused = await attempt();
      expect(refused.status, source).toBe(409);
      expect(refused.body.message).toContain(order.reference);
      await db().refundCase.update({ where: { id: open.id }, data: { state: "CLOSED", closedAt: now() } });
    }
    // Nothing was touched by the refusals.
    expect(await db().orderClaim.count({ where: { revokedAt: null } })).toBe(1);
    expect(await db().customerSession.count({ where: { revokedAt: null } })).toBe(1);
    // An order that left the account no longer counts; a finished one never does.
    expect((await attempt()).status).toBe(204);
  });

  /** The real flow: paid too late for the last unit, held, the stock found again, delivered. Its case stays open. */
  async function deliveredAfterHold() {
    const who = await shopper();
    const ops = await staffIdentity("OPERATIONS");
    // The last unit: the slow payment's stock hold runs out, somebody else buys it, then the slow payment arrives.
    const slow = await newCustomer();
    await addToCart(slow, shop.last.id, 1);
    const { attemptId } = await pay(slow, await readyCheckout(slow), { phone: PHONES.neverSettles });
    await drainJobs();
    startFreshRateLimitWindow(3600);
    await drainJobs();
    const fast = await newCustomer();
    await addToCart(fast, shop.last.id, 1);
    await pay(fast, await readyCheckout(fast));
    await drainJobs();
    await settleAndDrain();
    const { amountRwf, orderId } = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    expect(await applyVerifiedSuccess(attemptId, {
      amountRwf: Number(amountRwf), currency: "RWF", providerTransactionId: "late", providerStatus: "COMPLETED", evidenceRef: "late",
    })).toBe("ON_HOLD");
    const { reference } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    await db().orderClaim.create({ data: { orderId, customerId: who.customer.customerId, proof: "GUEST_SESSION" } });
    const attempt = async () => {
      startFreshRateLimitWindow(3600);
      return deleteWithCode(who);
    };
    const blocked = async () => {
      const refused = await attempt();
      expect(refused.status).toBe(409);
      expect(refused.body.message).toContain(reference);
    };
    await blocked();

    // The other buyer cancels, so staff find the stock after all, and the order is delivered.
    const other = await db().order.findFirstOrThrow({ where: { guestSessionId: fast.id } });
    await command(ops, other.id, { action: "CANCEL" });
    const { version } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    expect(await resolveStockHold(ops, { orderId, expectedVersion: version, cancelVendorOrderIds: [], reason: "Stock found" }, key(), null)).toMatchObject({ allocated: true });
    await deliver(ops, orderId, blocked);
    const hold = await db().refundCase.findFirstOrThrow({ where: { orderId } });
    expect(hold).toMatchObject({ source: "STOCK_HOLD", state: "OPEN" });
    return { who, ops, orderId, hold, attempt, blocked };
  }

  it("lets a customer go once an order from a stock hold is delivered, though its case stays open", async () => {
    const { who, hold, attempt } = await deliveredAfterHold();
    expect((await attempt()).status).toBe(204);
    expect(await db().customerProfile.count({ where: { id: who.customer.customerId, deletedAt: null } })).toBe(0);
    expect((await db().refundCase.findUniqueOrThrow({ where: { id: hold.id } })).state).toBe("OPEN");
  });

  it("still waits for an unpaid return, or a live refund, on that same case", async () => {
    const { who, ops, orderId, hold, attempt, blocked } = await deliveredAfterHold();
    // A return is recorded on that same case. Until it is paid back, the account stays.
    const line = await db().orderLine.findFirstOrThrow({ where: { orderId } });
    const returned = await acceptReturn(ops, {
      orderId, lines: [{ orderLineId: line.id, quantity: 1 }], reason: "FAULTY", sealed: false, disposition: "WRITE_OFF", collectionFeeRwf: 0, note: "Pump broken",
    }, key(), null);
    expect(returned.caseId).toBe(hold.id);
    await blocked();
    // Still owed when finance refuses this refund: no refund is live, the obligation is.
    const finance = await staffIdentity("FINANCE");
    const refund = await db().refund.findUniqueOrThrow({ where: { id: returned.refundId! } });
    await decideRefund(finance, refund.id, { expectedVersion: refund.version, decision: "REJECT", reason: "Checking" }, key(), null);
    await blocked();
    expect(await db().customerProfile.count({ where: { id: who.customer.customerId, deletedAt: null } })).toBe(1);

    // Without the amount owed, each state of the refund by itself.
    await ownerQuery("ALTER TABLE commerce.refund_allocations DISABLE TRIGGER USER; ALTER TABLE commerce.refund_obligations DISABLE TRIGGER USER");
    try {
      await ownerQuery("DELETE FROM commerce.refund_allocations WHERE refund_id = $1", [refund.id]);
      await ownerQuery("DELETE FROM commerce.refund_obligations WHERE case_id = $1", [hold.id]);
    } finally {
      await ownerQuery("ALTER TABLE commerce.refund_allocations ENABLE TRIGGER USER; ALTER TABLE commerce.refund_obligations ENABLE TRIGGER USER");
    }
    // A refund still being decided blocks, one that is final does not.
    await ownerQuery("UPDATE commerce.refunds SET state = 'REQUESTED' WHERE id = $1", [refund.id]);
    await blocked();
    await ownerQuery("UPDATE commerce.refunds SET state = 'FAILED', verification_flag = 'NEEDS_REVIEW' WHERE id = $1", [refund.id]);
    await blocked();
    await ownerQuery("UPDATE commerce.refunds SET state = 'REJECTED', verification_flag = NULL WHERE id = $1", [refund.id]);
    expect((await db().refundCase.findUniqueOrThrow({ where: { id: hold.id } })).state).toBe("OPEN");
    expect((await attempt()).status).toBe(204);
  });

  /** A delivered order for which staff asked for a goodwill refund. */
  async function goodwillRequested() {
    const who = await shopper();
    const { id: orderId, reference } = await claimedOrder(who.customer);
    await deliver(await staffIdentity("OPERATIONS"), orderId);
    const finance = await staffIdentity("FINANCE");
    const receipt = await db().paymentReceipt.findFirstOrThrow({ where: { orderId } });
    const requested = await requestRefund(finance, { orderId, receiptId: receipt.id, amountRwf: 2000, reason: "Late delivery" }, key(), null);
    const decide = (decision: "APPROVE" | "REJECT") =>
      decideRefund(finance, requested.id, { expectedVersion: requested.version, decision, reason: "Checked" }, key(), null);
    const attempt = async () => {
      startFreshRateLimitWindow(3600);
      return deleteWithCode(who);
    };
    const blocked = async () => {
      const refused = await attempt();
      expect(refused.status).toBe(409);
      expect(refused.body.message).toContain(reference);
    };
    const refundCase = () => db().refundCase.findFirstOrThrow({ where: { orderId }, include: { refunds: true } });
    return { finance, decide, attempt, blocked, refundCase };
  }

  it("waits for a goodwill refund to be decided, and lets a customer go when it is refused", async () => {
    const { decide, attempt, blocked, refundCase } = await goodwillRequested();
    await blocked();
    await decide("REJECT");
    // Nothing is owed or on its way, so its case is closed.
    expect(await refundCase()).toMatchObject({ source: "STAFF_REQUEST", state: "CLOSED", refunds: [{ state: "REJECTED" }] });
    expect((await attempt()).status).toBe(204);
  });

  it("waits until BeautyBOX has paid what it owes the shopper directly", async () => {
    const { finance, decide, attempt, blocked, refundCase } = await goodwillRequested();
    await decide("REJECT");
    const { id: caseId, orderId, receiptId } = await refundCase();
    const owed = await db().refundObligation.create({
      data: { caseId, orderId, receiptId: receiptId!, source: "SHORTFALL_PLATFORM", amountRwf: 1500n, platformFundedRwf: 1500n, dedupeKey: `test:${orderId}:shortfall` },
    });
    await blocked();
    await recordDirectRefund(finance, owed.id, { reference: "MOMO-778899", note: "Sent by MoMo" }, key(), null);
    expect((await attempt()).status).toBe(204);
  });

  it("waits until finance has settled a refund the provider paid with another amount", async () => {
    const { finance, decide, attempt, blocked, refundCase } = await goodwillRequested();
    vi.spyOn(FakePaymentAdapter.prototype, "getRefund").mockImplementation(async (ref) => ({
      kind: "SUCCEEDED", providerStatus: "COMPLETED", currency: "RWF", amountRwf: 1500, evidence: { ref, observedAt: now().toISOString() },
    }));
    await decide("APPROVE");
    await drainJobs();
    await settleAndDrain(10);
    const open = await refundCase();
    expect(open).toMatchObject({ source: "STAFF_REQUEST", state: "OPEN", refunds: [{ state: "SUCCEEDED", verificationFlag: "MISMATCH" }] });
    await blocked();
    const { id, version } = open.refunds[0]!;
    await resolveRefundMismatch(finance, id, { expectedVersion: version, resolution: "ACCEPT_PROVIDER_AMOUNT", reference: "statement-A", reason: "Checked" }, key(), null);
    expect((await attempt()).status).toBe(204);
  });

  it("is not held up by an abandoned order, only by a payment that is still being made", async () => {
    const failed = await shopper("failed");
    expect(await claimedOrder(failed.customer, { phone: PHONES.fail })).toMatchObject({ state: "AWAITING_PAYMENT", paymentState: "UNPAID" });
    expect((await deleteWithCode(failed)).status).toBe(204);

    const waiting = await shopper("waiting");
    const order = await claimedOrder(waiting.customer, { phone: PHONES.neverSettles });
    const refused = await deleteWithCode(waiting);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain(order.reference);
    startFreshRateLimitWindow(3600); // the reservation ran out: nobody is waiting for this payment
    expect((await deleteWithCode(waiting)).status).toBe(204);
  });

  it("clears every personal field, address, favourite, session, code and claim in one transaction, and keeps the order", async () => {
    const who = await shopper();
    const other = await shopper("other");
    const customerId = who.customer.customerId;
    await signIn(who.email); // a second browser
    await linkSupabase(who.customer, randomUUID());
    await who.browser.call(profileRoute.PATCH, "PATCH", "/account/profile", { body: { displayName: "Amina" } });
    for (const { browser } of [who, other]) {
      await addresses.add(browser);
      await favorites.add(browser, shop.cleanser.productId);
    }
    const order = await claimedOrder(who.customer);
    await db().order.update({ where: { id: order.id }, data: { state: "DELIVERED" } });
    const before = await db().order.findUniqueOrThrow({ where: { id: order.id } });

    // All or nothing: a failure at the last write leaves the account as it was.
    const go = await deleteDirectly(who.customer);
    await ownerQuery(`CREATE FUNCTION commerce.test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await ownerQuery(`CREATE TRIGGER test_refuse BEFORE INSERT ON commerce.audit_events FOR EACH ROW WHEN (NEW.action = 'CUSTOMER_ACCOUNT_DELETED') EXECUTE FUNCTION commerce.test_refuse()`);
    const counts = async (id: string) => ({
      addresses: await db().customerAddress.count({ where: { customerId: id } }), favorites: await db().customerFavorite.count({ where: { customerId: id } }),
      sessions: await db().customerSession.count({ where: { customerId: id } }), claims: await db().orderClaim.count({ where: { customerId: id, revokedAt: null } }),
    });
    try {
      await expect(go()).rejects.toThrow();
    } finally {
      await ownerQuery(`DROP TRIGGER test_refuse ON commerce.audit_events; DROP FUNCTION commerce.test_refuse()`);
    }
    expect(await counts(customerId)).toEqual({ addresses: 1, favorites: 1, sessions: 2, claims: 1 });
    expect(await db().customerProfile.findUniqueOrThrow({ where: { id: customerId } })).toMatchObject({ email: who.email, deletedAt: null });

    who.browser.cookies.set(GOOGLE_CONNECT_COOKIE, "sealed");
    const done = await deleteWithCode(who);
    expect(done.status).toBe(204);
    expect(done.headers.get("cache-control")).toMatch(/^private, no-store/);
    expect(await db().customerProfile.findUniqueOrThrow({ where: { id: customerId } }))
      .toMatchObject({ email: null, displayName: null, googleSubject: null, supabaseUserId: null, deletedAt: expect.any(Date) });
    expect(await counts(customerId)).toEqual({ addresses: 0, favorites: 0, sessions: 0, claims: 0 });
    expect(await db().customerCode.count({ where: { OR: [{ customerId }, { email: who.email }] } })).toBe(0);
    expect(await db().orderClaim.findFirstOrThrow({ where: { customerId } })).toMatchObject({ revokedReason: "ACCOUNT_DELETED" });
    expect(await db().order.findUniqueOrThrow({ where: { id: order.id } })).toEqual(before);
    expect(await counts(other.customer.customerId)).toMatchObject({ addresses: 1, favorites: 1, sessions: 1 });

    // This browser forgets the account, and that it ever signed in to the address.
    for (const cookie of [ACCOUNT_COOKIE, ACCOUNT_HINT_COOKIE, CODE_BROWSER_COOKIE, KNOWN_BROWSER_COOKIE, GOOGLE_CONNECT_COOKIE]) {
      expect(who.browser.cookies.has(cookie), cookie).toBe(false);
      expect(done.setCookies.some((line) => line.startsWith(`${cookie}=;`)), cookie).toBe(true);
    }
    expect(JSON.stringify(await db().auditEvent.findMany())).not.toContain(who.email);
    expect(logged.join()).not.toContain("example.test");
  });

  it("stores no code for an account that is being deleted at the same moment", async () => {
    for (let round = 0; round < 10; round++) {
      const { customer } = await shopper(`race${round}`);
      const go = await deleteDirectly(customer);
      await Promise.allSettled([go(), issueCode({ purpose: "DELETE_ACCOUNT", email: customer.email, customerId: customer.customerId, sessionId: customer.sessionId, browserToken: newOpaqueToken() })]);
      expect(await db().customerProfile.count({ where: { id: customer.customerId, deletedAt: null } })).toBe(0);
      expect(await db().customerCode.count({ where: { customerId: customer.customerId } })).toBe(0);
    }
  });

  it("lets the same address open a new, empty account afterwards", async () => {
    const who = await shopper();
    await linkSupabase(who.customer, randomUUID());
    await addresses.add(who.browser);
    await favorites.add(who.browser, shop.cleanser.productId);
    expect((await deleteWithCode(who)).status).toBe(204);
    // Also while the sign-in identity behind the old account is still waiting to be removed.
    const pending = await db().identityDeletionReservation.findFirstOrThrow({ where: { state: "PENDING" } });
    // Nothing in the kept row says which deleted profile it came from.
    const { deletedAt } = await db().customerProfile.findUniqueOrThrow({ where: { id: who.customer.customerId } });
    for (const at of [pending.createdAt, pending.updatedAt, pending.nextAttemptAt]) expect(at.getTime()).not.toBe(deletedAt!.getTime());
    startFreshRateLimitWindow(3600);
    const { browser, done } = await signIn(who.email);
    expect(done.body).toEqual({ customer: { email: who.email, displayName: null } });
    expect((await addresses.list(browser)).body.items).toEqual([]);
    expect((await favorites.list(browser)).body.items).toEqual([]);
    const fresh = await db().customerProfile.findFirstOrThrow({ where: { email: who.email } });
    expect(fresh.id).not.toBe(who.customer.customerId);
    expect(await runIdentityDeletions()).toEqual({ done: 1, kept: 0 });
    expect((await browser.call(sessionRoute.GET, "GET", "/account/session")).body.customer).toMatchObject({ email: who.email });
  });
});

describe("the sign-in identity behind a deleted account", () => {
  /** A deleted account whose Supabase user still has to go. */
  async function leaving(supabaseUserId: string = randomUUID()) {
    const who = await shopper("leaving");
    await linkSupabase(who.customer, supabaseUserId);
    await (await deleteDirectly(who.customer))();
    return { supabaseUserId, emailHash: identityEmailHash(who.email), email: who.email };
  }
  const reservation = (emailHash: string) => db().identityDeletionReservation.findFirstOrThrow({ where: { emailHash } });

  it("reserves the identity only when there is one", async () => {
    const plain = await shopper("plain");
    await (await deleteDirectly(plain.customer))();
    expect(await db().identityDeletionReservation.count()).toBe(0);
    expect(await runIdentityDeletions()).toEqual({ done: 0, kept: 0 });
    const { supabaseUserId, emailHash } = await leaving();
    expect(await reservation(emailHash)).toMatchObject({ supabaseUserId, state: "PENDING", attempts: 0 });
  });

  it("keeps the sign-in identity when it also owns a shop", async () => {
    const seller = await signUp("Seller Who Leaves");
    const { emailHash } = await leaving(seller.authUserId);
    expect(await runIdentityDeletions()).toEqual({ done: 0, kept: 1 });
    // The hash of the address goes at once: nothing needs it any more.
    const kept = await db().identityDeletionReservation.findFirstOrThrow();
    expect(kept).toMatchObject({ state: "KEPT_MEMBERSHIP", supabaseUserId: null });
    expect(kept.emailHash).not.toBe(emailHash);
    expect(authAdmin.deletedShoppers).toEqual([]);
    expect((await call(onboardingRoute.GET, "GET", "/vendor/onboarding", { vendor: seller.aal1 })).status).toBe(200);
    // The same for a staff member, active or not.
    const staff = await leaving();
    await db().staffMember.create({ data: { authUserId: staff.supabaseUserId, email: shopperAddress("staff"), displayName: "Former", role: "SUPPORT", isActive: false } });
    expect(await runIdentityDeletions()).toEqual({ done: 0, kept: 1 });
    expect(authAdmin.deletedShoppers).toEqual([]);
  });

  it("never lets a seller sign-up and an identity deletion both succeed", async () => {
    for (let round = 0; round < 20; round++) {
      const who = await shopper(`both${round}`);
      const authUserId = randomUUID();
      await linkSupabase(who.customer, authUserId);
      const go = await deleteDirectly(who.customer);
      const provenAt = now(); // Google said who this is before the race began
      const wait = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 40));
      const [, sold] = await Promise.all([
        go().then(runIdentityDeletions),
        wait().then(() => registerGoogleVendorAccount({ authUserId, email: who.email, displayName: "New Shop", provenAt }, { requestId: null })).then(() => true, () => false),
      ]);
      expect(await db().sellerMembership.count({ where: { authUserId } })).toBe(sold ? 1 : 0);
      const gone = authAdmin.deletedShoppers.includes(authUserId);
      expect([sold, gone].filter(Boolean), `round ${round}`).toHaveLength(1);
    }
  });

  it("refuses a seller sign-up whose Google proof is older than the deletion of that identity", async () => {
    const provenAt = now();
    advanceSeconds(1);
    const { supabaseUserId, email } = await leaving();
    expect(await runIdentityDeletions()).toEqual({ done: 1, kept: 0 });
    advanceSeconds(1);
    const register = (authUserId: string, at: Date) => registerGoogleVendorAccount({ authUserId, email, displayName: "New Shop", provenAt: at }, { requestId: null });
    await expectDomainError(register(supabaseUserId, provenAt), "ACTION_NOT_ALLOWED");
    // Signing in with Google again makes a new identity, which may open a shop.
    expect(await register(randomUUID(), now())).toBeTruthy();
  });

  it("tries a failed provider deletion again, and treats 404 as done", async () => {
    const { supabaseUserId, emailHash } = await leaving();
    const provider = vi.spyOn(authAdmin, "deleteShopperUser").mockRejectedValueOnce(new Error("provider down"));
    expect(await runIdentityDeletions()).toEqual({ done: 0, kept: 0 });
    const failed = await reservation(emailHash);
    expect(failed).toMatchObject({ state: "PENDING", supabaseUserId, attempts: 1 });
    expect(failed.nextAttemptAt.getTime()).toBeGreaterThan(now().getTime());
    // Not before its time.
    await runIdentityDeletions();
    expect(provider).toHaveBeenCalledTimes(1);
    advanceSeconds(3600);
    expect(await runIdentityDeletions()).toEqual({ done: 1, kept: 0 });
    expect(provider).toHaveBeenCalledTimes(2);
    // Closed: only the keyed hash of the address is left. The adapter's 404 rule has its own unit test.
    expect(await reservation(emailHash)).toMatchObject({ state: "DONE", supabaseUserId: null });
    expect(logged.join()).not.toContain(supabaseUserId);
  });

  it("forgets the hash of the address a day after the identity is gone, at most once", async () => {
    const { emailHash } = await leaving();
    expect(await runIdentityDeletions()).toEqual({ done: 1, kept: 0 });
    advanceSeconds(23 * 3600);
    await runHousekeepingSafely();
    expect(await reservation(emailHash)).toMatchObject({ state: "DONE" });
    advanceSeconds(2 * 3600);
    await runHousekeepingSafely();
    const [row, ...rest] = await db().identityDeletionReservation.findMany();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ state: "DONE", supabaseUserId: null });
    expect(row!.emailHash).not.toBe(emailHash);
    advanceSeconds(48 * 3600);
    await runHousekeepingSafely();
    expect(await db().identityDeletionReservation.findMany()).toEqual([row]);
    // One still waiting for the provider keeps it: it keeps memberships away.
    const waiting = await leaving();
    advanceSeconds(48 * 3600);
    await runHousekeepingSafely();
    expect(await reservation(waiting.emailHash)).toMatchObject({ state: "PENDING" });
  });

  it("raises the log level to error at the tenth failed attempt", async () => {
    await leaving();
    vi.spyOn(authAdmin, "deleteShopperUser").mockRejectedValue(new Error("provider down"));
    for (let i = 0; i < 11; i++) {
      await runIdentityDeletions();
      advanceSeconds(3601);
    }
    const failures = levels.filter((line) => line.endsWith("identity_deletion_failed"));
    expect(failures).toEqual([...Array(9).fill("warn identity_deletion_failed"), ...Array(2).fill("error identity_deletion_failed")]);
  });

  it("does not take the lock every grant needs when there is nothing to do", async () => {
    const lockTaken = async () => (await captureSql(runIdentityDeletions)).queries.some(({ query }) => query.includes("persona-grants"));
    expect(await lockTaken()).toBe(false);
    await leaving();
    expect(await lockTaken()).toBe(true);
    expect(await lockTaken()).toBe(false);
  });

  it("is part of every job-runner run", async () => {
    const { supabaseUserId, emailHash } = await leaving();
    const response = await jobsRoute.POST(
      new NextRequest(`${process.env.APP_ORIGIN}/api/v1/internal/jobs/run`, {
        method: "POST", headers: { authorization: `Bearer ${process.env.WORKER_SECRET}`, "content-type": "application/json" },
        body: JSON.stringify({ batchSize: 1, maxRuntimeSeconds: 5 }),
      }),
      { params: Promise.resolve({}) },
    );
    expect(response.status).toBe(200);
    expect(authAdmin.deletedShoppers).toEqual([supabaseUserId]);
    expect(await reservation(emailHash)).toMatchObject({ state: "DONE" });
  });

  it("handles one identity a run and gives the provider five seconds", async () => {
    await leaving();
    await leaving();
    vi.spyOn(authAdmin, "deleteShopperUser").mockImplementationOnce(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const run = runIdentityDeletionsSafely();
      await vi.waitFor(() => expect(authAdmin.deleteShopperUser).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      await vi.advanceTimersByTimeAsync(5_000);
      await run;
    } finally {
      vi.useRealTimers();
    }
    expect(await db().identityDeletionReservation.count({ where: { state: "PENDING" } })).toBe(2);
    expect(await runIdentityDeletions()).toEqual({ done: 1, kept: 0 });
    expect(await db().identityDeletionReservation.count({ where: { state: "PENDING" } })).toBe(1);
  });
});

it("spends a deletion code only with the deletion", async () => {
  const { customer } = await shopper();
  const go = await deleteDirectly(customer);
  const order = await claimedOrder(customer);
  await expectDomainError(go(), "ACTION_NOT_ALLOWED");
  await db().order.update({ where: { id: order.id }, data: { state: "DELIVERED" } });
  await go();
  const [code] = await db().customerCode.findMany({ where: { customerId: customer.customerId } });
  expect(code).toBeUndefined();
  await expect(verifyCode({ codeId: randomUUID(), code: "123456", purpose: "DELETE_ACCOUNT", browserToken: "x", sessionId: customer.sessionId })).rejects.toMatchObject({ reason: "PROOF_REJECTED" });
});
