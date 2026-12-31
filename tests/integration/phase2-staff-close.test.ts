import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { DisabledEmailAdapter, FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { closedShopNote } from "@/components/vendor/money-labels";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { ensureStopsForOrder } from "@/modules/fulfillment/stops";
import { isSellerSellable } from "@/modules/inventory/eligibility";
import { sellerBalances } from "@/modules/ledger/ledger";
import { cancelSuspendedSliceAndDispatch } from "@/modules/orders/slice-commands";
import { reservePayout } from "@/modules/payouts/payouts";
import { verifyPayoutDestination } from "@/modules/payouts/destination";
import { now, setClockForTests } from "@/modules/shared/clock";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import { closeShopByStaff, setStaffCloseNotice } from "@/modules/staff/close-shop";
import { applyVendorDecision, getStaffVendorDetail } from "@/modules/staff/vendors";
import { CLOSE_NOTICE_DAYS } from "@/modules/vendors/close-shop";
import { requireEligibleVendorContext } from "@/modules/vendors/identity";
import { getVendorMoney } from "@/modules/vendors/money";
import { setVendorShopState } from "@/modules/vendors/shop-status";
import { encryptField } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { drainJobs, key, resetDatabase, seedShop } from "./harness";
import { approvedVendor, seedThirdPartyOrder, setMarketplaceForTests, staffIdentity } from "./vendor-helpers";

// DR-216: BeautyBOX gives a shop 14 days' notice and closes it, or closes it at once for a serious reason (Seller
// Agreement 11.4). Only an administrator does either, and a shop with an order left to finish is not closed.
// Migration 20261230300000_phase2_staff_close_notice.

const CONTACT = "contact@example.test";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIGRATION = "prisma/migrations/20261230300000_phase2_staff_close_notice/migration.sql";
const REASON = "The shop sold a product the agreement does not allow.";

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
});

/** An approved shop with a contact address, an administrator, and what the tests do with them. */
async function shop() {
  const vendor = await approvedVendor();
  await db().seller.update({ where: { id: vendor.sellerId }, data: { contactEmail: CONTACT } });
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId: vendor.sellerId } });
  const admin = await staffIdentity("ADMIN");
  const seller = () => db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
  const notices = (eventType: string) => db().vendorNotification.findMany({ where: { sellerId: vendor.sellerId, eventType } });
  const detail = (who = admin) => getStaffVendorDetail(who, vendor.sellerId);
  const notice = async (action: "GIVE" | "WITHDRAW", over: { token?: string; version?: number; who?: typeof admin; reason?: string } = {}) =>
    setStaffCloseNotice(
      over.who ?? admin, vendor.sellerId,
      { expectedVersion: over.version ?? (await seller()).version, action, reason: over.reason ?? "Repeated breaches of the agreement." },
      over.token ?? key(), null,
    );
  const close = async (basis: "NOTICE" | "SERIOUS_BREACH" | "PRODUCT_NOT_ALLOWED" | "FRAUD" | "LAW_OR_REGULATOR" = "PRODUCT_NOT_ALLOWED", over: { token?: string; version?: number; who?: typeof admin; reason?: string } = {}) =>
    closeShopByStaff(
      over.who ?? admin, vendor.sellerId,
      { expectedVersion: over.version ?? (await seller()).version, basis, reason: over.reason ?? REASON, confirm: "CLOSE" },
      over.token ?? key(), null,
    );
  const audits = (action: string) => db().auditEvent.findMany({ where: { entityId: vendor.sellerId, action } });
  return { vendor, member, admin, seller, notices, detail, notice, close, audits };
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

const adjust = (sellerId: string, amountRwf: bigint) =>
  db().vendorLedgerEntry.create({
    data: { sellerId, type: "MANUAL_ADJUSTMENT", amountRwf, availableAt: new Date(now().getTime() - HOUR), dedupeKey: `adjustment:${randomUUID()}`, note: "Test: balance" },
  });
const orderFor = (sellerId: string, state: "PAID" | "DELIVERED", price = 20_000n) =>
  seedThirdPartyOrder({ sellers: [{ sellerId, subtotalRwf: price, lines: [{ quantity: 1, unitPriceRwf: price }] }], state });

