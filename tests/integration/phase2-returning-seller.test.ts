import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { DisabledEmailAdapter, FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import * as staffSettings from "@/app/api/v1/staff/settings/route";
import * as staffMfaReset from "@/app/api/v1/staff/vendors/[sellerId]/mfa-reset/route";
import * as consentRoute from "@/app/api/v1/staff/vendors/[sellerId]/new-shop-consent/route";
import * as moneyRoute from "@/app/api/v1/vendor/money/route";
import * as newShopRoute from "@/app/api/v1/vendor/new-shop/route";
import * as payoutAccountRoute from "@/app/api/v1/vendor/payout-account/route";
import * as statementCsvRoute from "@/app/api/v1/vendor/statements/[month]/csv/route";
import * as statementRoute from "@/app/api/v1/vendor/statements/[month]/route";
import * as statementsRoute from "@/app/api/v1/vendor/statements/route";
import { issuePayoutDestinationStepUp, updateVendorPayoutDestination } from "@/modules/payouts/destination";
import { now } from "@/modules/shared/clock";
import { closeShopByStaff, setStaffCloseNotice } from "@/modules/staff/close-shop";
import { getStaffVendorDetail } from "@/modules/staff/vendors";
import { CLOSED_BY_SHOP_REASON, closeVendorShop, issueCloseShopStepUp } from "@/modules/vendors/close-shop";
import { mfaRevocationCutoff, requireEligibleVendorContext, resolveVendor, type VendorContext } from "@/modules/vendors/identity";
import { MFA_RESET_MOVED, recordVendorMfaRevoked } from "@/modules/vendors/mfa";
import { earlierShopOf, listEarlierShops, startNewShop } from "@/modules/vendors/new-shop";
import { encryptField, hashToken } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { advanceSeconds, key, resetDatabase, seedShop } from "./harness";
import { approvedVendor, call, staffIdentity, tokenKey, vendorCode } from "./vendor-helpers";

// DR-223: a seller whose shop is closed applies for a new shop with the same sign-in. The closed shop is never opened
// again (Seller Agreement 11.3); the sign-in moves to a new application and keeps read access to the closed shop's
// money and statements. One sign-in has one current membership, and each earlier one is kept and marked superseded.

const HOUR = 3_600_000;
const auth = (session: string, headers: Record<string, string> = {}) =>
  ({ cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": session, ...headers }) });

async function applications(open: boolean) {
  const admin = (await staffIdentity("ADMIN")).authUserId + ":aal2";
  const current = (await call(staffSettings.GET, "GET", "/staff/settings", { staff: admin })).body;
  const { version, publicationBlocks: _blocks, ...editable } = current;
  const saved = await call(staffSettings.PUT, "PUT", "/staff/settings", {
    staff: admin, body: { expectedVersion: version, settings: { ...editable, vendorSignupEnabled: open }, reason: "Seller applications" },
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }), authAdmin: new FakeAuthAdminAdapter() });
  await applications(true);
});

/** A shop that traded and is closed: by its owner unless a reason says BeautyBOX closed it. */
async function closedShop(closedBy: string = CLOSED_BY_SHOP_REASON) {
  const vendor = await approvedVendor();
  await db().seller.update({ where: { id: vendor.sellerId }, data: { status: "CLOSED", visibleToShoppers: false, pauseReason: closedBy, name: "Closed shop" } });
  const authUserId = vendor.session.split(":")[0]!;
  const member = () => db().sellerMembership.findUniqueOrThrow({ where: { id: vendor.membershipId } });
  const current = () => db().sellerMembership.findFirstOrThrow({ where: { authUserId, supersededAt: null }, include: { seller: true } });
  const context = (): Promise<VendorContext> => requireEligibleVendorContext(auth(vendor.session), { allowClosed: true, allowDraft: true, allowPending: true });
  const read = (query = "") => call(newShopRoute.GET, "GET", `/vendor/new-shop${query}`, { vendor: vendor.session });
  const start = (token = tokenKey(), closedSellerId = vendor.sellerId) =>
    call(newShopRoute.POST, "POST", "/vendor/new-shop", { vendor: vendor.session, key: token, body: { closedSellerId } });
  const entry = (amountRwf: bigint, at = new Date(now().getTime() - HOUR)) => db().vendorLedgerEntry.create({
    data: { sellerId: vendor.sellerId, type: "MANUAL_ADJUSTMENT", amountRwf, availableAt: at, createdAt: at, dedupeKey: `adjustment:${randomUUID()}`, note: "Test entry" },
  });
  return { ...vendor, authUserId, member, current, context, read, start, entry };
}
const shops = () => db().seller.count({ where: { type: "THIRD_PARTY" } });

