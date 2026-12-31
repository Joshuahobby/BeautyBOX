import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import * as payoutAccountRoute from "@/app/api/v1/vendor/payout-account/route";
import * as stepUpRoute from "@/app/api/v1/vendor/step-up/route";
import { getVendorPayoutAccount, issuePayoutDestinationStepUp, verifyPayoutDestination } from "@/modules/payouts/destination";
import { DESTINATION_COOLDOWN_MS, reservePayout } from "@/modules/payouts/payouts";
import { now } from "@/modules/shared/clock";
import { requireEligibleVendorContext, type VendorContext } from "@/modules/vendors/identity";
import { db } from "@/server/db";
import { advanceSeconds, key, resetDatabase, seedShop } from "./harness";
import { approvedVendor, call, staffIdentity, tokenKey, vendorCode } from "./vendor-helpers";

// DR-222: the owner of an approved shop, or of a closed one, changes the payout account with an e-mailed code. Before
// this no shop could change it after the application, and a closed shop BeautyBOX still owed money could never be paid
// when it had no account Finance had checked. Payouts then wait 24 hours and for Finance to check the new account.

const CONTACT = "contact@example.test";
const HOUR = 3_600_000;
const EVENT = "VENDOR_PAYOUT_DESTINATION_CHANGED";
type Payout = { method: "MTN_MOMO_RWA" | "AIRTEL_RWA" | "BANK_TRANSFER"; destination: string; accountHolderName: string };
const MOMO: Payout = { method: "MTN_MOMO_RWA", destination: "0788 123 457", accountHolderName: "Test Owner" };
const bank = (): Payout => ({
  method: "BANK_TRANSFER",
  destination: randomUUID().replaceAll("-", "").replace(/\d/g, (digit) => String.fromCharCode(71 + Number(digit))).slice(0, 12) + "9012",
  accountHolderName: "Synthetic shop",
});

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
});