describe("giving a shop notice that BeautyBOX will close it", () => {
  it("records the notice, tells the owner and the contact address, audits it with the reason, and a replay changes nothing", async () => {
    const s = await shop();
    const before = await s.seller();
    expect((await s.detail()).close).toMatchObject({ notice: null, canClose: true });

    const token = key();
    const detail = await s.notice("GIVE", { token });
    const after = await s.seller();
    expect(after.closeNoticeGivenAt).toBeInstanceOf(Date);
    expect(after).toMatchObject({ status: "APPROVED", version: before.version + 1 });
    expect(detail.close?.notice).toEqual({
      givenAt: after.closeNoticeGivenAt!.toISOString(),
      closeableFrom: new Date(after.closeNoticeGivenAt!.getTime() + CLOSE_NOTICE_DAYS * DAY).toISOString(),
      periodOver: false,
    });
    expect((await s.notices("VENDOR_CLOSE_NOTICE_GIVEN")).map((n) => n.recipientEmail).sort()).toEqual([s.member.email, CONTACT].sort());
    const events = await s.audits("VENDOR_CLOSE_NOTICE_GIVEN");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorType: "STAFF", actorId: s.admin.staffId, reason: "Repeated breaches of the agreement." });
    expect(events[0]!.afterSummary).toMatchObject({ noticesQueued: 2, version: before.version + 1 });

    // The same request again changes and sends nothing more.
    await s.notice("GIVE", { token, version: before.version });
    expect(await s.notices("VENDOR_CLOSE_NOTICE_GIVEN")).toHaveLength(2);
    expect(await s.audits("VENDOR_CLOSE_NOTICE_GIVEN")).toHaveLength(1);
    expect((await s.seller()).version).toBe(before.version + 1);

    await drainJobs();
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_CLOSE_NOTICE_GIVEN", state: "SENT" } })).toBe(2);
  });

  it("leaves the shop open, visible and trading while the notice runs, and keeps the shop's version", async () => {
    const s = await shop();
    await setMarketplaceForTests(true);
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { visibleToShoppers: true } });
    await s.notice("GIVE");
    expect(isSellerSellable(await s.seller(), { marketplaceEnabled: true })).toBe(true);
    expect(await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: s.vendor.sellerId } })).toBe(0);
  });

  it("withdraws the notice, tells the owner and the contact address, and the notice can be given again", async () => {
    const s = await shop();
    await s.notice("GIVE");
    const detail = await s.notice("WITHDRAW", { reason: "The shop fixed what we asked." });
    expect(detail.close?.notice).toBeNull();
    expect((await s.seller()).closeNoticeGivenAt).toBeNull();
    expect((await s.notices("VENDOR_CLOSE_NOTICE_WITHDRAWN")).map((n) => n.recipientEmail).sort()).toEqual([s.member.email, CONTACT].sort());
    expect(await s.audits("VENDOR_CLOSE_NOTICE_WITHDRAWN")).toHaveLength(1);
    // A second notice is a new one: new e-mails, a new date.
    await s.notice("GIVE");
    expect(await s.notices("VENDOR_CLOSE_NOTICE_GIVEN")).toHaveLength(4);
    expect((await s.seller()).closeNoticeGivenAt).toBeInstanceOf(Date);
  });

  it("refuses a second notice, a withdrawal with none, a stale version and a shop that is not trading", async () => {
    const s = await shop();
    await expect(s.notice("WITHDRAW")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    await expect(s.notice("GIVE", { version: (await s.seller()).version + 1 })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await s.notice("GIVE");
    await expect(s.notice("GIVE")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringContaining("already given notice") });
    expect(await s.notices("VENDOR_CLOSE_NOTICE_GIVEN")).toHaveLength(2);

    const other = await shop();
    await db().seller.update({ where: { id: other.vendor.sellerId }, data: { status: "PENDING_APPROVAL" } });
    await expect(other.notice("GIVE")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(await other.notices("VENDOR_CLOSE_NOTICE_GIVEN")).toHaveLength(0);
  });

  it("is not given when seller e-mail is off or the shop has no address to write to: the 14 days start only when the shop has been told", async () => {
    const s = await shop();
    const before = await s.seller();

    setAdaptersForTests({ email: new DisabledEmailAdapter() });
    const token = key();
    await expect(s.notice("GIVE", { token })).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringContaining("Seller e-mail is switched off") });
    setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
    expect(await s.seller()).toMatchObject({ closeNoticeGivenAt: null, version: before.version });
    expect(await s.notices("VENDOR_CLOSE_NOTICE_GIVEN")).toHaveLength(0);
    expect(await s.audits("VENDOR_CLOSE_NOTICE_GIVEN")).toHaveLength(0);

    // The refused request left nothing behind, not even its key: the same key works once e-mail is back.
    expect((await s.notice("GIVE", { token })).close?.notice).not.toBeNull();
    await s.notice("WITHDRAW");

    // No active owner and no contact address: nobody could be told, so the date is not recorded.
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { contactEmail: null } });
    await db().sellerMembership.updateMany({ where: { sellerId: s.vendor.sellerId }, data: { isActive: false } });
    await expect(s.notice("GIVE", { version: (await s.seller()).version })).rejects.toMatchObject({
      code: "ACTION_NOT_ALLOWED", message: expect.stringContaining("no e-mail address"),
    });
    expect(await s.seller()).toMatchObject({ closeNoticeGivenAt: null });
    expect(await s.notices("VENDOR_CLOSE_NOTICE_GIVEN")).toHaveLength(2);

    // Withdrawing needs no e-mail: it only removes a date.
    await db().sellerMembership.updateMany({ where: { sellerId: s.vendor.sellerId }, data: { isActive: true } });
    await s.notice("GIVE");
    setAdaptersForTests({ email: new DisabledEmailAdapter() });
    expect((await s.notice("WITHDRAW")).close?.notice).toBeNull();
  });

  it("can be given to a suspended shop", async () => {
    const s = await shop();
    const ops = await staffIdentity("OPERATIONS");
    await applyVendorDecision(ops, s.vendor.sellerId, { expectedVersion: (await s.seller()).version, decision: "SUSPEND", reason: "Checking a complaint." }, key(), null);
    await s.notice("GIVE");
    expect(await s.seller()).toMatchObject({ status: "SUSPENDED" });
    expect((await s.seller()).closeNoticeGivenAt).toBeInstanceOf(Date);
  });
});

