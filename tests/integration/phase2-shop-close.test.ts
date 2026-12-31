import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { isSellerSellable } from "@/modules/inventory/eligibility";
import { sellerBalances } from "@/modules/ledger/ledger";
import type { OrderViewer } from "@/modules/orders/access";
import { listPayoutEligibleSellers } from "@/modules/payouts/read";
import { reservePayout } from "@/modules/payouts/payouts";
import { createReturnRequest, decideReturnRequest } from "@/modules/returns/requests";
import { now, setClockForTests } from "@/modules/shared/clock";
import { applyVendorDecision } from "@/modules/staff/vendors";
import {
  CLOSED_BY_SHOP_REASON, closeVendorShop, getVendorCloseShop, issueCloseShopStepUp, needsBeautyboxAgreement,
} from "@/modules/vendors/close-shop";
import { requireEligibleVendorContext, type VendorContext } from "@/modules/vendors/identity";
import { getVendorMoney } from "@/modules/vendors/money";
import { setVendorShopState } from "@/modules/vendors/shop-status";
import { encryptField } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { setShopperAccountsForTests } from "./customer-helpers";
import { advanceSeconds, drainJobs, key, resetDatabase, seedShop } from "./harness";
import { approvedVendor, seedThirdPartyOrder, setMarketplaceForTests, staffIdentity, vendorCode } from "./vendor-helpers";

// DR-215: the owner of an approved shop closes it for good. Closing is refused while the shop has orders to finish,
// owes BeautyBOX, can still be returned from, has an open return request or has money to be paid and nowhere to
// pay it. No migration: the CLOSED status already exists.

const CONTACT = "contact@example.test";
const HOUR = 3_600_000;
const RETURN_WINDOW_SECONDS = 168 * 3_600;

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
});

const contextOf = (authUserId: string, opts?: { allowClosed?: boolean }): Promise<VendorContext> =>
  requireEligibleVendorContext({ cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": `${authUserId}:aal2` }) }, opts);

/** An approved shop with a contact address, its owner's context and what the tests do with it. */
async function shop() {
  const vendor = await approvedVendor();
  await db().seller.update({ where: { id: vendor.sellerId }, data: { contactEmail: CONTACT } });
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId: vendor.sellerId } });
  const ctx = await contextOf(member.authUserId);
  const seller = () => db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
  const notices = (eventType: string) => db().vendorNotification.findMany({ where: { sellerId: vendor.sellerId, eventType } });
  const codes = async () => (await getVendorCloseShop(ctx)).blockers.map((blocker) => blocker.code);
  /** Asks for a code at the shop's current version and closes with it. */
  async function close(over: { token?: string; version?: number; code?: string } = {}) {
    const version = (await seller()).version;
    const issued = await issueCloseShopStepUp(ctx, { expectedVersion: version });
    const { code } = await vendorCode(issued.challengeId);
    return closeVendorShop(
      ctx,
      { expectedVersion: over.version ?? version, confirm: "CLOSE", stepUp: { challengeId: issued.challengeId, code: over.code ?? code } },
      over.token ?? key(), null,
    );
  }
  const challenges = () => db().stepUpChallenge.count({ where: { sellerId: vendor.sellerId, action: "VENDOR_CLOSE_SHOP" } });
  return { vendor, member, ctx, seller, notices, codes, close, challenges };
}
type Shop = Awaited<ReturnType<typeof shop>>;

/** A payout destination changed 72 hours ago and verified 60 hours ago (so the cooldown is over). */
async function giveDestination(sellerId: string, patch: Record<string, unknown> = {}) {
  const at = now().getTime();
  await db().seller.update({
    where: { id: sellerId },
    data: {
      payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField("0788 123 457"), payoutDestinationMasked: "0788 ••• 457",
      payoutAccountHolderName: "Test Owner", payoutDestinationVersion: 1,
      payoutAccountUpdatedAt: new Date(at - 72 * HOUR), payoutDestinationVerifiedAt: new Date(at - 60 * HOUR),
      ...patch,
    },
  });
}