describe("whether the owner of a closed shop can apply again", () => {
  it("says so for a settled closed shop, and only to its owner", async () => {
    const s = await closedShop();
    expect((await call(newShopRoute.GET, "GET", "/vendor/new-shop")).status).toBe(401);
    const ready = await s.read();
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ closedSellerId: s.sellerId, blockers: [] });
    expect((await s.read(`?expectedSellerId=${randomUUID()}`)).status).toBe(409);
    expect((await s.read("?other=1")).status).toBe(422);

    // A shop that is trading has nothing to apply for.
    const open = await approvedVendor();
    expect((await call(newShopRoute.GET, "GET", "/vendor/new-shop", { vendor: open.session })).status).toBe(403);
    expect((await call(newShopRoute.POST, "POST", "/vendor/new-shop", { vendor: open.session, body: { closedSellerId: open.sellerId } })).status).toBe(403);
    expect(await shops()).toBe(2);
  });

  it("names what stands in the way, and refuses to start while it does", async () => {
    const s = await closedShop();
    const codes = async () => ((await s.read()).body.blockers as { code: string }[]).map((b) => b.code);

    // BeautyBOX still owes the shop money.
    const owed = await s.entry(1_800n);
    expect(await codes()).toEqual(["BALANCE_OWED_TO_SHOP"]);
    const refused = await s.start();
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(refused.body.message).toContain("You cannot apply for a new shop yet.");
    expect(refused.body.message).toContain("1,800");

    // The shop owes BeautyBOX money.
    await s.entry(-2_000n);
    expect(await codes()).toEqual(["BALANCE_BELOW_ZERO"]);
    expect((await s.start()).status).toBe(409);

    // Settled, but a payout is still on its way.
    await s.entry(200n);
    expect(await codes()).toEqual([]);
    const staff = await staffIdentity("FINANCE");
    const payout = await db().vendorPayout.create({
      data: { sellerId: s.sellerId, state: "PROCESSING", amountRwf: 1_800n, destinationVersion: 1, destinationMasked: "••••9012", destinationSnapshotEncrypted: encryptField("synthetic"), createdByStaffId: staff.staffId },
    });
    expect(await codes()).toEqual(["PAYOUT_IN_PROGRESS"]);
    expect((await s.start()).status).toBe(409);
    await db().vendorPayout.update({ where: { id: payout.id }, data: { state: "PAID", resolvedAt: now() } });
    expect(await codes()).toEqual([]);

    // BeautyBOX is not taking applications: said first, and refused as sign-up is.
    await applications(false);
    expect(await codes()).toEqual(["APPLICATIONS_CLOSED"]);
    const closed = await s.start();
    expect(closed.status).toBe(403);

    // Nothing was started by any refusal.
    expect(owed.sellerId).toBe(s.sellerId);
    expect((await s.member()).supersededAt).toBeNull();
    expect(await shops()).toBe(1);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_OWNER_STARTED_NEW_SHOP" } })).toBe(0);
  });
});