async function shop(status: "APPROVED" | "CLOSED" | "DRAFT" | "SUSPENDED" = "APPROVED") {
  const vendor = await approvedVendor();
  await db().seller.update({ where: { id: vendor.sellerId }, data: { contactEmail: CONTACT, ...(status === "APPROVED" ? {} : { status, visibleToShoppers: false }) } });
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId: vendor.sellerId } });
  const seller = () => db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
  const context = (): Promise<VendorContext> =>
    requireEligibleVendorContext({ cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": vendor.session }) }, { allowClosed: true, allowDraft: true });
  const read = () => call(payoutAccountRoute.GET, "GET", "/vendor/payout-account", { vendor: vendor.session });
  /** Asks for a code over HTTP, a minute after the last one. */
  const ask = async (payout: Payout, over: { version?: number; action?: string } = {}) => {
    advanceSeconds(61);
    return call(stepUpRoute.POST, "POST", "/vendor/step-up", {
      vendor: vendor.session,
      body: { action: over.action ?? "VENDOR_PAYOUT_DESTINATION", expectedSellerId: vendor.sellerId, expectedVersion: over.version ?? (await seller()).version, payout },
    });
  };
  const save = (body: unknown, token = tokenKey()) => call(payoutAccountRoute.POST, "POST", "/vendor/payout-account", { vendor: vendor.session, key: token, body });
  /** The whole change: a code for exactly this account, then the save. */
  const change = async (payout: Payout, token = tokenKey()) => {
    const expectedVersion = (await seller()).version;
    const asked = await ask(payout);
    expect(asked.status).toBe(200);
    const challengeId = asked.body.challengeId as string;
    const body = { expectedSellerId: vendor.sellerId, expectedVersion, payout, stepUp: { challengeId, code: (await vendorCode(challengeId)).code } };
    return { body, token, asked, response: await save(body, token) };
  };
  const notices = () => db().vendorNotification.findMany({ where: { sellerId: vendor.sellerId, eventType: EVENT } });
  return { vendor, member, seller, context, read, ask, save, change, notices };
}

describe("an approved shop", () => {
  it("reads its payout account masked, and changes it with a code for exactly that account", async () => {
    const s = await shop();
    const empty = await s.read();
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ version: (await s.seller()).version, shopStatus: "APPROVED", account: null, payoutsWaitUntil: null });

    const before = await s.seller();
    const payout = bank();
    const { asked, response, body } = await s.change(payout);
    // The code is e-mailed and never returned; neither is anything the server keeps for itself.
    expect(Object.keys(asked.body).sort()).toEqual(["challengeId", "expiresAt"]);
    expect(response.status).toBe(200);
    const after = await s.seller();
    expect(after).toMatchObject({ version: before.version + 1, payoutMethod: "BANK_TRANSFER", payoutAccountHolderName: "Synthetic shop", payoutDestinationVerifiedAt: null });
    expect(after.payoutDestinationVersion).toBe(before.payoutDestinationVersion + 1);
    expect(response.body).toEqual({
      version: after.version, shopStatus: "APPROVED",
      account: { method: "BANK_TRANSFER", destinationMasked: "••••9012", accountHolderName: "Synthetic shop", verifiedAt: null, updatedAt: after.payoutAccountUpdatedAt!.toISOString() },
      payoutsWaitUntil: new Date(after.payoutAccountUpdatedAt!.getTime() + DESTINATION_COOLDOWN_MS).toISOString(),
    });
    // The full number is in no response and no audit record.
    expect(JSON.stringify([response.body, (await s.read()).body])).not.toContain(payout.destination);
    const events = await db().auditEvent.findMany({ where: { entityId: s.vendor.sellerId, action: "PAYOUT_DESTINATION_CHANGED" } });
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(payout.destination);
    // The owner and the shop's contact address are told.
    expect((await s.notices()).map((n) => n.recipientEmail).sort()).toEqual([s.member.email, CONTACT].sort());

    // The spent code opens nothing else: a new request with it is refused and changes nothing.
    const spent = await s.save(body);
    expect(spent.status).toBe(401);
    expect((await s.seller()).version).toBe(after.version);
    expect(await s.notices()).toHaveLength(2);
  });

  it("answers a repeated request the same way without spending the code twice", async () => {
    const s = await shop();
    const token = tokenKey();
    const { body, response } = await s.change(bank(), token);
    const version = (await s.seller()).version;
    const again = await s.save(body, token);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(response.body);
    expect((await s.seller()).version).toBe(version);
    expect(await s.notices()).toHaveLength(2);
  });

  it("refuses a wrong code, a code for another account and a shop that changed since the page was read", async () => {
    const s = await shop();
    const payout = bank();
    const version = (await s.seller()).version;
    const asked = await s.ask(payout);
    const challengeId = asked.body.challengeId as string;
    const { code } = await vendorCode(challengeId);
    const body = { expectedSellerId: s.vendor.sellerId, expectedVersion: version, payout, stepUp: { challengeId, code } };
    expect((await s.save({ ...body, stepUp: { challengeId, code: code === "000000" ? "111111" : "000000" } })).status).toBe(401);
    expect((await s.save({ ...body, payout: bank() })).status).toBe(401);
    expect((await s.save({ ...body, payout: { ...payout, accountHolderName: "Somebody else" } })).status).toBe(401);
    expect((await s.save({ ...body, expectedSellerId: randomUUID() })).status).toBe(409);
    expect((await s.save({ ...body, extra: true })).status).toBe(422);
    expect((await s.save({ ...body, payout: { ...payout, destination: "12" } })).status).toBe(422);
    expect(await s.seller()).toMatchObject({ version, payoutMethod: null });

    // No code is sent for a version the shop is no longer at.
    const stale = await s.ask(payout, { version: version + 3 });
    expect(stale.status).toBe(409);
    expect(await db().stepUpChallenge.count({ where: { sellerId: s.vendor.sellerId } })).toBe(1);
    // The right code still works.
    expect((await s.save(body)).status).toBe(200);
  });

  it("changes nothing and tells nobody when the same account is saved again", async () => {
    const s = await shop();
    await s.change(MOMO);
    const before = await s.seller();
    expect(before.payoutDestinationMasked).toBe("+250 7•• ••• 457");
    const { response } = await s.change({ ...MOMO, destination: "+250788123457" });
    expect(response.status).toBe(200);
    const after = await s.seller();
    expect(after).toMatchObject({ version: before.version, payoutDestinationVersion: before.payoutDestinationVersion });
    expect(after.payoutAccountUpdatedAt).toEqual(before.payoutAccountUpdatedAt);
    expect(await s.notices()).toHaveLength(2);
  });

  it("says until when payouts wait, and stops saying it a day later", async () => {
    const s = await shop();
    await s.change(bank());
    const ctx = await s.context();
    const changedAt = (await s.seller()).payoutAccountUpdatedAt!;
    expect((await getVendorPayoutAccount(ctx)).payoutsWaitUntil).toBe(new Date(changedAt.getTime() + DESTINATION_COOLDOWN_MS).toISOString());
    advanceSeconds(DESTINATION_COOLDOWN_MS / 1000 + 1);
    expect((await getVendorPayoutAccount(ctx)).payoutsWaitUntil).toBeNull();
  });
});