const line = (price: bigint) => ({ subtotalRwf: price, lines: [{ quantity: 1, unitPriceRwf: price }] });
/** An order for this shop, in this state (paid unless it is awaiting payment). */
const orderFor = (sellerId: string, state: "PAID" | "DELIVERED" | "AWAITING_PAYMENT", price = 20_000n, allocations?: "RESERVED") =>
  seedThirdPartyOrder({ sellers: [{ sellerId, ...line(price) }], state, ...(allocations ? { allocations, paid: false } : {}) });

describe("what stands in the way of closing", () => {
  it("lists nothing for a shop with no orders and no balance, and lets it ask for a code", async () => {
    const { ctx, seller, codes, challenges } = await shop();
    expect(await getVendorCloseShop(ctx)).toEqual({ version: (await seller()).version, balanceRwf: 0, blockers: [] });
    expect(await codes()).toEqual([]);
    const issued = await issueCloseShopStepUp(ctx, { expectedVersion: (await seller()).version });
    expect(issued).toMatchObject({ challengeId: expect.any(String), expiresAt: expect.any(String) });
    expect(await challenges()).toBe(1);
  });

  it("an order that is paid and not yet delivered or cancelled blocks, and one that is cancelled does not", async () => {
    const s = await shop();
    const { vendorOrderIds } = await orderFor(s.vendor.sellerId, "PAID");
    expect(await s.codes()).toEqual(["ACTIVE_ORDERS"]);
    // Nothing is sent for a closing that could not happen, and the owner is told why.
    await expect(issueCloseShopStepUp(s.ctx, { expectedVersion: (await s.seller()).version })).rejects.toMatchObject({
      code: "ACTION_NOT_ALLOWED", message: expect.stringContaining("You cannot close your shop yet. You still have orders to finish."),
    });
    expect(await s.challenges()).toBe(0);
    await db().vendorOrder.update({ where: { id: vendorOrderIds[0]! }, data: { state: "CANCELLED_BEFORE_PICKUP", cancelledAt: now() } });
    expect(await s.codes()).toEqual([]);
  });

  it("an unpaid order blocks only while a payment is still in flight", async () => {
    const s = await shop();
    // An abandoned checkout: no payment attempt at all.
    await orderFor(s.vendor.sellerId, "AWAITING_PAYMENT");
    expect(await s.codes()).toEqual([]);
    // A shopper who is paying right now.
    const paying = await orderFor(s.vendor.sellerId, "AWAITING_PAYMENT", 20_000n, "RESERVED");
    expect(await s.codes()).toEqual(["ACTIVE_ORDERS"]);
    await db().paymentAttempt.updateMany({ where: { orderId: paying.orderId }, data: { state: "FAILED", resolvedAt: now() } });
    expect(await s.codes()).toEqual([]);
    // The payment was taken but the order waits on stock (its part is still "awaiting payment"): in the way.
    const taken = await orderFor(s.vendor.sellerId, "AWAITING_PAYMENT", 20_000n, "RESERVED");
    await db().paymentAttempt.updateMany({ where: { orderId: taken.orderId }, data: { state: "SUCCEEDED", resolvedAt: now() } });
    expect(await s.codes()).toEqual(["ACTIVE_ORDERS"]);
  });

  it("a part of an order that was delivered without it no longer blocks", async () => {
    const s = await shop();
    const { vendorOrderIds } = await orderFor(s.vendor.sellerId, "PAID");
    expect(await s.codes()).toEqual(["ACTIVE_ORDERS"]);
    // The order was delivered while this shop's part was never with the rider: earnings were skipped (ledger/earnings.ts).
    await db().vendorOrder.update({ where: { id: vendorOrderIds[0]! }, data: { earningsSkippedAt: now() } });
    expect(await s.codes()).toEqual([]);
  });

  it("a balance below zero blocks, and says how much the shop owes", async () => {
    const s = await shop();
    await db().vendorLedgerEntry.create({
      data: { sellerId: s.vendor.sellerId, type: "MANUAL_ADJUSTMENT", amountRwf: -2_500n, availableAt: new Date(now().getTime() - HOUR), dedupeKey: `adjustment:${randomUUID()}`, note: "Test: the shop owes BeautyBOX" },
    });
    const view = await getVendorCloseShop(s.ctx);
    expect(view.balanceRwf).toBe(-2_500);
    expect(view.blockers).toEqual([{ code: "BALANCE_BELOW_ZERO", message: expect.stringContaining("RWF 2,500") }]);
    await expect(s.close()).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(await s.challenges()).toBe(0);
  });

  it("the return period of the last delivered order blocks until 168 hours after delivery, and not a second longer", async () => {
    const s = await shop();
    await giveDestination(s.vendor.sellerId);
    await orderFor(s.vendor.sellerId, "DELIVERED");
    expect(await s.codes()).toEqual(["RETURN_PERIOD_OPEN"]);
    const [blocker] = (await getVendorCloseShop(s.ctx)).blockers;
    expect(blocker!.message).toMatch(/can still return your last delivered order until \d{1,2} \w+ 2027\./);

    // A shopper may still ask for a return at exactly 168 hours (canReturn), so the shop still cannot close then.
    const confirmed = (await db().vendorOrder.findFirstOrThrow({ where: { sellerId: s.vendor.sellerId } })).deliveredConfirmedAt!;
    let at = new Date(confirmed.getTime() + 168 * HOUR);
    const restore = setClockForTests(() => at);
    try {
      expect(await s.codes()).toEqual(["RETURN_PERIOD_OPEN"]);
      at = new Date(at.getTime() + 1);
      expect(await s.codes()).toEqual([]);
    } finally {
      restore();
    }
  });

  it("an open return request blocks, even after the 168 hours, until BeautyBOX has dealt with it", async () => {
    const s = await shop();
    await giveDestination(s.vendor.sellerId);
    await setShopperAccountsForTests(true, true, { return_requests_enabled: true });
    const seeded = await orderFor(s.vendor.sellerId, "DELIVERED");
    const order = await db().order.findUniqueOrThrow({ where: { id: seeded.orderId } });
    const orderLine = await db().orderLine.findFirstOrThrow({ where: { orderId: seeded.orderId } });
    const viewer: OrderViewer = {
      guestSession: { id: order.guestSessionId!, expiresAt: new Date(now().getTime() + 30 * 24 * HOUR) }, orderSessionTokens: [], customer: null,
    };
    const request = await createReturnRequest(
      viewer, seeded.orderId,
      { reason: "FAULTY", sealed: false, lines: [{ orderLineId: orderLine.id, quantity: 1 }], details: "" }, key(),
    );
    expect(await s.codes()).toEqual(["RETURN_PERIOD_OPEN", "OPEN_RETURN_REQUESTS"]);

    advanceSeconds(RETURN_WINDOW_SECONDS + 3_600);
    expect(await s.codes()).toEqual(["OPEN_RETURN_REQUESTS"]);

    const ops = await staffIdentity("OPERATIONS");
    await decideReturnRequest(ops, request.id, { decision: "DECLINE", message: "The goods were used.", expectedVersion: request.version }, key());
    expect(await s.codes()).toEqual([]);
  });

  it("money to be paid and no payout account blocks, and a shop with a payout account does not", async () => {
    const s = await shop();
    await db().vendorLedgerEntry.create({
      data: { sellerId: s.vendor.sellerId, type: "MANUAL_ADJUSTMENT", amountRwf: 4_000n, availableAt: new Date(now().getTime() - HOUR), dedupeKey: `adjustment:${randomUUID()}`, note: "Test: matured balance" },
    });
    expect(await s.codes()).toEqual(["PAYOUT_ACCOUNT_MISSING"]);
    // An account Finance has not checked cannot be paid to, and Finance cannot check a closed shop's account.
    await giveDestination(s.vendor.sellerId, { payoutDestinationVerifiedAt: null });
    expect(await s.codes()).toEqual(["PAYOUT_ACCOUNT_MISSING"]);
    // Changed after it was checked: the check is for the old account.
    await giveDestination(s.vendor.sellerId, { payoutAccountUpdatedAt: new Date(now().getTime() - 1 * HOUR), payoutDestinationVerifiedAt: new Date(now().getTime() - 2 * HOUR) });
    expect(await s.codes()).toEqual(["PAYOUT_ACCOUNT_MISSING"]);
    await giveDestination(s.vendor.sellerId);
    expect(await s.codes()).toEqual([]);
  });

  it("is read and requested only by the owner of an approved shop", async () => {
    const { vendor, ctx, seller } = await shop();
    const draft = { ...ctx, sellerStatus: "DRAFT" as const };
    await expect(getVendorCloseShop(draft)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(issueCloseShopStepUp(draft, { expectedVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // A shop suspended after the page was opened is refused on the record, not on what the page said.
    await db().seller.update({ where: { id: vendor.sellerId }, data: { status: "SUSPENDED", isPaused: true, pauseReason: "Complaint." } });
    await expect(issueCloseShopStepUp(ctx, { expectedVersion: (await seller()).version })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("closing the shop", () => {
  it("closes it, hides it, tells the owner and the contact address, audits it, and a replay changes nothing", async () => {
    const s = await shop();
    await setMarketplaceForTests(true);
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { visibleToShoppers: true } });
    const settings = { marketplaceEnabled: true };
    expect(isSellerSellable(await s.seller(), settings)).toBe(true);
    const before = await s.seller();

    const token = key();
    const closed = await s.close({ token });
    expect(closed).toEqual({ state: "CLOSED", version: before.version + 1 });
    expect(await s.seller()).toMatchObject({
      status: "CLOSED", isPaused: false, pauseReason: CLOSED_BY_SHOP_REASON, ownerPausedAt: null, visibleToShoppers: false, version: before.version + 1,
    });
    expect(isSellerSellable(await s.seller(), settings)).toBe(false);
    expect((await s.notices("VENDOR_SHOP_CLOSED")).map((n) => n.recipientEmail).sort()).toEqual([s.member.email, CONTACT].sort());
    const events = await db().auditEvent.findMany({ where: { entityId: s.vendor.sellerId, action: "VENDOR_SHOP_CLOSED" } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorType: "VENDOR", actorId: s.member.id });
    expect(events[0]!.beforeSummary).toMatchObject({ status: "APPROVED" });
    expect(events[0]!.afterSummary).toMatchObject({ status: "CLOSED", version: before.version + 1, balanceRwf: "0" });
    // Shoppers were seeing the shop: the photo check runs.
    expect(await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: s.vendor.sellerId } })).toBe(1);

    // The same request again, from the session the closing ended: the same answer, nothing more.
    expect(await closeVendorShop(
      { ...s.ctx, sellerStatus: "CLOSED" },
      { expectedVersion: before.version, confirm: "CLOSE", stepUp: { challengeId: (await db().stepUpChallenge.findFirstOrThrow({ where: { sellerId: s.vendor.sellerId } })).id, code: "000000" } },
      token, null,
    )).toEqual(closed);
    expect(await s.notices("VENDOR_SHOP_CLOSED")).toHaveLength(2);
    expect(await db().auditEvent.count({ where: { entityId: s.vendor.sellerId, action: "VENDOR_SHOP_CLOSED" } })).toBe(1);
    expect((await s.seller()).version).toBe(before.version + 1);

    await drainJobs();
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_SHOP_CLOSED", state: "SENT" } })).toBe(2);
  });

  it("keeps BeautyBOX's notice on a shop its owner closes while the notice is in force (DR-224)", async () => {
    const noticed = await shop();
    const at = new Date(now().getTime() - 3_600_000);
    await db().seller.update({ where: { id: noticed.vendor.sellerId }, data: { closeNoticeGivenAt: at } });
    await noticed.close();
    const closed = await noticed.seller();
    expect(closed).toMatchObject({ status: "CLOSED", pauseReason: CLOSED_BY_SHOP_REASON, closeNoticeGivenAt: at });
    // So its owner needs BeautyBOX's agreement to apply for a new shop; an owner who closed with no notice does not.
    expect(needsBeautyboxAgreement(closed)).toBe(true);
    const free = await shop();
    await free.close();
    expect(needsBeautyboxAgreement(await free.seller())).toBe(false);
  });

  it("ends an owner's pause and a BeautyBOX-visible pause marker", async () => {
    const s = await shop();
    await setVendorShopState(s.ctx, { state: "PAUSED", expectedVersion: (await s.seller()).version }, key(), null);
    expect(await s.seller()).toMatchObject({ isPaused: true });
    await s.close();
    expect(await s.seller()).toMatchObject({ status: "CLOSED", isPaused: false, ownerPausedAt: null, pauseReason: CLOSED_BY_SHOP_REASON });
  });

  it("schedules every identity document for deletion 90 days later and leaves the ones already deleted", async () => {
    const s = await shop();
    const doc = (status: "APPROVED" | "SUPERSEDED" | "PURGED") =>
      db().sellerKycDocument.create({
        data: { sellerId: s.vendor.sellerId, docType: "NATIONAL_ID", status, mimeType: "image/png", sizeBytes: 10, uploadedByAuthUserId: randomUUID() },
      });
    const [a, b] = [await doc("APPROVED"), await doc("SUPERSEDED")];
    const purged = await doc("PURGED");
    const closedAt = now().getTime();
    await s.close();
    const jobs = await db().outboxJob.findMany({ where: { type: "KYC_PURGE" } });
    expect(jobs.map((job) => job.entityId).sort()).toEqual([a.id, b.id].sort());
    expect(jobs.map((job) => job.entityId)).not.toContain(purged.id);
    for (const job of jobs) {
      expect(job.payload).toEqual({ reason: "CLOSED" });
      // The clock runs between the two readings, so allow a minute.
      expect(job.dueAt.getTime() - closedAt).toBeGreaterThanOrEqual(90 * 24 * HOUR);
      expect(job.dueAt.getTime() - closedAt).toBeLessThan(90 * 24 * HOUR + 60_000);
    }
    expect((await db().auditEvent.findFirstOrThrow({ where: { action: "VENDOR_SHOP_CLOSED" } })).afterSummary).toMatchObject({ documentsScheduledForDeletion: 2 });
  });

  it("refuses a wrong code, a code for another version and a shop that changed, and keeps the shop open", async () => {
    const s = await shop();
    const version = (await s.seller()).version;
    await expect(s.close({ code: "000000" })).rejects.toMatchObject({ code: "UNAUTHORIZED", reason: "PROOF_REJECTED" });
    expect(await s.seller()).toMatchObject({ status: "APPROVED", version });

    // A code asked for at one version cannot close the shop at another.
    advanceSeconds(120);
    await expect(s.close({ version: version + 1 })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await s.seller()).toMatchObject({ status: "APPROVED" });

    // The shop changed between the code and the closing: the code was for the old version.
    advanceSeconds(120);
    const issued = await issueCloseShopStepUp(s.ctx, { expectedVersion: version });
    const { code } = await vendorCode(issued.challengeId);
    await setVendorShopState(s.ctx, { state: "PAUSED", expectedVersion: version }, key(), null);
    await expect(closeVendorShop(s.ctx, { expectedVersion: version, confirm: "CLOSE", stepUp: { challengeId: issued.challengeId, code } }, key(), null))
      .rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(issueCloseShopStepUp(s.ctx, { expectedVersion: version })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(await s.seller()).toMatchObject({ status: "APPROVED", isPaused: true });
    expect(await s.notices("VENDOR_SHOP_CLOSED")).toHaveLength(0);
  });

  it("reads the blockers again when it closes: an order paid after the code was asked for stops it, and nothing changes", async () => {
    const s = await shop();
    const version = (await s.seller()).version;
    const issued = await issueCloseShopStepUp(s.ctx, { expectedVersion: version });
    const { code } = await vendorCode(issued.challengeId);
    await orderFor(s.vendor.sellerId, "PAID");
    await expect(closeVendorShop(s.ctx, { expectedVersion: version, confirm: "CLOSE", stepUp: { challengeId: issued.challengeId, code } }, key(), null))
      .rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringContaining("You still have orders to finish.") });
    expect(await s.seller()).toMatchObject({ status: "APPROVED", version });
    expect(await db().outboxJob.count({ where: { type: "KYC_PURGE" } })).toBe(0);
    expect(await db().auditEvent.count({ where: { action: "VENDOR_SHOP_CLOSED" } })).toBe(0);
  });
});

describe("a closed shop", () => {
  async function closedShop(): Promise<Shop> {
    const s = await shop();
    await s.close();
    return s;
  }

  it("has no seller workspace; only the money and statements stay open to its owner", async () => {
    const { member } = await closedShop();
    await expect(contextOf(member.authUserId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const ctx = await contextOf(member.authUserId, { allowClosed: true });
    expect(ctx.sellerStatus).toBe("CLOSED");
    expect(await getVendorMoney(ctx)).toMatchObject({ balances: { totalRwf: 0 } });
    // The closing screens and the pause switch refuse it.
    await expect(getVendorCloseShop(ctx)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(issueCloseShopStepUp(ctx, { expectedVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(setVendorShopState(ctx, { state: "OPEN", expectedVersion: 1 }, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("cannot be opened again by BeautyBOX staff either", async () => {
    const { vendor, seller } = await closedShop();
    const staff = await staffIdentity("OPERATIONS");
    for (const decision of ["RESUME", "APPROVE", "SUSPEND", "REJECT"] as const) {
      await expect(applyVendorDecision(staff, vendor.sellerId, { expectedVersion: (await seller()).version, decision, reason: "Checked" }, key(), null))
        .rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    }
    expect(await seller()).toMatchObject({ status: "CLOSED" });
  });

  it("is paid out in full on the next payout day, below the usual minimum", async () => {
    const closing = await shop();
    const open = await shop();
    const finance = await staffIdentity("FINANCE");
    // Both shops have matured RWF 1,800 (below the RWF 5,000 minimum) and a verified payout account.
    for (const s of [closing, open]) {
      await giveDestination(s.vendor.sellerId);
      await db().vendorLedgerEntry.create({
        data: { sellerId: s.vendor.sellerId, type: "MANUAL_ADJUSTMENT", amountRwf: 1_800n, availableAt: new Date(now().getTime() - HOUR), dedupeKey: `adjustment:${randomUUID()}`, note: "Test: matured balance" },
      });
    }
    await closing.close();

    const queue = await listPayoutEligibleSellers(finance);
    expect(queue.find((row) => row.sellerId === closing.vendor.sellerId)).toMatchObject({ shopClosed: true, maturedRwf: 1_800 });
    expect(queue.find((row) => row.sellerId === open.vendor.sellerId)).toMatchObject({ shopClosed: false, maturedRwf: 1_800 });

    // The open shop is below the minimum; the closed shop's balance is paid and leaves nothing behind.
    await expect(reservePayout(finance, { sellerId: open.vendor.sellerId }, key(), null)).rejects.toMatchObject({ payoutCode: "PAYOUT_BELOW_MINIMUM" });
    const payout = await reservePayout(finance, { sellerId: closing.vendor.sellerId }, key(), null);
    expect(payout).toMatchObject({ sellerId: closing.vendor.sellerId, amountRwf: 1_800n, state: "DRAFT" });
    expect(await transaction((tx) => sellerBalances(tx, closing.vendor.sellerId))).toEqual({ maturedRwf: 0n, pendingRwf: 0n, totalRwf: 0n });
  });

  it("a closed shop with nothing matured has nothing to pay", async () => {
    const closing = await shop();
    const finance = await staffIdentity("FINANCE");
    await giveDestination(closing.vendor.sellerId);
    await closing.close();
    await expect(reservePayout(finance, { sellerId: closing.vendor.sellerId }, key(), null)).rejects.toMatchObject({ payoutCode: "PAYOUT_BELOW_MINIMUM" });
    // Nothing to settle, so it is not in Finance's list either.
    expect((await listPayoutEligibleSellers(finance)).map((row) => row.sellerId)).not.toContain(closing.vendor.sellerId);
  });
});