describe("starting the new application", () => {
  it("makes a draft shop for the same sign-in, keeps the closed shop as it was, and audits both", async () => {
    const s = await closedShop();
    await db().sellerMembership.update({ where: { id: s.membershipId }, data: { signupMethod: "PASSWORD" } });
    const before = await db().seller.findUniqueOrThrow({ where: { id: s.sellerId } });
    const old = await s.member();
    const enrolment = await db().vendorPushEnrollment.create({
      data: { sellerId: s.sellerId, membershipId: s.membershipId, deviceHash: hashToken("vendor-push:test"), subscription: encryptField("{}") },
    });

    const started = await s.start();
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(Object.keys(started.body)).toEqual(["sellerId"]);
    const newId = started.body.sellerId as string;
    expect(newId).not.toBe(s.sellerId);

    // The new shop is an application with nothing carried over but the sign-in.
    const created = await db().seller.findUniqueOrThrow({ where: { id: newId } });
    expect(created).toMatchObject({
      type: "THIRD_PARTY", status: "DRAFT", name: old.displayName, contactEmail: old.email, slug: null,
      payoutMethod: null, payoutDestinationMasked: null, visibleToShoppers: false,
    });
    const current = await s.current();
    expect(current).toMatchObject({
      sellerId: newId, authUserId: s.authUserId, email: old.email, displayName: old.displayName, role: "OWNER", isActive: true,
      signupMethod: "PASSWORD", mfaState: old.mfaState, credentialEpoch: old.credentialEpoch,
    });
    expect(current.id).not.toBe(old.id);

    // The closed shop: still closed, not a field changed; its owner's membership is kept and marked superseded.
    expect(await db().seller.findUniqueOrThrow({ where: { id: s.sellerId } })).toEqual(before);
    const superseded = await s.member();
    expect(superseded.supersededAt).not.toBeNull();
    expect(superseded).toMatchObject({ sellerId: s.sellerId, role: "OWNER", isActive: true, version: old.version + 1 });
    // The closed shop's browser alerts are ended.
    expect(await db().vendorPushEnrollment.findUniqueOrThrow({ where: { id: enrolment.id } })).toMatchObject({ subscription: null, revokedAt: superseded.supersededAt });

    // The sign-in now opens the application, and no longer the closed shop's area.
    const ctx = await s.context();
    expect(ctx).toMatchObject({ sellerId: newId, sellerStatus: "DRAFT", membershipId: current.id });
    expect((await resolveVendor(auth(s.session), { allowClosed: true })).kind).toBe("FORBIDDEN");

    const signup = await db().auditEvent.findMany({ where: { entityId: newId, action: "VENDOR_SIGNUP" } });
    expect(signup).toHaveLength(1);
    expect(signup[0]).toMatchObject({ actorType: "VENDOR", actorId: current.id, afterSummary: { status: "DRAFT", type: "THIRD_PARTY", earlierSellerId: s.sellerId } });
    const left = await db().auditEvent.findMany({ where: { entityId: s.sellerId, action: "VENDOR_OWNER_STARTED_NEW_SHOP" } });
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ actorType: "VENDOR", actorId: old.id, afterSummary: { newSellerId: newId, membershipSupersededAt: superseded.supersededAt!.toISOString() } });
  });

  it("a Google sign-in stays a Google sign-in", async () => {
    const s = await closedShop();
    const ctx = await s.context();
    await db().sellerMembership.update({ where: { id: s.membershipId }, data: { signupMethod: "GOOGLE" } });
    const { sellerId } = await startNewShop(ctx, { closedSellerId: s.sellerId }, key(), null);
    expect((await s.current()).signupMethod).toBe("GOOGLE");
    const signup = await db().auditEvent.findFirstOrThrow({ where: { entityId: sellerId, action: "VENDOR_SIGNUP" } });
    expect(signup.afterSummary).toMatchObject({ earlierSellerId: s.sellerId, signupMethod: "GOOGLE" });
  });

  it("answers a repeated request with the same shop, also from the new session, and never opens a second one", async () => {
    const s = await closedShop();
    const token = tokenKey();
    const first = await s.start(token);
    expect(first.status).toBe(201);
    // The session is the new shop's by now: the repeated request still gets its answer.
    const again = await s.start(token);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await shops()).toBe(2);
    // The same key for another shop is a different request.
    expect((await s.start(token, randomUUID())).status).toBe(409);
    // A new request from the new session names a shop that is no longer the session's.
    const stale = await s.start();
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "ACCOUNT_CHANGED" });
    expect(await shops()).toBe(2);
    expect(await db().sellerMembership.count({ where: { authUserId: s.authUserId } })).toBe(2);
  });

  it("two requests at once open one application", async () => {
    const s = await closedShop();
    const results = await Promise.all([s.start(), s.start()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 403]);
    expect(await shops()).toBe(2);
    expect(await db().sellerMembership.count({ where: { authUserId: s.authUserId, supersededAt: null } })).toBe(1);
  });

  it("the database refuses a second current membership for one sign-in, and allows any number of superseded ones", async () => {
    const s = await closedShop();
    const other = await approvedVendor();
    const row = { authUserId: s.authUserId, displayName: "Twice", email: "twice@example.test", sellerId: other.sellerId };
    await expect(db().sellerMembership.create({ data: row })).rejects.toMatchObject({ code: "P2002" });
    await db().sellerMembership.create({ data: { ...row, supersededAt: now() } });
    expect(await db().sellerMembership.count({ where: { authUserId: s.authUserId } })).toBe(2);
  });

  it("refuses a sign-in that may not hold a shop, or that changed since the page was read", async () => {
    const start = (ctx: VendorContext, sellerId: string) => startNewShop(ctx, { closedSellerId: sellerId }, key(), null);

    // A staff member has the same e-mail address.
    const a = await closedShop();
    const ctxA = await a.context();
    await db().staffMember.create({ data: { authUserId: randomUUID(), email: ctxA.email.toUpperCase(), displayName: "Staff", role: "SUPPORT" } });
    await expect(start(ctxA, a.sellerId)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED", message: "This account cannot be registered as a vendor." });

    // Another sign-in has a shop under the same e-mail address.
    const b = await closedShop();
    const ctxB = await b.context();
    const twin = await approvedVendor();
    await db().sellerMembership.update({ where: { id: twin.membershipId }, data: { email: ctxB.email } });
    await expect(start(ctxB, b.sellerId)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });

    // Two-step verification is being reset: the owner recovers first.
    const c = await closedShop();
    const ctxC = await c.context();
    await db().sellerMembership.update({ where: { id: c.membershipId }, data: { mfaState: "RECOVERY_PENDING" } });
    await expect(start(ctxC, c.sellerId)).rejects.toMatchObject({ code: "FORBIDDEN" });

    // The sign-in's credentials were reset after the page was read.
    const d = await closedShop();
    const ctxD = await d.context();
    await db().sellerMembership.update({ where: { id: d.membershipId }, data: { credentialEpoch: { increment: 1 } } });
    await expect(start(ctxD, d.sellerId)).rejects.toMatchObject({ code: "FORBIDDEN" });

    // The shop is no longer closed (it never is opened again; the check is there all the same).
    const e = await closedShop();
    const ctxE = await e.context();
    await db().seller.update({ where: { id: e.sellerId }, data: { status: "SUSPENDED" } });
    await expect(start(ctxE, e.sellerId)).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(await db().sellerMembership.count({ where: { supersededAt: { not: null } } })).toBe(0);
    expect(await db().seller.count({ where: { status: "DRAFT" } })).toBe(0);
  });

  it("counts against the sign-up limit of the sign-in", async () => {
    const s = await closedShop();
    // Five applications in half an hour, each from a shop that was closed again; the sixth has to wait.
    const next = async () => {
      const closedSellerId = (await s.current()).sellerId;
      const started = await s.start(tokenKey(), closedSellerId);
      if (started.status === 201) await db().seller.update({ where: { id: started.body.sellerId }, data: { status: "CLOSED", pauseReason: CLOSED_BY_SHOP_REASON } });
      return started.status;
    };
    for (let i = 0; i < 5; i++) expect(await next()).toBe(201);
    expect(await next()).toBe(429);
    // A request that names another shop is turned away before it is counted, and one that is repeated is answered.
    expect(await shops()).toBe(6);
  });
});

