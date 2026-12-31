import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeAuthAdminAdapter } from "@/adapters/auth/admin";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import * as staffSettings from "@/app/api/v1/staff/settings/route";
import * as staffMfaReset from "@/app/api/v1/staff/vendors/[sellerId]/mfa-reset/route";
import * as moneyRoute from "@/app/api/v1/vendor/money/route";
import * as newShopRoute from "@/app/api/v1/vendor/new-shop/route";
import * as payoutAccountRoute from "@/app/api/v1/vendor/payout-account/route";
import * as statementCsvRoute from "@/app/api/v1/vendor/statements/[month]/csv/route";
import * as statementRoute from "@/app/api/v1/vendor/statements/[month]/route";
import * as statementsRoute from "@/app/api/v1/vendor/statements/route";
import { issuePayoutDestinationStepUp, updateVendorPayoutDestination } from "@/modules/payouts/destination";
import { now } from "@/modules/shared/clock";
import { getStaffVendorDetail } from "@/modules/staff/vendors";
import { CLOSED_BY_SHOP_REASON } from "@/modules/vendors/close-shop";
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
