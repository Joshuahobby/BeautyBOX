import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { issueCode, verifyCode } from "@/modules/customers/codes";
import { deleteAccount, runIdentityDeletions } from "@/modules/customers/deletion";
import { favoriteIds } from "@/modules/customers/favorites";
import { resolveCustomer, type CustomerContext, ACCOUNT_COOKIE } from "@/modules/customers/identity";
import { runIdentityDeletionsSafely } from "@/modules/ops/housekeeping";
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
import * as deletionRoute from "@/app/api/v1/account/deletion/route";
import * as sessionRoute from "@/app/api/v1/account/session/route";
import * as jobsRoute from "@/app/api/v1/internal/jobs/run/route";
import * as onboardingRoute from "@/app/api/v1/vendor/onboarding/route";
import {
  addToCart, advanceSeconds, DEST_5KM, drainJobs, expectDomainError, key, newCustomer, ownerQuery, pay, PHONES, readyCheckout, resetDatabase, seedShop,
  settleAndDrain, startFreshRateLimitWindow, type Shop,
} from "./harness";
import { setShopperAccountsForTests, shopperAddress, shopperCode, signIn, TestBrowser, wrongCode } from "./customer-helpers";
import { approvedVendor, call, setMarketplaceForTests, signUp, vendorStockProduct } from "./vendor-helpers";

// Phase 2 M4a Task 3, DR-201: saved addresses, favourites, and deleting an account with the sign-in
// identity behind it.

const logged = vi.hoisted(() => [] as string[]);
vi.mock("@/server/log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/log")>();
  return { ...actual, logEvent: (_level: string, event: string, fields: Record<string, unknown> = {}) => void logged.push(JSON.stringify({ event, fields })) };
});

let shop: Shop;
let authAdmin: FakeAuthAdminAdapter;
beforeEach(async () => {
  logged.length = 0;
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

/** The same through the module, without a browser. */
async function deleteDirectly(customer: CustomerContext) {
  const browserToken = newOpaqueToken();
  const { codeId } = await issueCode({ purpose: "DELETE_ACCOUNT", email: customer.email, customerId: customer.customerId, browserToken });
  const input = { codeId, code: await shopperCode(customer.email), confirm: "DELETE" as const };
  return () => deleteAccount(customer, input, browserToken);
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

describe("deleting an account", () => {
  it("refuses deletion without the word DELETE or without a fresh DELETE_ACCOUNT code", async () => {
    const who = await shopper();
    const { codeId, code } = await deletionCode(who);
    for (const confirm of [undefined, "delete", "DELETE ", ""]) expect((await remove(who.browser, { codeId, code, confirm })).status).toBe(422);
    await expectDomainError(deleteAccount(who.customer, { codeId, code, confirm: "delete" as string as "DELETE" }, "x"), "VALIDATION_ERROR");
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
    for (const [state, source] of [["CANCELLED", "CANCELLATION"], ["DELIVERED", "RETURN"], ["DELIVERED", "STAFF_REQUEST"]] as const) {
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
    for (const cookie of [ACCOUNT_COOKIE, ACCOUNT_HINT_COOKIE, CODE_BROWSER_COOKIE, KNOWN_BROWSER_COOKIE]) {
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
      await Promise.allSettled([go(), issueCode({ purpose: "DELETE_ACCOUNT", email: customer.email, customerId: customer.customerId, browserToken: newOpaqueToken() })]);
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
    expect(await db().identityDeletionReservation.count({ where: { state: "PENDING" } })).toBe(1);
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
    expect(await reservation(emailHash)).toMatchObject({ state: "KEPT_MEMBERSHIP", supabaseUserId: null });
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
  await expect(verifyCode({ codeId: randomUUID(), code: "123456", purpose: "DELETE_ACCOUNT", browserToken: "x" })).rejects.toMatchObject({ reason: "PROOF_REJECTED" });
});