describe("two-step verification moves with the sign-in", () => {
  it("carries the time of a reset to the new membership, so a session from before it is worth nothing for the new shop", async () => {
    const s = await closedShop();
    const admin = await staffIdentity("ADMIN");
    await db().sellerMembership.update({ where: { id: s.membershipId }, data: { credentialEpoch: 2 } });
    await transaction((tx) => recordVendorMfaRevoked(tx, { staffId: admin.staffId, ownerId: s.membershipId, epoch: 2, requestId: "test" }));
    const resetAt = (await mfaRevocationCutoff(db(), s.membershipId, 2))!;
    const staleSession = { "x-test-vendor-auth-at": String(resetAt.getTime() - 60_000) };
    advanceSeconds(3600);

    const started = await s.start();
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const current = await s.current();
    expect(current).toMatchObject({ credentialEpoch: 2, mfaState: "VERIFIED_REQUIRED" });
    expect(await mfaRevocationCutoff(db(), current.id, 2)).toEqual(resetAt);
    const carried = await db().auditEvent.findFirstOrThrow({ where: { entityId: current.id, action: "VENDOR_MFA_REVOKED" } });
    expect(carried.afterSummary).toMatchObject({ credentialEpoch: 2, revokedAt: resetAt.toISOString(), carriedFromMembershipId: s.membershipId });

    expect((await resolveVendor(auth(s.session), { allowDraft: true })).kind).toBe("OK");
    expect((await resolveVendor(auth(s.session, staleSession), { allowDraft: true })).kind).toBe("MFA_REQUIRED");
  });

  it("is reset from the shop the owner signs in for now, never through the closed one", async () => {
    const s = await closedShop();
    const newId = (await s.start()).body.sellerId as string;
    const admin = (await staffIdentity("ADMIN")).authUserId + ":aal2";
    const reset = (sellerId: string) =>
      call(staffMfaReset.POST, "POST", `/staff/vendors/${sellerId}/mfa-reset`, { staff: admin, params: { sellerId }, body: { reason: "Lost authenticator." } });

    const through = await reset(s.sellerId);
    expect(through.status).toBe(409);
    expect(through.body).toMatchObject({ code: "ACTION_NOT_ALLOWED", message: MFA_RESET_MOVED });
    expect(await s.current()).toMatchObject({ mfaState: "VERIFIED_REQUIRED", credentialEpoch: 1 });
    expect((await s.member()).mfaState).toBe("VERIFIED_REQUIRED");

    const direct = await reset(newId);
    expect(direct.status, JSON.stringify(direct.body)).toBe(200);
    expect(await s.current()).toMatchObject({ sellerId: newId, mfaState: "RECOVERY_PENDING", credentialEpoch: 2 });
    // The superseded membership is left alone.
    expect(await s.member()).toMatchObject({ mfaState: "VERIFIED_REQUIRED", credentialEpoch: 1 });
  });
});