describe("a closed shop", () => {
  it("adds a payout account, Finance checks it and the shop is paid what it is owed", async () => {
    const s = await shop("CLOSED");
    const finance = await staffIdentity("FINANCE");
    await db().vendorLedgerEntry.create({
      data: { sellerId: s.vendor.sellerId, type: "MANUAL_ADJUSTMENT", amountRwf: 1_800n, availableAt: new Date(now().getTime() - HOUR), dedupeKey: `adjustment:${randomUUID()}`, note: "Test: matured balance" },
    });
    const reserve = () => reservePayout(finance, { sellerId: s.vendor.sellerId }, key(), null);
    // Nothing can be paid: there is no account.
    await expect(reserve()).rejects.toMatchObject({ payoutCode: "PAYOUT_DESTINATION_MISSING" });
    expect((await s.read()).body).toMatchObject({ shopStatus: "CLOSED", account: null });

    const { response } = await s.change(MOMO);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ shopStatus: "CLOSED", account: { method: "MTN_MOMO_RWA", destinationMasked: "+250 7•• ••• 457", verifiedAt: null } });
    expect((await s.notices()).map((n) => n.recipientEmail).sort()).toEqual([s.member.email, CONTACT].sort());
    // Still closed, and still nothing paid: first the day's wait, then until Finance has checked the account.
    expect((await s.seller()).status).toBe("CLOSED");
    await expect(reserve()).rejects.toMatchObject({ payoutCode: "PAYOUT_COOLDOWN" });
    advanceSeconds(DESTINATION_COOLDOWN_MS / 1000 + 1);
    await expect(reserve()).rejects.toMatchObject({ payoutCode: "PAYOUT_DESTINATION_UNVERIFIED" });

    const current = await s.seller();
    await verifyPayoutDestination(finance, s.vendor.sellerId, {
      expectedVersion: current.version, expectedDestinationVersion: current.payoutDestinationVersion, reason: "Called the owner and confirmed the account",
    }, key(), null);
    const payout = await reserve();
    expect(payout).toMatchObject({ sellerId: s.vendor.sellerId, amountRwf: 1_800n, state: "DRAFT" });
    expect((await s.read()).body).toMatchObject({ account: { verifiedAt: expect.any(String) }, payoutsWaitUntil: null });

    // The owner changes the account while that payout is being prepared: it is cancelled, the money is back in the
    // balance, and nothing is paid to the new account before the wait and Finance's check.
    expect((await s.change(bank())).response.status).toBe(200);
    expect(await db().vendorPayout.findUniqueOrThrow({ where: { id: payout.id } })).toMatchObject({ state: "CANCELLED", failureNote: "The payout destination changed" });
    expect((await db().vendorLedgerEntry.aggregate({ where: { sellerId: s.vendor.sellerId }, _sum: { amountRwf: true } }))._sum.amountRwf).toBe(1_800n);
    await expect(reserve()).rejects.toMatchObject({ payoutCode: "PAYOUT_COOLDOWN" });
  });

  it("can correct an account Finance has already checked, which Finance then checks again", async () => {
    const s = await shop("CLOSED");
    const at = now().getTime();
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { payoutAccountUpdatedAt: new Date(at - 72 * HOUR) } });
    await s.change(MOMO);
    const finance = await staffIdentity("FINANCE");
    const first = await s.seller();
    await verifyPayoutDestination(finance, s.vendor.sellerId, { expectedVersion: first.version, expectedDestinationVersion: first.payoutDestinationVersion, reason: "Confirmed by phone" }, key(), null);
    expect((await s.seller()).payoutDestinationVerifiedAt).not.toBeNull();
    const { response } = await s.change(bank());
    expect(response.body).toMatchObject({ account: { method: "BANK_TRANSFER", verifiedAt: null } });
    expect((await s.seller()).payoutDestinationVerifiedAt).toBeNull();
  });

  it("can ask for a code for its payout account and for nothing else", async () => {
    const s = await shop("CLOSED");
    const version = (await s.seller()).version;
    const base = { expectedSellerId: s.vendor.sellerId };
    const stepUp = (body: Record<string, unknown>) => {
      advanceSeconds(61);
      return call(stepUpRoute.POST, "POST", "/vendor/step-up", { vendor: s.vendor.session, body: { ...base, ...body } });
    };
    for (const body of [
      { action: "VENDOR_CLOSE_SHOP", expectedVersion: version },
      { action: "VENDOR_ONBOARDING_SUBMIT" },
      { action: "VENDOR_PICKUP_ADDRESS", expectedVersion: 1, address: { label: "Kimironko stall", addressText: "Kimironko market, row C, stall 12", lat: -1.9488, lng: 30.1256 } },
      { action: "VENDOR_STEEP_DISCOUNT", payload: { productId: randomUUID(), percentOff: 60, startsAt: now().toISOString(), endsAt: new Date(now().getTime() + HOUR).toISOString() } },
    ]) {
      const refused = await stepUp(body);
      expect([body.action, refused.status]).toEqual([body.action, 403]);
    }
    expect(await db().stepUpChallenge.count()).toBe(0);
    expect((await stepUp({ action: "VENDOR_PAYOUT_DESTINATION", expectedVersion: version, payout: MOMO })).status).toBe(200);
    expect(await db().stepUpChallenge.count({ where: { action: "VENDOR_PAYOUT_DESTINATION" } })).toBe(1);
  });
});