describe("who may give notice or close a shop", () => {
  it("is for an administrator only: Operations, Finance and Support are refused, and nothing changes", async () => {
    const s = await shop();
    for (const role of ["OPERATIONS", "FINANCE", "SUPPORT"] as const) {
      const who = await staffIdentity(role);
      await expect(s.notice("GIVE", { who })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(s.close("FRAUD", { who })).rejects.toMatchObject({ code: "FORBIDDEN" });
      // They do not see what the shop is owed either.
      expect((await s.detail(who)).close).toBeNull();
    }
    expect(await s.seller()).toMatchObject({ status: "APPROVED", closeNoticeGivenAt: null });
    expect(await s.notices("VENDOR_CLOSE_NOTICE_GIVEN")).toHaveLength(0);
    expect(await s.notices("VENDOR_SHOP_CLOSED_BY_BEAUTYBOX")).toHaveLength(0);
  });

  it("answers 404 for an unknown shop, a malformed id and the BeautyBOX seller", async () => {
    const s = await shop();
    const first = await db().seller.findFirstOrThrow({ where: { type: "FIRST_PARTY" } });
    for (const id of [randomUUID(), "not-a-uuid", first.id]) {
      await expect(closeShopByStaff(s.admin, id, { expectedVersion: 1, basis: "FRAUD", reason: REASON, confirm: "CLOSE" }, key(), null)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(setStaffCloseNotice(s.admin, id, { expectedVersion: 1, action: "GIVE", reason: REASON }, key(), null)).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    expect((await db().seller.findUniqueOrThrow({ where: { id: first.id } })).status).not.toBe("CLOSED");
  });
});

describe("closing a shop with notice", () => {
  it("is refused without notice, refused until 14 days have run, and allowed from the 14th day", async () => {
    const s = await shop();
    await expect(s.close("NOTICE")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringContaining("Give the shop 14 days' notice first") });

    await s.notice("GIVE");
    const given = (await s.seller()).closeNoticeGivenAt!;
    let at = new Date(given.getTime() + 14 * DAY - 1);
    const restore = setClockForTests(() => at);
    try {
      // One millisecond short of 14 days.
      expect((await s.detail()).close?.notice?.periodOver).toBe(false);
      // The moment is shown with its time: the check is made on the moment, not on the day.
      await expect(s.close("NOTICE")).rejects.toMatchObject({
        code: "ACTION_NOT_ALLOWED", message: expect.stringMatching(/can be closed with notice from \d{1,2} \w+ 2027, \d{2}:\d{2} \(Kigali\)\./),
      });
      expect(await s.seller()).toMatchObject({ status: "APPROVED" });

      at = new Date(given.getTime() + 14 * DAY);
      expect((await s.detail()).close?.notice?.periodOver).toBe(true);
      const detail = await s.close("NOTICE");
      expect(detail.status).toBe("CLOSED");
    } finally {
      restore();
    }
    const event = (await s.audits("VENDOR_SHOP_CLOSED_BY_STAFF"))[0]!;
    expect(event.afterSummary).toMatchObject({ basis: "NOTICE", noticeGivenAt: given.toISOString() });
  });

  it("a withdrawn notice no longer lets the shop be closed with notice", async () => {
    const s = await shop();
    await s.notice("GIVE");
    await s.notice("WITHDRAW");
    const later = new Date(now().getTime() + 30 * DAY);
    const restore = setClockForTests(() => later);
    try {
      await expect(s.close("NOTICE")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    } finally {
      restore();
    }
    expect(await s.seller()).toMatchObject({ status: "APPROVED" });
  });

  it("a notice does not stop BeautyBOX closing the shop at once for a serious reason", async () => {
    const s = await shop();
    await s.notice("GIVE");
    expect((await s.close("FRAUD")).status).toBe("CLOSED");
  });
});

describe("closing a shop at once", () => {
  it("closes it, hides it, ends a pause, tells the owner and the contact address, audits it, and a replay changes nothing", async () => {
    const s = await shop();
    await setMarketplaceForTests(true);
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { visibleToShoppers: true } });
    await setVendorShopState(
      await requireEligibleVendorContext({ cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": `${s.member.authUserId}:aal2` }) }),
      { state: "PAUSED", expectedVersion: (await s.seller()).version }, key(), null,
    );
    const before = await s.seller();
    expect(before.ownerPausedAt).toBeInstanceOf(Date);
    // The owner's pause already hid the shop and queued its photo check.
    const photoJobs = () => db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: s.vendor.sellerId } });
    const photoJobsBefore = await photoJobs();

    const token = key();
    const detail = await s.close("PRODUCT_NOT_ALLOWED", { token });
    expect(detail).toMatchObject({ status: "CLOSED", version: before.version + 1, close: null });
    const after = await s.seller();
    expect(after).toMatchObject({ status: "CLOSED", isPaused: false, ownerPausedAt: null, visibleToShoppers: false, version: before.version + 1 });
    expect(after.pauseReason).toBe(`Closed by BeautyBOX (A product that is not allowed): ${REASON}`);
    expect(isSellerSellable(after, { marketplaceEnabled: true })).toBe(false);
    expect((await s.notices("VENDOR_SHOP_CLOSED_BY_BEAUTYBOX")).map((n) => n.recipientEmail).sort()).toEqual([s.member.email, CONTACT].sort());
    // The reason is for staff: it is in the audit and the shop's history, not in any e-mail.
    expect(JSON.stringify(await db().vendorNotification.findMany({ where: { sellerId: s.vendor.sellerId } }))).not.toContain("does not allow");
    const events = await s.audits("VENDOR_SHOP_CLOSED_BY_STAFF");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorType: "STAFF", actorId: s.admin.staffId, reason: REASON });
    expect(events[0]!.beforeSummary).toMatchObject({ status: "APPROVED", isPaused: true });
    expect(events[0]!.afterSummary).toMatchObject({
      status: "CLOSED", basis: "PRODUCT_NOT_ALLOWED", balanceRwf: "0", noticeGivenAt: null, wasSuspended: false, warnings: [], noticesQueued: 2,
    });
    // Shoppers could not see the paused shop, so closing it needs no new photo check.
    expect(await photoJobs()).toBe(photoJobsBefore);

    // The same request again changes and sends nothing more.
    await s.close("PRODUCT_NOT_ALLOWED", { token, version: before.version });
    expect(await s.notices("VENDOR_SHOP_CLOSED_BY_BEAUTYBOX")).toHaveLength(2);
    expect(await s.audits("VENDOR_SHOP_CLOSED_BY_STAFF")).toHaveLength(1);
    expect((await s.seller()).version).toBe(before.version + 1);

    await drainJobs();
    expect(await db().vendorNotification.count({ where: { eventType: "VENDOR_SHOP_CLOSED_BY_BEAUTYBOX", state: "SENT" } })).toBe(2);
  });

  it("queues the photo check when shoppers could see the shop", async () => {
    const s = await shop();
    await setMarketplaceForTests(true);
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { visibleToShoppers: true } });
    expect(isSellerSellable(await s.seller(), { marketplaceEnabled: true })).toBe(true);
    await s.close("SERIOUS_BREACH");
    expect(await db().outboxJob.count({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: s.vendor.sellerId } })).toBe(1);
  });

  it("closes a shop for each of the four reasons that need no notice, and records which", async () => {
    for (const basis of ["SERIOUS_BREACH", "PRODUCT_NOT_ALLOWED", "FRAUD", "LAW_OR_REGULATOR"] as const) {
      const s = await shop();
      expect((await s.close(basis)).status).toBe("CLOSED");
      expect((await s.audits("VENDOR_SHOP_CLOSED_BY_STAFF"))[0]!.afterSummary).toMatchObject({ basis });
    }
  });

  it("closes a suspended shop, and says it was suspended", async () => {
    const s = await shop();
    const ops = await staffIdentity("OPERATIONS");
    await applyVendorDecision(ops, s.vendor.sellerId, { expectedVersion: (await s.seller()).version, decision: "SUSPEND", reason: "Checking a complaint." }, key(), null);
    expect(await s.seller()).toMatchObject({ status: "SUSPENDED", isPaused: true });
    await s.close("FRAUD");
    expect(await s.seller()).toMatchObject({ status: "CLOSED", isPaused: false });
    expect((await s.audits("VENDOR_SHOP_CLOSED_BY_STAFF"))[0]!.afterSummary).toMatchObject({ wasSuspended: true });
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
    await s.close("FRAUD");
    const jobs = await db().outboxJob.findMany({ where: { type: "KYC_PURGE" } });
    expect(jobs.map((job) => job.entityId).sort()).toEqual([a.id, b.id].sort());
    expect(jobs.map((job) => job.entityId)).not.toContain(purged.id);
    for (const job of jobs) {
      expect(job.payload).toEqual({ reason: "CLOSED" });
      expect(job.dueAt.getTime() - closedAt).toBeGreaterThanOrEqual(90 * DAY);
      expect(job.dueAt.getTime() - closedAt).toBeLessThan(90 * DAY + 60_000);
    }
    expect((await s.audits("VENDOR_SHOP_CLOSED_BY_STAFF"))[0]!.afterSummary).toMatchObject({ documentsScheduledForDeletion: 2 });
  });

  it("refuses a stale version, a shop already closed, an application never approved, a reason with a phone number and a reused key for another request", async () => {
    const s = await shop();
    const version = (await s.seller()).version;
    await expect(s.close("FRAUD", { version: version + 1 })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(s.close("FRAUD", { reason: "Called him on 0788 123 456." })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const token = key();
    await s.close("FRAUD", { token });
    await expect(s.close("SERIOUS_BREACH", { token, version })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(s.close("FRAUD")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED", message: "This shop is already closed." });

    const other = await shop();
    await db().seller.update({ where: { id: other.vendor.sellerId }, data: { status: "PENDING_APPROVAL" } });
    await expect(other.close("FRAUD")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(await other.seller()).toMatchObject({ status: "PENDING_APPROVAL" });
  });

  it("cannot be opened again by BeautyBOX staff", async () => {
    const s = await shop();
    await s.close("FRAUD");
    const ops = await staffIdentity("OPERATIONS");
    for (const decision of ["RESUME", "APPROVE", "SUSPEND", "REJECT"] as const) {
      await expect(applyVendorDecision(ops, s.vendor.sellerId, { expectedVersion: (await s.seller()).version, decision, reason: "Checked" }, key(), null))
        .rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    }
    expect(await s.seller()).toMatchObject({ status: "CLOSED" });
  });
});

describe("an order left to finish stops the closing, and nothing else does", () => {
  it("refuses while an order is paid and not delivered, says how many, and closes once it is cancelled", async () => {
    const s = await shop();
    const { vendorOrderIds } = await orderFor(s.vendor.sellerId, "PAID");
    const view = (await s.detail()).close!;
    expect(view.canClose).toBe(false);
    expect(view.blockers).toEqual([{ code: "ACTIVE_ORDERS", message: expect.stringContaining("1 order is still to finish for this shop") }]);
    await expect(s.close("FRAUD")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringContaining("Pause the shop first") });
    expect(await s.seller()).toMatchObject({ status: "APPROVED" });
    expect(await s.notices("VENDOR_SHOP_CLOSED_BY_BEAUTYBOX")).toHaveLength(0);
    expect(await db().outboxJob.count({ where: { type: "KYC_PURGE" } })).toBe(0);
    expect(await s.audits("VENDOR_SHOP_CLOSED_BY_STAFF")).toHaveLength(0);

    await db().vendorOrder.update({ where: { id: vendorOrderIds[0]! }, data: { state: "CANCELLED_BEFORE_PICKUP", cancelledAt: now() } });
    expect((await s.detail()).close).toMatchObject({ canClose: true, blockers: [] });
    expect((await s.close("FRAUD")).status).toBe("CLOSED");
  });

  it("a slice held for stock still blocks", async () => {
    const s = await shop();
    const { vendorOrderIds } = await orderFor(s.vendor.sellerId, "PAID");
    await db().vendorOrder.update({ where: { id: vendorOrderIds[0]! }, data: { state: "ON_HOLD" } });
    await expect(s.close("FRAUD")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });

  it("pausing the shop does not put its orders on hold: Operations cancels what the rider has not collected, and then the shop can be closed", async () => {
    const s = await shop();
    const ops = await staffIdentity("OPERATIONS");
    const { orderId, vendorOrderIds: [vendorOrderId] } = await seedThirdPartyOrder({
      sellers: [{ sellerId: s.vendor.sellerId, subtotalRwf: 20_000n, lines: [{ quantity: 1, unitPriceRwf: 20_000n }] }],
      state: "PAID", allocations: "COMMITTED",
    });
    await transaction(async (tx) => {
      await setCommandTimeouts(tx);
      await lockOrderAggregate(tx, orderId);
      await ensureStopsForOrder(tx, orderId, (await ensurePrimaryFulfillment(tx, orderId)).id);
    });
    const slice = () => db().vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId! } });
    expect(await slice()).toMatchObject({ state: "PAID_PENDING_ACCEPT" });

    // Before it is paused, the screen says to pause it first.
    expect((await s.detail()).close!.blockers[0]!.message).toContain("Pause the shop first");

    await applyVendorDecision(ops, s.vendor.sellerId, { expectedVersion: (await s.seller()).version, decision: "SUSPEND", reason: "Checking a complaint." }, key(), null);
    // Pausing stops new orders and locks the shop out. It does not move the order.
    expect(await slice()).toMatchObject({ state: "PAID_PENDING_ACCEPT" });
    const blocker = (await s.detail()).close!.blockers[0]!.message;
    expect(blocker).toContain("The shop is paused");
    expect(blocker).toContain("Cancel suspended shop items");
    expect(blocker).not.toMatch(/on hold/i);
    await expect(s.close("FRAUD")).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED", message: expect.stringContaining("still to finish") });

    // What the message says to do works: Operations cancels the shop's items on the order, and the shop can then be closed.
    await cancelSuspendedSliceAndDispatch(
      ops, { orderId, vendorOrderId: vendorOrderId!, expectedVersion: (await db().order.findUniqueOrThrow({ where: { id: orderId } })).version, reason: "BeautyBOX is closing the shop." },
      key(), null,
    );
    expect(await slice()).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
    expect((await s.detail()).close).toMatchObject({ canClose: true, blockers: [] });
    expect((await s.close("FRAUD")).status).toBe("CLOSED");
  });

  it("two closings at once close the shop once: the second is refused, and a repeated request with the same key is the same closing", async () => {
    const s = await shop();
    const version = (await s.seller()).version;
    const [first, second] = await Promise.allSettled([s.close("FRAUD", { version }), s.close("SERIOUS_BREACH", { version })]);
    expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    const refused = (first.status === "rejected" ? first : second) as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: expect.stringMatching(/VERSION_CONFLICT|ACTION_NOT_ALLOWED/) });
    expect(await s.audits("VENDOR_SHOP_CLOSED_BY_STAFF")).toHaveLength(1);
    expect(await s.notices("VENDOR_SHOP_CLOSED_BY_BEAUTYBOX")).toHaveLength(2);
    expect((await s.seller()).version).toBe(version + 1);

    const other = await shop();
    const same = key();
    const otherVersion = (await other.seller()).version;
    const both = await Promise.allSettled([other.close("FRAUD", { token: same, version: otherVersion }), other.close("FRAUD", { token: same, version: otherVersion })]);
    expect(both.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await other.audits("VENDOR_SHOP_CLOSED_BY_STAFF")).toHaveLength(1);
    expect(await other.notices("VENDOR_SHOP_CLOSED_BY_BEAUTYBOX")).toHaveLength(2);
  });

  // The orders are read again when the closing is asked for, not taken from the page. This does not prove what
  // happens to a payment that starts at the very same moment: see the release checklist (shops that close, pause or
  // are suspended while a payment is starting).
  it("reads the orders again when it closes: an order paid after the page was opened stops the closing", async () => {
    const s = await shop();
    const opened = await s.detail();
    expect(opened.close?.canClose).toBe(true);
    await orderFor(s.vendor.sellerId, "PAID");
    await expect(s.close("FRAUD", { version: opened.version })).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(await s.seller()).toMatchObject({ status: "APPROVED" });
  });

  it("warns about money, returns and an unchecked payout account, and still closes the shop", async () => {
    const s = await shop();
    // A delivered order adds its earnings (RWF 18,000 after the fee); the adjustment takes the balance below zero.
    await adjust(s.vendor.sellerId, -40_000n);
    await orderFor(s.vendor.sellerId, "DELIVERED");
    const view = (await s.detail()).close!;
    expect(view.canClose).toBe(true);
    expect(view.blockers).toEqual([]);
    expect(view.balanceRwf).toBe(-22_000);
    expect(view.warnings.map((w) => w.code)).toEqual(["BALANCE_BELOW_ZERO", "RETURN_PERIOD_OPEN"]);
    expect(view.warnings[0]!.message).toContain("owes BeautyBOX");
    await s.close("SERIOUS_BREACH");
    expect((await s.audits("VENDOR_SHOP_CLOSED_BY_STAFF"))[0]!.afterSummary).toMatchObject({ warnings: ["BALANCE_BELOW_ZERO", "RETURN_PERIOD_OPEN"] });
    expect(await s.seller()).toMatchObject({ status: "CLOSED" });
  });

  it("warns when the shop is owed money and Finance has not checked its payout account", async () => {
    const s = await shop();
    await adjust(s.vendor.sellerId, 4_000n);
    const view = (await s.detail()).close!;
    expect(view).toMatchObject({ canClose: true, balanceRwf: 4_000 });
    expect(view.warnings.map((w) => w.code)).toEqual(["PAYOUT_ACCOUNT_UNCHECKED"]);
    // No account at all: nothing can be paid yet, and the owner can still add one after the closing (DR-222).
    expect(view.warnings[0]!.message).toContain("has no payout account");
    expect(view.warnings[0]!.message).toContain("The owner can still add one after the shop is closed");
    expect(view.warnings[0]!.message).not.toContain("Finance can check");

    await giveDestination(s.vendor.sellerId, { payoutDestinationVerifiedAt: null });
    const unchecked = (await s.detail()).close!.warnings;
    expect(unchecked.map((w) => w.code)).toEqual(["PAYOUT_ACCOUNT_UNCHECKED"]);
    expect(unchecked[0]!.message).toContain("Finance has not checked its payout account");
    expect(unchecked[0]!.message).toContain("Finance can check it after the shop is closed");

    await giveDestination(s.vendor.sellerId);
    expect((await s.detail()).close!.warnings).toEqual([]);
  });
});