describe("the earlier shop's money and statements", () => {
  async function returned() {
    const s = await closedShop();
    // A month of history that nets to nothing, so the shop is settled and has a statement.
    await s.entry(1_800n);
    await s.entry(-1_800n);
    const newId = (await s.start()).body.sellerId as string;
    const month = new Date(now().getTime() - HOUR).toISOString().slice(0, 7);
    return { ...s, newId, month, former: `formerSellerId=${s.sellerId}` };
  }

  it("stay readable with the new sign-in: money, the list of months, one month and its file", async () => {
    const s = await returned();
    const money = await call(moneyRoute.GET, "GET", `/vendor/money?${s.former}`, { vendor: s.session });
    expect(money.status, JSON.stringify(money.body)).toBe(200);
    expect(money.body.balances.totalRwf).toBe(0);
    expect(money.body.recentEntries).toHaveLength(2);

    const months = await call(statementsRoute.GET, "GET", `/vendor/statements?${s.former}`, { vendor: s.session });
    expect(months.status).toBe(200);
    expect(JSON.stringify(months.body)).toContain(s.month);

    const one = await call(statementRoute.GET, "GET", `/vendor/statements/${s.month}?${s.former}`, { vendor: s.session, params: { month: s.month } });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.month).toBe(s.month);
    const file = await call(statementCsvRoute.GET, "GET", `/vendor/statements/${s.month}/csv?${s.former}&expectedSellerId=${s.newId}`, { vendor: s.session, params: { month: s.month } });
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toContain("text/csv");

    // expectedSellerId is the session's shop, never the earlier one.
    expect((await call(moneyRoute.GET, "GET", `/vendor/money?${s.former}&expectedSellerId=${s.sellerId}`, { vendor: s.session })).status).toBe(409);
    expect(await listEarlierShops({ authUserId: s.authUserId })).toMatchObject([{ sellerId: s.sellerId, name: "Closed shop" }]);
    // The page hands over whatever is in the address: an id that only looks like a UUID is "not found", not an error.
    expect(await earlierShopOf({ authUserId: s.authUserId }, s.sellerId)).toEqual({ sellerId: s.sellerId, name: "Closed shop" });
    for (const id of ["-".repeat(36), s.sellerId.replaceAll("-", "0"), "nope", ""]) {
      await expect(earlierShopOf({ authUserId: s.authUserId }, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
  });

  it("open for nobody else, and for no shop that is not an earlier one of this sign-in", async () => {
    const s = await returned();
    const reads = (session: string | undefined, sellerId: string) => Promise.all([
      call(moneyRoute.GET, "GET", `/vendor/money?formerSellerId=${sellerId}`, { vendor: session }),
      call(statementsRoute.GET, "GET", `/vendor/statements?formerSellerId=${sellerId}`, { vendor: session }),
      call(statementRoute.GET, "GET", `/vendor/statements/${s.month}?formerSellerId=${sellerId}`, { vendor: session, params: { month: s.month } }),
      call(statementCsvRoute.GET, "GET", `/vendor/statements/${s.month}/csv?formerSellerId=${sellerId}`, { vendor: session, params: { month: s.month } }),
    ]);
    const statuses = async (session: string | undefined, sellerId: string) => (await reads(session, sellerId)).map((r) => r.status);

    // Another seller, trading or closed, asking for this closed shop.
    const stranger = await approvedVendor();
    expect(await statuses(stranger.session, s.sellerId)).toEqual([404, 404, 404, 404]);
    const closedStranger = await closedShop();
    expect(await statuses(closedStranger.session, s.sellerId)).toEqual([404, 404, 404, 404]);
    // The owner asking for a shop that is not theirs, for one that does not exist, and for the current shop.
    expect(await statuses(s.session, stranger.sellerId)).toEqual([404, 404, 404, 404]);
    expect(await statuses(s.session, closedStranger.sellerId)).toEqual([404, 404, 404, 404]);
    expect(await statuses(s.session, randomUUID())).toEqual([404, 404, 404, 404]);
    expect(await statuses(s.session, s.newId)).toEqual([404, 404, 404, 404]);
    expect(await statuses(s.session, "not-an-id")).toEqual([422, 422, 422, 422]);
    expect(await statuses(undefined, s.sellerId)).toEqual([401, 401, 401, 401]);

    // Without the earlier shop named, an application has no money page: as before.
    expect((await call(moneyRoute.GET, "GET", "/vendor/money", { vendor: s.session })).status).toBe(403);
    // A closed shop whose owner has not applied again is no "earlier shop", for its own owner either.
    expect(await statuses(closedStranger.session, closedStranger.sellerId)).toEqual([404, 404, 404, 404]);
    // An earlier shop that BeautyBOX were ever to stop treating as closed is not readable this way.
    await db().seller.update({ where: { id: s.sellerId }, data: { status: "SUSPENDED" } });
    expect(await statuses(s.session, s.sellerId)).toEqual([404, 404, 404, 404]);
  });

  it("nothing of the earlier shop can be changed: the payout account is the new shop's business now", async () => {
    const s = await returned();
    // The session is an application: the payout-account route is for an approved or closed shop.
    const read = await call(payoutAccountRoute.GET, "GET", "/vendor/payout-account", { vendor: s.session });
    expect(read.status).toBe(403);
    const write = await call(payoutAccountRoute.POST, "POST", "/vendor/payout-account", { vendor: s.session, body: {} });
    expect([403, 422]).toContain(write.status);
    expect(await db().seller.findUniqueOrThrow({ where: { id: s.sellerId } })).toMatchObject({ status: "CLOSED", payoutMethod: null });
  });

  it("a request that was on its way when the owner applied changes nothing: its code is spent and its session is the old one", async () => {
    const s = await closedShop();
    // Another tab of the closed shop asked for a code for a new payout account, and holds a session of that shop.
    const stale = await s.context();
    const edit = { expectedVersion: (await db().seller.findUniqueOrThrow({ where: { id: s.sellerId } })).version, payout: { method: "MTN_MOMO_RWA" as const, destination: "0788 123 457", accountHolderName: "Test Owner" } };
    const { challengeId } = await issuePayoutDestinationStepUp(stale, edit);
    const { code } = await vendorCode(challengeId);
    expect((await s.start()).status).toBe(201);

    expect((await db().stepUpChallenge.findUniqueOrThrow({ where: { id: challengeId } })).consumedAt).not.toBeNull();
    await expect(updateVendorPayoutDestination(stale, { ...edit, challengeId, otp: code }, key(), null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    // And the old session gets no new code for the closed shop.
    await expect(issuePayoutDestinationStepUp(stale, edit)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await db().stepUpChallenge.count({ where: { sellerId: s.sellerId } })).toBe(1);
    expect(await db().seller.findUniqueOrThrow({ where: { id: s.sellerId } })).toMatchObject({ status: "CLOSED", payoutMethod: null, version: edit.expectedVersion });
  });
});

describe("what BeautyBOX staff see", () => {
  it("the application names the earlier shops and how each closed; the closed shop names the later one", async () => {
    const admin = await staffIdentity("ADMIN");
    const byStaff = "Closed by BeautyBOX (Fraud): Synthetic reason";
    const s = await closedShop(byStaff);
    // BeautyBOX closed it, so BeautyBOX agrees before its owner applies (DR-224).
    await db().seller.update({ where: { id: s.sellerId }, data: { newShopAllowedAt: now() } });
    const secondId = (await s.start()).body.sellerId as string;

    const first = await getStaffVendorDetail(admin, s.sellerId);
    expect(first.earlierShops).toEqual([]);
    expect(first.laterShop).toEqual({ sellerId: secondId, name: "Test owner", status: "DRAFT" });
    const second = await getStaffVendorDetail(admin, secondId);
    expect(second.laterShop).toBeNull();
    expect(second.earlierShops).toEqual([
      { sellerId: s.sellerId, name: "Closed shop", closedByShop: false, closeReason: byStaff, until: (await s.member()).supersededAt!.toISOString() },
    ]);

    // The second shop trades, closes, and the owner applies a third time: both earlier shops, the latest first.
    await db().seller.update({ where: { id: secondId }, data: { status: "CLOSED", pauseReason: CLOSED_BY_SHOP_REASON, name: "Second shop" } });
    advanceSeconds(60);
    const again = await call(newShopRoute.POST, "POST", "/vendor/new-shop", { vendor: s.session, body: { closedSellerId: secondId } });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    const thirdId = again.body.sellerId as string;
    const third = await getStaffVendorDetail(admin, thirdId);
    expect(third.earlierShops.map((shop) => [shop.sellerId, shop.closedByShop])).toEqual([[secondId, true], [s.sellerId, false]]);
    // Earlier means earlier: the first shop had none before it, the second had the first; both name the shop the owner has now.
    const firstNow = await getStaffVendorDetail(admin, s.sellerId);
    expect(firstNow.earlierShops).toEqual([]);
    expect(firstNow.laterShop).toMatchObject({ sellerId: thirdId });
    const secondNow = await getStaffVendorDetail(admin, secondId);
    expect(secondNow.earlierShops.map((shop) => shop.sellerId)).toEqual([s.sellerId]);
    expect(secondNow.laterShop).toMatchObject({ sellerId: thirdId });
    expect((await listEarlierShops({ authUserId: s.authUserId })).map((shop) => shop.sellerId)).toEqual([secondId, s.sellerId]);
    expect(await db().sellerMembership.count({ where: { authUserId: s.authUserId, supersededAt: null } })).toBe(1);

    // A first application has neither.
    const fresh = await approvedVendor();
    expect(await getStaffVendorDetail(admin, fresh.sellerId)).toMatchObject({ earlierShops: [], laterShop: null });
  });
});

// DR-224: the owner of a shop BeautyBOX closed applies again only when BeautyBOX has agreed to it (Seller Agreement
// 11.4). An administrator records the agreement on the closed shop and can take it back until the owner has applied.
// The same holds for an owner who closed the shop while BeautyBOX's notice to close it was in force.
// Migration 20261231100000_phase2_new_shop_consent.
describe("a shop BeautyBOX closed", () => {
  /** A shop an administrator closed at once, with what the tests do as its owner and as staff. */
  async function closedByBeautybox() {
    const vendor = await approvedVendor();
    const admin = await staffIdentity("ADMIN");
    const seller = () => db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
    await closeShopByStaff(
      admin, vendor.sellerId,
      { expectedVersion: (await seller()).version, basis: "FRAUD", reason: "Synthetic reason for the test.", confirm: "CLOSE" }, key(), null,
    );
    const blockers = async () => (await call(newShopRoute.GET, "GET", "/vendor/new-shop", { vendor: vendor.session })).body.blockers as { code: string; message: string }[];
    const codes = async () => (await blockers()).map((b) => b.code);
    const start = () => call(newShopRoute.POST, "POST", "/vendor/new-shop", { vendor: vendor.session, body: { closedSellerId: vendor.sellerId } });
    const consent = async (action: string, over: { staff?: string | null; version?: number; reason?: string; token?: string; sellerId?: string } = {}) => {
      const sellerId = over.sellerId ?? vendor.sellerId;
      return call(consentRoute.POST, "POST", `/staff/vendors/${sellerId}/new-shop-consent`, {
        ...(over.staff === null ? {} : { staff: over.staff ?? `${admin.authUserId}:aal2` }), key: over.token ?? tokenKey(), params: { sellerId },
        body: { expectedVersion: over.version ?? (await db().seller.findUniqueOrThrow({ where: { id: sellerId } })).version, action, reason: over.reason ?? "The owner settled the complaint." },
      });
    };
    const audits = (action: string) => db().auditEvent.findMany({ where: { entityId: vendor.sellerId, action } });
    const notices = (eventType: string) => db().vendorNotification.count({ where: { sellerId: vendor.sellerId, eventType } });
    return { ...vendor, admin, seller, blockers, codes, start, consent, audits, notices };
  }

  it("its owner cannot apply until BeautyBOX has agreed, and is told to contact BeautyBOX", async () => {
    const s = await closedByBeautybox();
    const [first, ...rest] = await s.blockers();
    expect(first!.code).toBe("NEEDS_BEAUTYBOX_AGREEMENT");
    expect(first!.message).toBe("BeautyBOX closed this shop. You can apply for a new shop only after BeautyBOX has agreed to it (Seller Agreement, section 11.4). Contact BeautyBOX support.");
    expect(rest).toEqual([]);
    const refused = await s.start();
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: "FORBIDDEN" });
    expect(refused.body.message).toContain("BeautyBOX closed this shop.");

    // It is said before anything else that stands in the way.
    await applications(false);
    expect(await s.codes()).toEqual(["NEEDS_BEAUTYBOX_AGREEMENT", "APPLICATIONS_CLOSED"]);
    await applications(true);

    expect(await shops()).toBe(1);
    expect(await db().sellerMembership.count({ where: { supersededAt: { not: null } } })).toBe(0);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_OWNER_STARTED_NEW_SHOP" } })).toBe(0);
    // The staff page says that the agreement is missing; for a shop its owner closed there is nothing to say.
    expect((await getStaffVendorDetail(s.admin, s.sellerId)).newShopConsent).toEqual({ allowedAt: null, ownerClosedUnderNoticeAt: null });
    const own = await closedShop();
    expect((await getStaffVendorDetail(s.admin, own.sellerId)).newShopConsent).toBeNull();
    expect((await getStaffVendorDetail(s.admin, (await approvedVendor()).sellerId)).newShopConsent).toBeNull();
  });

  it("an administrator agrees, the owner is told and can apply; the agreement can be taken back until then", async () => {
    const s = await closedByBeautybox();
    const before = await s.seller();
    const token = tokenKey();
    const agreed = await s.consent("ALLOW", { token });
    expect(agreed.status, JSON.stringify(agreed.body)).toBe(200);
    const after = await s.seller();
    expect(after.newShopAllowedAt).not.toBeNull();
    expect(after.version).toBe(before.version + 1);
    expect(after.status).toBe("CLOSED");
    expect(agreed.body.newShopConsent).toEqual({ allowedAt: after.newShopAllowedAt!.toISOString(), ownerClosedUnderNoticeAt: null });
    const [event] = await s.audits("VENDOR_NEW_SHOP_ALLOWED");
    expect(event).toMatchObject({ actorType: "STAFF", actorId: s.admin.staffId, reason: "The owner settled the complaint." });
    expect(event!.afterSummary).toMatchObject({ newShopAllowedAt: after.newShopAllowedAt!.toISOString(), version: after.version, noticesQueued: 1, sellerEmailOff: false });
    expect(await s.notices("VENDOR_NEW_SHOP_ALLOWED")).toBe(1);
    // The reason is for the shop's history, not for the e-mail.
    expect(JSON.stringify(await db().vendorNotification.findMany({ where: { sellerId: s.sellerId } }))).not.toContain("settled the complaint");

    // The same request again changes nothing more.
    expect((await s.consent("ALLOW", { token, version: before.version })).status).toBe(200);
    expect((await s.seller()).version).toBe(after.version);
    expect(await s.audits("VENDOR_NEW_SHOP_ALLOWED")).toHaveLength(1);
    expect(await s.notices("VENDOR_NEW_SHOP_ALLOWED")).toBe(1);

    expect(await s.codes()).toEqual([]);

    // Taken back: the owner is told, and is refused again.
    advanceSeconds(60);
    const back = await s.consent("WITHDRAW", { reason: "Agreed by mistake." });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.newShopConsent).toEqual({ allowedAt: null, ownerClosedUnderNoticeAt: null });
    expect((await s.seller()).newShopAllowedAt).toBeNull();
    expect(await s.audits("VENDOR_NEW_SHOP_CONSENT_WITHDRAWN")).toHaveLength(1);
    expect(await s.notices("VENDOR_NEW_SHOP_CONSENT_WITHDRAWN")).toBe(1);
    expect(await s.codes()).toEqual(["NEEDS_BEAUTYBOX_AGREEMENT"]);
    expect((await s.start()).status).toBe(403);

    // Agreed again, and the owner applies: a draft application like any other, which names the closed shop to its reviewer.
    expect((await s.consent("ALLOW")).status).toBe(200);
    const started = await s.start();
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const reviewed = await getStaffVendorDetail(s.admin, started.body.sellerId as string);
    expect(reviewed.status).toBe("DRAFT");
    expect(reviewed.newShopConsent).toBeNull();
    expect(reviewed.earlierShops).toMatchObject([{ sellerId: s.sellerId, closedByShop: false }]);
    expect(reviewed.earlierShops[0]!.closeReason).toContain("Closed by BeautyBOX");

    // After that nothing about the agreement can be changed.
    for (const action of ["ALLOW", "WITHDRAW"]) {
      const late = await s.consent(action);
      expect(late.status).toBe(409);
      expect(late.body.message).toBe("The owner has already applied with a new shop.");
    }
    expect((await s.seller()).newShopAllowedAt).not.toBeNull();
  });

  it("only an administrator, only for a shop BeautyBOX closed, and only on the page as it was read", async () => {
    const s = await closedByBeautybox();
    expect((await s.consent("ALLOW", { staff: null })).status).toBe(401);
    for (const role of ["OPERATIONS", "FINANCE", "SUPPORT"] as const) {
      const other = await staffIdentity(role);
      expect((await s.consent("ALLOW", { staff: `${other.authUserId}:aal2` })).status, role).toBe(403);
    }
    // Asked for with a reason, a known action and the version that was read.
    expect((await s.consent("ALLOW", { reason: "  " })).status).toBe(422);
    expect((await s.consent("APPROVE")).status).toBe(422);
    const stale = await s.consent("ALLOW", { version: (await s.seller()).version - 1 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "VERSION_CONFLICT" });
    // Nothing to take back yet, and nothing to agree to twice.
    expect((await s.consent("WITHDRAW")).body.message).toBe("BeautyBOX has not given its consent for the owner of this shop to apply again.");
    expect((await s.consent("ALLOW")).status).toBe(200);
    const twice = await s.consent("ALLOW");
    expect(twice.status).toBe(409);
    expect(twice.body.message).toContain("BeautyBOX already gave its consent on ");

    // The owner of a shop that closed it themselves needs no agreement, and a shop that is trading has no closed shop to leave.
    const own = await closedShop();
    const ownRefused = await s.consent("ALLOW", { sellerId: own.sellerId });
    expect(ownRefused.status).toBe(409);
    expect(ownRefused.body.message).toBe("The owner closed this shop themselves, and can apply for a new shop without BeautyBOX's consent.");
    expect((await own.read()).body.blockers).toEqual([]);
    const open = await approvedVendor();
    const openRefused = await s.consent("ALLOW", { sellerId: open.sellerId });
    expect(openRefused.status).toBe(409);
    expect(openRefused.body.message).toBe("This shop is not closed. Only the owner of a closed shop applies for a new shop.");
    expect((await s.consent("ALLOW", { sellerId: randomUUID(), version: 1 })).status).toBe(404);
    expect(await db().seller.count({ where: { newShopAllowedAt: { not: null } } })).toBe(1);

    // The database keeps the date to closed shops.
    await expect(db().seller.update({ where: { id: open.sellerId }, data: { newShopAllowedAt: now() } })).rejects.toThrow(/sellers_new_shop_allowed_check/);
  });

  it("the agreement is recorded when seller e-mail is off; nothing is queued, and the audit says nobody was e-mailed", async () => {
    const s = await closedByBeautybox();
    const queuedBefore = await db().vendorNotification.count({ where: { sellerId: s.sellerId } });
    setAdaptersForTests({ email: new DisabledEmailAdapter(), authAdmin: new FakeAuthAdminAdapter() });
    expect((await s.consent("ALLOW")).status).toBe(200);
    expect((await s.seller()).newShopAllowedAt).not.toBeNull();
    expect(await s.codes()).toEqual([]);
    expect(await db().vendorNotification.count({ where: { sellerId: s.sellerId } })).toBe(queuedBefore);
    expect(await s.notices("VENDOR_NEW_SHOP_ALLOWED")).toBe(0);
    const [event] = await s.audits("VENDOR_NEW_SHOP_ALLOWED");
    expect(event!.afterSummary).toMatchObject({ noticesQueued: 0, sellerEmailOff: true });
    expect((await s.consent("WITHDRAW")).status).toBe(200);
    expect(await s.notices("VENDOR_NEW_SHOP_CONSENT_WITHDRAWN")).toBe(0);
    expect((await s.audits("VENDOR_NEW_SHOP_CONSENT_WITHDRAWN"))[0]!.afterSummary).toMatchObject({ noticesQueued: 0, sellerEmailOff: true });
  });

  it("an owner who closes the shop while BeautyBOX's notice is in force needs the agreement too", async () => {
    // The real path: an administrator gives notice, and the owner closes the shop with a code before the period ends.
    const vendor = await approvedVendor();
    const admin = await staffIdentity("ADMIN");
    const seller = () => db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
    await setStaffCloseNotice(admin, vendor.sellerId, { expectedVersion: (await seller()).version, action: "GIVE", reason: "Synthetic reason for the test." }, key(), null);
    const given = (await seller()).closeNoticeGivenAt;
    expect(given).toBeInstanceOf(Date);
    const ctx = await requireEligibleVendorContext(auth(vendor.session), {});
    const version = (await seller()).version;
    const issued = await issueCloseShopStepUp(ctx, { expectedVersion: version });
    const { code } = await vendorCode(issued.challengeId);
    await closeVendorShop(ctx, { expectedVersion: version, confirm: "CLOSE", stepUp: { challengeId: issued.challengeId, code } }, key(), null);
    // The owner closed it, and the notice is still on the closed shop.
    expect(await seller()).toMatchObject({ status: "CLOSED", pauseReason: CLOSED_BY_SHOP_REASON, closeNoticeGivenAt: given });

    const read = async () => (await call(newShopRoute.GET, "GET", "/vendor/new-shop", { vendor: vendor.session })).body.blockers as { code: string; message: string }[];
    const start = () => call(newShopRoute.POST, "POST", "/vendor/new-shop", { vendor: vendor.session, body: { closedSellerId: vendor.sellerId } });
    const consent = async (action: string) => call(consentRoute.POST, "POST", `/staff/vendors/${vendor.sellerId}/new-shop-consent`, {
      staff: `${admin.authUserId}:aal2`, key: tokenKey(), params: { sellerId: vendor.sellerId },
      body: { expectedVersion: (await seller()).version, action, reason: "The owner settled the complaint." },
    });
    expect((await read()).filter((b) => b.code === "NEEDS_BEAUTYBOX_AGREEMENT")).toEqual([{
      code: "NEEDS_BEAUTYBOX_AGREEMENT",
      message: "BeautyBOX had given notice that it would close this shop when you closed it. You can apply for a new shop only after BeautyBOX has agreed to it (Seller Agreement, section 11.4). Contact BeautyBOX support.",
    }]);
    expect((await read())[0]!.code).toBe("NEEDS_BEAUTYBOX_AGREEMENT");
    expect((await start()).status).toBe(403);
    expect((await getStaffVendorDetail(admin, vendor.sellerId)).newShopConsent).toEqual({ allowedAt: null, ownerClosedUnderNoticeAt: given!.toISOString() });

    // BeautyBOX agrees: the missing agreement no longer stands in the way, and the reviewer of the new application is
    // told that BeautyBOX was about to close the earlier shop.
    expect((await consent("ALLOW")).status).toBe(200);
    expect(await read()).toEqual([]);
    const started = await start();
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const [earlier] = (await getStaffVendorDetail(admin, started.body.sellerId as string)).earlierShops;
    expect(earlier).toMatchObject({ sellerId: vendor.sellerId, closedByShop: true });
    expect(earlier!.closeReason).toBe("Closed by the owner while BeautyBOX's notice to close the shop was in force");
  });

  it("a notice BeautyBOX withdrew before the owner closed counts for nothing, and agreeing leaves the other conditions standing", async () => {
    // Withdrawn notice: the owner closed a shop that BeautyBOX was no longer closing.
    const free = await closedShop();
    expect((await db().seller.findUniqueOrThrow({ where: { id: free.sellerId } })).closeNoticeGivenAt).toBeNull();
    expect((await free.read()).body.blockers).toEqual([]);
    // With the notice still on the shop, the same shop needs the agreement.
    await db().seller.update({ where: { id: free.sellerId }, data: { closeNoticeGivenAt: new Date(now().getTime() - HOUR) } });
    expect(((await free.read()).body.blockers as { code: string }[]).map((b) => b.code)).toEqual(["NEEDS_BEAUTYBOX_AGREEMENT"]);

    // BeautyBOX agrees while the closed shop is still owed money: the owner is still held back, by that alone.
    const s = await closedByBeautybox();
    await db().vendorLedgerEntry.create({
      data: { sellerId: s.sellerId, type: "MANUAL_ADJUSTMENT", amountRwf: 1_800n, availableAt: new Date(now().getTime() - HOUR), createdAt: new Date(now().getTime() - HOUR), dedupeKey: `adjustment:${randomUUID()}`, note: "Test entry" },
    });
    expect(await s.codes()).toEqual(["NEEDS_BEAUTYBOX_AGREEMENT", "BALANCE_OWED_TO_SHOP"]);
    expect((await s.consent("ALLOW")).status).toBe(200);
    expect(await s.codes()).toEqual(["BALANCE_OWED_TO_SHOP"]);
    const held = await s.start();
    expect(held.status).toBe(409);
    expect(held.body).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });

  it("the owner's application and an administrator's withdrawal at the same moment end one way or the other, never both", async () => {
    const s = await closedByBeautybox();
    expect((await s.consent("ALLOW")).status).toBe(200);
    const [started, withdrawn] = await Promise.all([s.start(), s.consent("WITHDRAW")]);
    const applied = await db().sellerMembership.count({ where: { sellerId: s.sellerId, supersededAt: { not: null } } });
    const consentNow = (await s.seller()).newShopAllowedAt;
    if (started.status === 201) {
      // The owner was first: the consent stands, and the withdrawal is refused or stale.
      expect(applied).toBe(1);
      expect(withdrawn.status, JSON.stringify(withdrawn.body)).toBe(409);
      expect(consentNow).not.toBeNull();
    } else {
      // The administrator was first: the owner is refused and nothing was started.
      expect(started.status, JSON.stringify(started.body)).toBe(403);
      expect(withdrawn.status, JSON.stringify(withdrawn.body)).toBe(200);
      expect(applied).toBe(0);
      expect(consentNow).toBeNull();
      expect(await shops()).toBe(1);
    }
  });
});