describe("any other shop", () => {
  it("is refused: an application changes its account in the form, and a suspended shop not at all", async () => {
    for (const status of ["DRAFT", "SUSPENDED"] as const) {
      const s = await shop(status);
      const version = (await s.seller()).version;
      expect([status, (await s.read()).status]).toEqual([status, 403]);
      expect([status, (await s.ask(MOMO)).status]).toEqual([status, 403]);
      expect([status, (await s.save({ expectedSellerId: s.vendor.sellerId, expectedVersion: version, payout: MOMO, stepUp: { challengeId: randomUUID(), code: "123456" } })).status]).toEqual([status, 403]);
      expect(await s.seller()).toMatchObject({ version, payoutMethod: null });
    }
    expect(await db().stepUpChallenge.count()).toBe(0);
  });

  it("needs a signed-in seller of that shop", async () => {
    const s = await shop();
    const other = await shop();
    expect((await call(payoutAccountRoute.GET, "GET", "/vendor/payout-account")).status).toBe(401);
    expect((await call(payoutAccountRoute.POST, "POST", "/vendor/payout-account", { body: {} })).status).toBe(401);
    expect((await call(payoutAccountRoute.GET, "GET", `/vendor/payout-account?expectedSellerId=${other.vendor.sellerId}`, { vendor: s.vendor.session })).status).toBe(409);
    expect((await call(payoutAccountRoute.POST, "POST", "/vendor/payout-account", { vendor: s.vendor.session, origin: false, body: {} })).status).toBe(403);
    // A code asked for by one shop's owner does nothing for another shop.
    const ctx = await s.context();
    const edit = { expectedVersion: (await s.seller()).version, payout: MOMO };
    const { challengeId } = await issuePayoutDestinationStepUp(ctx, edit);
    const { code } = await vendorCode(challengeId);
    const stolen = await other.save({ expectedSellerId: other.vendor.sellerId, expectedVersion: (await other.seller()).version, payout: MOMO, stepUp: { challengeId, code } });
    expect(stolen.status).toBe(401);
    expect((await other.seller()).payoutMethod).toBeNull();
  });
});