describe("what a closed shop is owed", () => {
  it("is paid in full below the usual minimum once Finance has checked its account, which Finance can do after the closing", async () => {
    const s = await shop();
    const finance = await staffIdentity("FINANCE");
    // Owed RWF 1,800 and an account Finance never checked: an open shop could not close itself, BeautyBOX can.
    await giveDestination(s.vendor.sellerId, { payoutDestinationVerifiedAt: null });
    await adjust(s.vendor.sellerId, 1_800n);
    await s.close("FRAUD");
    await expect(reservePayout(finance, { sellerId: s.vendor.sellerId }, key(), null)).rejects.toMatchObject({ payoutCode: "PAYOUT_DESTINATION_UNVERIFIED" });

    const closed = await s.seller();
    await verifyPayoutDestination(
      finance, s.vendor.sellerId,
      { expectedVersion: closed.version, expectedDestinationVersion: closed.payoutDestinationVersion, reason: "Called the owner on a number we already had." },
      key(), null,
    );
    expect((await s.seller()).payoutDestinationVerifiedAt).toBeInstanceOf(Date);
    const payout = await reservePayout(finance, { sellerId: s.vendor.sellerId }, key(), null);
    expect(payout).toMatchObject({ amountRwf: 1_800n, state: "DRAFT" });
    expect(await transaction((tx) => sellerBalances(tx, s.vendor.sellerId))).toEqual({ maturedRwf: 0n, pendingRwf: 0n, totalRwf: 0n });
  });

  it("Finance still cannot check the account of a shop that is neither approved nor closed", async () => {
    const s = await shop();
    const finance = await staffIdentity("FINANCE");
    await giveDestination(s.vendor.sellerId, { payoutDestinationVerifiedAt: null });
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { status: "SUSPENDED", isPaused: true, pauseReason: "Checking." } });
    const seller = await s.seller();
    await expect(verifyPayoutDestination(
      finance, s.vendor.sellerId,
      { expectedVersion: seller.version, expectedDestinationVersion: seller.payoutDestinationVersion, reason: "Called the owner." },
      key(), null,
    )).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });
});

describe("what a closed shop reads about its money", () => {
  /** What the closed page works out from the shop's own money screen. */
  async function note(s: Shop) {
    const money = await getVendorMoney({ sellerId: s.vendor.sellerId });
    return closedShopNote({
      totalRwf: money.balances.totalRwf, hasAccount: money.payoutDestination !== null,
      accountChecked: money.payoutDestination?.verifiedAt != null, payoutHoldActive: money.payoutHoldActive,
    });
  }

  it("does not promise a payout to a shop BeautyBOX closed while it owed BeautyBOX money, had no account, or had one Finance never checked", async () => {
    const owing = await shop();
    await adjust(owing.vendor.sellerId, -9_000n);
    await owing.close("SERIOUS_BREACH");
    expect(await note(owing)).toMatchObject({ tone: "warning", title: "Your shop owes BeautyBOX money" });

    const noAccount = await shop();
    await adjust(noAccount.vendor.sellerId, 5_000n);
    await noAccount.close("FRAUD");
    expect(await note(noAccount)).toMatchObject({ tone: "warning", title: "BeautyBOX cannot pay you yet", body: expect.stringContaining("no payout account") });

    const unchecked = await shop();
    await giveDestination(unchecked.vendor.sellerId, { payoutDestinationVerifiedAt: null });
    await adjust(unchecked.vendor.sellerId, 5_000n);
    await unchecked.close("FRAUD");
    expect(await note(unchecked)).toMatchObject({ tone: "warning", title: "BeautyBOX cannot pay you yet", body: expect.stringContaining("not checked your payout account") });

    // Once Finance has checked it, the promise is true.
    const finance = await staffIdentity("FINANCE");
    const closed = await unchecked.seller();
    await verifyPayoutDestination(
      finance, unchecked.vendor.sellerId,
      { expectedVersion: closed.version, expectedDestinationVersion: closed.payoutDestinationVersion, reason: "Called the owner on a number we already had." },
      key(), null,
    );
    expect(await note(unchecked)).toMatchObject({ tone: "info", body: expect.stringContaining("BeautyBOX pays the balance below") });
  });
});

describe("what staff see", () => {
  it("shows the close view to an administrator for an approved or suspended shop, and for no one once the shop is closed", async () => {
    const s = await shop();
    expect((await s.detail()).close).toMatchObject({ canClose: true, blockers: [], warnings: [], notice: null, balanceRwf: 0 });
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { status: "SUSPENDED", isPaused: true, pauseReason: "Checking." } });
    expect((await s.detail()).close).not.toBeNull();
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { status: "PENDING_APPROVAL", isPaused: false, pauseReason: null } });
    expect((await s.detail()).close).toBeNull();
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { status: "APPROVED" } });
    await s.close("FRAUD");
    expect((await s.detail()).close).toBeNull();
  });
});

describe("migration 20261230300000_phase2_staff_close_notice", () => {
  const sql = () => readFileSync(MIGRATION, "utf8");

  it("takes its lock first with NOWAIT and only adds", () => {
    const text = sql().replace(/^--.*$/gm, "");
    expect(text.indexOf("LOCK TABLE commerce.sellers IN ACCESS EXCLUSIVE MODE NOWAIT")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("LOCK TABLE")).toBeLessThan(text.indexOf("ALTER TABLE"));
    expect(text).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i);
    expect(text).not.toMatch(/\bBEGIN\b|\bCOMMIT\b/i);
  });

  it("adds a nullable column that is empty for every existing shop, and only a shop that is trading or closed may set it", async () => {
    const s: Shop = await shop();
    expect(await db().seller.count({ where: { closeNoticeGivenAt: { not: null } } })).toBe(0);
    const at = now();
    for (const status of ["APPROVED", "SUSPENDED", "CLOSED"] as const) {
      await db().seller.update({ where: { id: s.vendor.sellerId }, data: { status, closeNoticeGivenAt: at } });
      await db().seller.update({ where: { id: s.vendor.sellerId }, data: { closeNoticeGivenAt: null } });
    }
    for (const status of ["DRAFT", "PENDING_APPROVAL", "REJECTED"] as const) {
      await expect(db().seller.update({ where: { id: s.vendor.sellerId }, data: { status, closeNoticeGivenAt: at } })).rejects.toThrow(/sellers_close_notice_check/);
    }
    // And the status cannot move to one of those while a notice stands.
    await db().seller.update({ where: { id: s.vendor.sellerId }, data: { status: "APPROVED", closeNoticeGivenAt: at } });
    await expect(db().seller.update({ where: { id: s.vendor.sellerId }, data: { status: "REJECTED" } })).rejects.toThrow(/sellers_close_notice_check/);
  });
});
