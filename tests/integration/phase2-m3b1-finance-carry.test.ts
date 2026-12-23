import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { FakePaymentAdapter } from "@/adapters/payments/fake";
import type { RefundStatus } from "@/adapters/payments/types";
import { setAdaptersForTests } from "@/adapters/registry";
import { now, setClockForTests } from "@/modules/shared/clock";
import { opsSummary, RECENT_ALERT_SECONDS } from "@/modules/ops/summary";
import { reservePayout } from "@/modules/payouts/payouts";
import { issuePayoutDestinationStepUp, updateVendorPayoutDestination, verifyPayoutDestination } from "@/modules/payouts/destination";
import { requireEligibleVendorContext } from "@/modules/vendors/identity";
import { saveVendorOnboardingDraft } from "@/modules/vendors/onboarding";
import { setSellerVisibleToShoppers } from "@/modules/staff/vendors";
import { resolveRefundMismatch } from "@/modules/refunds/mismatch";
import { mandatoryOutstandingRwf } from "@/modules/refunds/obligations";
import { REFUND_CASE_REOPENED, decideRefund, receiptBudget, requestRefund } from "@/modules/refunds/refunds";
import { advanceSeconds, drainJobs, key, resetDatabase, seedShop, settleAndDrain } from "./harness";
import { seedThirdPartyOrder, staffIdentity, vendorCode } from "./vendor-helpers";

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

const reason = "Confirmed against the statement";
const order = (state: "PAID" | "DELIVERED" = "PAID") => seedThirdPartyOrder({
  sellers: [{ subtotalRwf: 20000n, lines: [{ quantity: 1, unitPriceRwf: 20000n }] }], state,
});
const bank = () => ({
  method: "BANK_TRANSFER" as const,
  destination: randomUUID().replaceAll("-", "").replace(/\d/g, (digit) => String.fromCharCode(71 + Number(digit))),
  accountHolderName: "Synthetic shop",
});

async function payoutFixture() {
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
  const { sellerIds: [id] } = await order("DELIVERED");
  const sellerId = id!;
  advanceSeconds(169 * 3600);
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
  const ctx = await requireEligibleVendorContext({ cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": member.authUserId + ":aal2" }) });
  const finance = await staffIdentity("FINANCE");
  const seller = () => db().seller.findUniqueOrThrow({ where: { id: sellerId } });
  const payout = bank();
  const authorize = async (edit: { expectedVersion: number; payout: ReturnType<typeof bank> }) => {
    const { challengeId } = await issuePayoutDestinationStepUp(ctx, edit);
    return { ...edit, challengeId, otp: (await vendorCode(challengeId)).code };
  };
  const initial = await authorize({ expectedVersion: (await seller()).version, payout });
  await expect(updateVendorPayoutDestination(ctx, { ...initial, payout: bank() }, key(), null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await updateVendorPayoutDestination(ctx, initial, key(), null);
  const current = await seller();
  const input = { expectedVersion: current.version, expectedDestinationVersion: current.payoutDestinationVersion, reason };
  const reserve = () => reservePayout(finance, { sellerId }, key(), null);
  return { ctx, finance, sellerId, seller, input, reserve, payout, authorize };
}

it("requires Finance verification of the current destination and a full day before reserving", async () => {
  const { finance, sellerId, seller, input, reserve, payout } = await payoutFixture();
  await expect(verifyPayoutDestination(await staffIdentity("OPERATIONS"), sellerId, input, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(verifyPayoutDestination(finance, sellerId, { ...input, expectedDestinationVersion: 0 }, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  await expect(verifyPayoutDestination(finance, sellerId, { ...input, reason: " " }, key(), null)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await expect(verifyPayoutDestination(finance, sellerId, { ...input, reason: payout.destination }, key(), null)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  const token = key();
  const verify = () => verifyPayoutDestination(finance, sellerId, input, token, null);
  const verified = await verify();
  const current = await seller();
  expect(current.version).toBe(input.expectedVersion + 1);
  expect(verified).toEqual({ destinationVersion: input.expectedDestinationVersion, verifiedAt: current.payoutDestinationVerifiedAt?.toISOString() });
  expect(await verify()).toEqual(verified);
  await expect(reserve()).rejects.toMatchObject({ payoutCode: "PAYOUT_COOLDOWN" });
  advanceSeconds(86400);
  expect((await reserve()).state).toBe("DRAFT");
});

it("rejects a stale seller, switched-off shop, or missing destination without recording verification", async () => {
  const { finance, sellerId, input, seller } = await payoutFixture();
  const verify = () => verifyPayoutDestination(finance, sellerId, input, key(), null);
  await expect(verifyPayoutDestination(finance, sellerId, { ...input, expectedVersion: 0 }, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  await db().seller.update({ where: { id: sellerId }, data: { isActive: false } });
  await expect(verify()).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  await db().seller.update({ where: { id: sellerId }, data: { isActive: true, payoutDestinationEncrypted: null } });
  await expect(verify()).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  expect((await seller()).payoutDestinationVerifiedAt).toBeNull();
  expect(await db().auditEvent.count({ where: { entityId: sellerId, action: "PAYOUT_DESTINATION_VERIFIED" } })).toBe(0);
});

it.each(["approved", "onboarding"])("cancels the draft and reverses its debit once on a changed %s destination", async (path) => {
  const { ctx, finance, sellerId, seller, input, reserve, payout, authorize } = await payoutFixture();
  advanceSeconds(86400);
  await expect(reserve()).rejects.toMatchObject({ payoutCode: "PAYOUT_DESTINATION_UNVERIFIED" });
  await verifyPayoutDestination(finance, sellerId, input, key(), null);
  const draft = await reserve();
  const expectedVersion = (await seller()).version;
  const unchanged = await authorize({ expectedVersion, payout });
  await expect(updateVendorPayoutDestination({ ...ctx, credentialEpoch: 0 }, unchanged, key(), null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await updateVendorPayoutDestination(ctx, unchanged, key(), null);
  const state = async () => (await db().vendorPayout.findUniqueOrThrow({ where: { id: draft.id } })).state;
  expect(await state()).toBe("DRAFT");
  const edit = { expectedVersion: (await seller()).version, payout: bank() };
  const beforeEdit = now();
  if (path === "approved") {
    const token = key();
    advanceSeconds(61);
    const authorized = await authorize(edit);
    await updateVendorPayoutDestination(ctx, authorized, token, null);
    await updateVendorPayoutDestination(ctx, authorized, token, null);
    await expect(updateVendorPayoutDestination(ctx, authorized, key(), null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  } else {
    await db().seller.update({ where: { id: sellerId }, data: { status: "DRAFT" } });
    await saveVendorOnboardingDraft(ctx, { ...edit, onboardingStep: 3 }, key(), null);
  }
  expect(await state()).toBe("CANCELLED");
  expect(await db().vendorLedgerEntry.count({ where: { vendorPayoutId: draft.id, type: "PAYOUT_REVERSAL" } })).toBe(1);
  const changed = await seller();
  expect(changed.payoutDestinationVerifiedAt).toBeNull();
  expect(changed.payoutAccountUpdatedAt?.getTime()).toBeGreaterThanOrEqual(beforeEdit.getTime());
  expect(changed.payoutDestinationVersion).toBe(input.expectedDestinationVersion + 1);
  const events = await db().auditEvent.findMany({ where: { entityId: sellerId } });
  expect(events.some(e => e.action === "PAYOUT_DESTINATION_VERIFIED")).toBe(true);
  for (const value of [payout.destination, edit.payout.destination]) expect(JSON.stringify(events).includes(value)).toBe(false);
});

// Go through the worker so closure is tested on the actual provider-result path.
async function mismatch(providerAmountRwf: bigint | null, { owed = false, approved = 22000, discretionary = false } = {}) {
  let report = providerAmountRwf;
  class MismatchProvider extends FakePaymentAdapter {
    // The seeded receipt has no deposit in the simulator. Script both provider calls.
    override async initiateRefund() {
      return { kind: "ACCEPTED", providerStatus: "ACCEPTED" } as const;
    }

    override async getRefund(refundId: string): Promise<RefundStatus> {
      return {
        kind: "SUCCEEDED", providerStatus: "COMPLETED", currency: "RWF",
        amountRwf: report === null ? null : Number(report),
        evidence: { ref: refundId, observedAt: now().toISOString() },
      };
    }
  }
  setAdaptersForTests({ payments: new MismatchProvider() });
  const { orderId, receiptId } = await order();
  const finance = await staffIdentity("FINANCE");
  if (!discretionary) await db().order.update({ where: { id: orderId }, data: { state: "CANCELLED" } });
  const c = await db().refundCase.create({ data: { orderId, receiptId, source: discretionary ? "STAFF_REQUEST" : "CANCELLATION", reason } });
  if (owed) await db().refundObligation.create({ data: { caseId: c.id, orderId, receiptId: receiptId!, source: "FULL_CANCEL", amountRwf: 22000n, dedupeKey: key() } });
  async function pay(amountRwf: number) {
    const requested = await requestRefund(finance, { orderId, receiptId: receiptId!, amountRwf, reason }, key(), null);
    await decideRefund(finance, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason }, key(), null);
    await drainJobs();
    await settleAndDrain(10);
    return requested;
  }
  const requested = await pay(approved);
  const refund = await db().refund.findUniqueOrThrow({ where: { id: requested.id } });
  expect(refund).toMatchObject({ state: "SUCCEEDED", verificationFlag: "MISMATCH", providerAmountRwf });
  const state = async () => (await db().refundCase.findUniqueOrThrow({ where: { id: refund.caseId } })).state;
  expect(await state()).toBe("OPEN");
  const input = { expectedVersion: refund.version, reference: "statement-A", reason };
  const paymentState = async () => (await db().order.findUniqueOrThrow({ where: { id: orderId } })).paymentState;
  const notifications = () => db().notification.count({ where: { orderId, event: "REFUND_CONFIRMED", intentKey: refund.id } });
  expect(await notifications()).toBe(0);
  const followUp = (amount: number) => {
    report = BigInt(amount);
    return pay(amount);
  };
  return { finance, refund, state, input, orderId, paymentState, notifications, followUp };
}

it.each([false, true])("records only the unpaid difference outside the provider budget (owed obligations %s)", async (owed) => {
  const { finance, refund, state, input, orderId, paymentState, notifications } = await mismatch(21000n, { owed });
  const token = key();
  const resolve = () => resolveRefundMismatch(finance, refund.id, { ...input, resolution: "RECORD_EXTRA_SHORTFALL" }, token, null);
  const result = await resolve();
  expect(result).toMatchObject({ amountRwf: 22000, version: refund.version + 1, verificationFlag: null });
  expect(await resolve()).toEqual(result);
  expect(await notifications()).toBe(1);
  expect(await paymentState()).toBe("REFUNDED");
  expect(await state()).toBe("CLOSED");
  expect(await db().refundObligation.findMany({ where: { caseId: refund.caseId, source: "SHORTFALL_PLATFORM" }, select: { amountRwf: true, platformFundedRwf: true } }))
    .toEqual([{ amountRwf: 1000n, platformFundedRwf: 1000n }]);
  expect((await receiptBudget(db(), refund.receiptId)).remainingRwf).toBe(0n);
  await expect(requestRefund(finance, { orderId, receiptId: refund.receiptId, amountRwf: 1, reason }, key(), null)).rejects.toMatchObject({ code: "REFUND_LIMIT" });
  const audits = await db().auditEvent.findMany({ where: { action: "REFUND_MISMATCH_RESOLVED", entityId: refund.id } });
  expect(audits).toMatchObject([{
    actorId: finance.staffId, reason, beforeSummary: { verificationFlag: "MISMATCH", amountRwf: 22000, providerAmountRwf: 21000 },
    afterSummary: { resolution: "RECORD_EXTRA_SHORTFALL", reference: input.reference, resolvedAmountRwf: 21000, platformFundedRwf: 1000, version: result.version },
  }]);
});

it.each([false, true])("tracks the unpaid balance through a follow-up refund (previously closed %s)", async (closed) => {
  const { finance, refund, state, input, paymentState, notifications, followUp } = await mismatch(21000n);
  if (closed) await db().refundCase.update({ where: { id: refund.caseId }, data: { state: "CLOSED", closedAt: now() } });
  const token = key();
  const resolve = () => resolveRefundMismatch(finance, refund.id, { ...input, resolution: "ACCEPT_PROVIDER_AMOUNT" }, token, null);
  const result = await resolve();
  expect(result.amountRwf).toBe(21000);
  expect(await resolve()).toEqual(result);
  expect(await notifications()).toBe(1);
  expect(await paymentState()).toBe("PARTIALLY_REFUNDED");
  expect(await state()).toBe(closed ? "CLOSED" : "OPEN");
  const open = await db().refundCase.findMany({ where: { receiptId: refund.receiptId, state: "OPEN" } });
  expect(open).toMatchObject([{ source: "CANCELLATION" }]);
  if (closed) expect(open[0]!.id).not.toBe(refund.caseId);
  else expect(open[0]!.id).toBe(refund.caseId);
  expect((await receiptBudget(db(), refund.receiptId)).remainingRwf).toBe(1000n);
  expect(await db().refund.findUnique({ where: { id: refund.id } })).toMatchObject({ amountRwf: 21000n, verificationFlag: null, version: refund.version + 1, resolutionReference: input.reference });
  const next = await followUp(1000);
  expect(await db().refund.findUnique({ where: { id: next.id } })).toMatchObject({ caseId: open[0]!.id, state: "SUCCEEDED", verificationFlag: null });
  expect(await db().refundCase.count({ where: { receiptId: refund.receiptId, state: "OPEN" } })).toBe(0);
  expect(await paymentState()).toBe("REFUNDED");
});

it("finishes review of unreadable evidence with Finance confirmation and verifies the allocations", async () => {
  const { finance, refund, state, input, paymentState, notifications } = await mismatch(null, { owed: true });
  const review = { ...input, resolution: "MARK_UNDER_REVIEW_COMPLETE" as const, resolvedAmountRwf: 22000 };
  await expect(resolveRefundMismatch(await staffIdentity("SUPPORT"), refund.id, review, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(resolveRefundMismatch(finance, refund.id, { ...review, reference: " " }, key(), null)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await expect(resolveRefundMismatch(finance, refund.id, { ...review, expectedVersion: 0 }, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  const result = await resolveRefundMismatch(finance, refund.id, review, key(), null);
  expect(result).toMatchObject({ amountRwf: 22000, verificationFlag: null, version: refund.version + 1 });
  expect(await paymentState()).toBe("REFUNDED");
  expect(await notifications()).toBe(1);
  expect((await db().refundAllocation.findFirstOrThrow({ where: { refundId: refund.id } })).verifiedAmountRwf).toBe(22000n);
  expect(await state()).toBe("CLOSED");
  expect((await receiptBudget(db(), refund.receiptId)).remainingRwf).toBe(0n);
});

it.each([false, true])("records a closed case's shortfall on a separate case (reuse %s)", async (reuse) => {
  const { finance, refund, input, orderId, state, notifications } = await mismatch(21000n);
  const receiptId = refund.receiptId;
  await db().refundCase.update({ where: { id: refund.caseId }, data: { state: "CLOSED", closedAt: now() } });
  const existing = reuse ? await db().refundCase.create({ data: { orderId, receiptId, source: "CANCELLATION", reason } }) : null;
  const result = await resolveRefundMismatch(finance, refund.id, { ...input, resolution: "RECORD_EXTRA_SHORTFALL" }, key(), null);
  expect(result).toMatchObject({ amountRwf: 22000, verificationFlag: null });
  expect(await state()).toBe("CLOSED");
  const gap = await db().refundObligation.findFirstOrThrow({ where: { receiptId, source: "SHORTFALL_PLATFORM" } });
  expect(gap).toMatchObject({ amountRwf: 1000n, platformFundedRwf: 1000n });
  expect(gap.caseId).not.toBe(refund.caseId);
  if (existing) expect(gap.caseId).toBe(existing.id);
  expect(await db().refundCase.findMany({ where: { receiptId } })).toMatchObject([{ state: "CLOSED" }, { state: "CLOSED" }]);
  expect(await db().auditEvent.findFirst({ where: { action: "REFUND_SHORTFALL_RECORDED", entityId: gap.id } }))
    .toMatchObject({ afterSummary: { caseId: gap.caseId, amountRwf: 1000 } });
  expect(await notifications()).toBe(1);
});

// Final fix wave: a mismatch resolved for less than the provider reported, after the case closed.
it.each(["PARTIAL_CANCEL", "RETURN"] as const)(
  "reopens a closed %s case when Finance records that a refund paid back less than reported, and closes it again once the balance is refunded",
  async (source) => {
    let report = 9000n;
    class UnderpayingProvider extends FakePaymentAdapter {
      override async initiateRefund() {
        return { kind: "ACCEPTED", providerStatus: "ACCEPTED" } as const;
      }

      override async getRefund(refundId: string): Promise<RefundStatus> {
        return { kind: "SUCCEEDED", providerStatus: "COMPLETED", currency: "RWF", amountRwf: Number(report), evidence: { ref: refundId, observedAt: now().toISOString() } };
      }
    }
    setAdaptersForTests({ payments: new UnderpayingProvider() });
    // The order is not cancelled: only 10,000 of its 22,000 is owed back, for one cancelled slice or one return.
    const { orderId, receiptId } = await order(source === "RETURN" ? "DELIVERED" : "PAID");
    const finance = await staffIdentity("FINANCE");
    const owing = await db().refundCase.create({ data: { orderId, receiptId, source, reason } });
    await db().refundObligation.create({ data: { caseId: owing.id, orderId, receiptId: receiptId!, source, amountRwf: 10000n, dedupeKey: key() } });
    const pay = async (amountRwf: number, reported: bigint) => {
      report = reported;
      const requested = await requestRefund(finance, { orderId, receiptId: receiptId!, amountRwf, reason }, key(), null);
      await decideRefund(finance, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason }, key(), null);
      await drainJobs();
      await settleAndDrain(10);
      return db().refund.findUniqueOrThrow({ where: { id: requested.id } });
    };
    const caseOf = () => db().refundCase.findUniqueOrThrow({ where: { id: owing.id } });
    const outstanding = () => transaction((tx) => mandatoryOutstandingRwf(tx, receiptId!));
    const reopened = () => db().auditEvent.findMany({ where: { entityId: owing.id, action: REFUND_CASE_REOPENED } });

    // 10,000 approved, the provider reports 9,000: verified as 9,000 paid, 1,000 still owed.
    const first = await pay(10000, 9000n);
    expect(first).toMatchObject({ caseId: owing.id, state: "SUCCEEDED", verificationFlag: "MISMATCH", providerAmountRwf: 9000n });
    expect((await caseOf()).state).toBe("OPEN");
    expect(await outstanding()).toBe(1000n);
    // A second refund pays the 1,000: everything owed is covered and the case closes, the first refund still flagged.
    const second = await pay(1000, 1000n);
    expect(second).toMatchObject({ caseId: owing.id, state: "SUCCEEDED", verificationFlag: null });
    expect((await caseOf()).state).toBe("CLOSED");
    expect(await outstanding()).toBe(0n);
    expect(await reopened()).toHaveLength(0);

    // Finance checks the statement: the first refund paid back only 8,000, less than the provider reported.
    const token = key();
    const review = { expectedVersion: first.version, reference: "statement-B", reason, resolution: "MARK_UNDER_REVIEW_COMPLETE" as const, resolvedAmountRwf: 8000 };
    const result = await resolveRefundMismatch(finance, first.id, review, token, null);
    expect(result).toMatchObject({ amountRwf: 8000, verificationFlag: null, version: first.version + 1 });
    // 1,000 of the debt is uncovered again, so its case is open again: nothing mandatory is left in a closed case.
    expect(await outstanding()).toBeGreaterThan(0n);
    expect(await outstanding()).toBe(1000n);
    expect(await caseOf()).toMatchObject({ state: "OPEN", closedAt: null });
    expect(await db().refundCase.findMany({ where: { receiptId: receiptId! } })).toHaveLength(1);
    expect(await reopened()).toMatchObject([{ actorType: "SYSTEM", beforeSummary: { state: "CLOSED" }, afterSummary: { state: "OPEN", outstandingRwf: 1000 } }]);
    // A replay changes nothing more.
    expect(await resolveRefundMismatch(finance, first.id, review, token, null)).toEqual(result);
    expect(await reopened()).toHaveLength(1);

    // The follow-up refund settles the balance on the reopened case, which closes again.
    const third = await pay(1000, 1000n);
    expect(third).toMatchObject({ caseId: owing.id, state: "SUCCEEDED", verificationFlag: null });
    expect(await outstanding()).toBe(0n);
    expect((await caseOf()).state).toBe("CLOSED");
    expect((await caseOf()).closedAt).not.toBeNull();
    expect(await db().refundCase.count({ where: { receiptId: receiptId!, state: "OPEN" } })).toBe(0);
    expect(await reopened()).toHaveLength(1);
    expect((await receiptBudget(db(), receiptId!)).remainingRwf).toBe(12000n);
  },
);

it("leaves a closed case closed when a mismatch resolution uncovers nothing mandatory", async () => {
  // A discretionary refund's case owes nothing specific: a lower recorded amount reopens nothing.
  const { finance, refund, input } = await mismatch(21000n, { discretionary: true });
  await db().refundCase.update({ where: { id: refund.caseId }, data: { state: "CLOSED", closedAt: now() } });
  await resolveRefundMismatch(finance, refund.id, { ...input, resolution: "MARK_UNDER_REVIEW_COMPLETE", resolvedAmountRwf: 20000 }, key(), null);
  expect((await db().refundCase.findUniqueOrThrow({ where: { id: refund.caseId } })).state).toBe("CLOSED");
  expect(await db().auditEvent.count({ where: { action: REFUND_CASE_REOPENED } })).toBe(0);
});

it("records an explicitly confirmed overpayment within the remaining receipt budget", async () => {
  const { finance, refund, input, paymentState, notifications } = await mismatch(21000n, { approved: 20000 });
  expect((await receiptBudget(db(), refund.receiptId)).remainingRwf).toBe(2000n);
  const result = await resolveRefundMismatch(finance, refund.id, {
    ...input, resolution: "MARK_UNDER_REVIEW_COMPLETE", resolvedAmountRwf: 21000,
  }, key(), null);
  expect(result).toMatchObject({ amountRwf: 21000, verificationFlag: null, version: refund.version + 1 });
  expect((await receiptBudget(db(), refund.receiptId)).remainingRwf).toBe(1000n);
  expect(await paymentState()).toBe("PARTIALLY_REFUNDED");
  expect(await notifications()).toBe(1);
});

it.each(["ACCEPT_PROVIDER_AMOUNT", "MARK_UNDER_REVIEW_COMPLETE"] as const)("rolls back an over-budget %s without clearing the mismatch", async (resolution) => {
  const { finance, refund, input } = await mismatch(23000n);
  await expect(resolveRefundMismatch(finance, refund.id, { ...input, resolution, resolvedAmountRwf: 23000 }, key(), null))
    .rejects.toMatchObject({ code: "REFUND_LIMIT", message: expect.stringContaining("outside the app") });
  expect(await db().refund.findUnique({ where: { id: refund.id } })).toMatchObject({ amountRwf: refund.amountRwf, verificationFlag: "MISMATCH", version: refund.version });
  expect(await db().auditEvent.count({ where: { action: "REFUND_MISMATCH_RESOLVED" } })).toBe(0);
});

it("serializes competing keys so only one resolution, notification and shortfall commit", async () => {
  const { finance, refund, input, notifications } = await mismatch(21000n, { owed: true });
  const resolve = () => resolveRefundMismatch(finance, refund.id, { ...input, resolution: "RECORD_EXTRA_SHORTFALL" }, key(), null);
  const results = await Promise.allSettled([resolve(), resolve()]);
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: "fulfilled", value: expect.objectContaining({ version: refund.version + 1, verificationFlag: null }) }),
    expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "VERSION_CONFLICT" }) }),
  ]));
  expect(await db().refundObligation.count({ where: { caseId: refund.caseId, source: "SHORTFALL_PLATFORM" } })).toBe(1);
  expect(await db().auditEvent.count({ where: { action: "REFUND_MISMATCH_RESOLVED", entityId: refund.id } })).toBe(1);
  expect(await notifications()).toBe(1);
});

type Refusal = {
  name: string;
  reported?: bigint | null;
  setup?: "pending" | "unflagged" | "covered" | "goodwill";
  change: Partial<Parameters<typeof resolveRefundMismatch>[2]>;
  code?: "ACTION_NOT_ALLOWED";
  message?: string;
};

const refusals: Refusal[] = [
  { name: "refund not succeeded", setup: "pending", change: {}, code: "ACTION_NOT_ALLOWED" },
  { name: "refund without mismatch", setup: "unflagged", change: {}, code: "ACTION_NOT_ALLOWED" },
  { name: "confirmation differing from provider", change: { resolvedAmountRwf: 20000 } },
  { name: "unreadable evidence without amount", reported: null, change: {} },
  { name: "review without amount for unreadable evidence", reported: null, change: { resolution: "MARK_UNDER_REVIEW_COMPLETE" } },
  { name: "review without amount for overpayment", reported: 23000n, change: { resolution: "MARK_UNDER_REVIEW_COMPLETE" } },
  { name: "review above verified underpayment", change: { resolution: "MARK_UNDER_REVIEW_COMPLETE", resolvedAmountRwf: 22000 } },
  { name: "shortfall without underpayment", reported: 23000n, change: { resolution: "RECORD_EXTRA_SHORTFALL" }, code: "ACTION_NOT_ALLOWED" },
  { name: "zero paid", reported: null, change: { resolvedAmountRwf: 0 } },
  { name: "already covered", setup: "covered", change: { resolution: "RECORD_EXTRA_SHORTFALL" }, code: "ACTION_NOT_ALLOWED", message: "already covered" },
  { name: "negative amount", reported: null, change: { resolvedAmountRwf: -1 } },
  { name: "fractional amount", reported: null, change: { resolvedAmountRwf: 1.5 } },
  { name: "unsafe reason", change: { reason: "Account " + "1".repeat(12) } },
  { name: "mobile number in reference", change: { reference: "ref (+250) 7-" + "8".repeat(8) } },
  { name: "oversized reference", change: { reference: "A".repeat(121) } },
  { name: "pure goodwill shortfall", setup: "goodwill", change: { resolution: "RECORD_EXTRA_SHORTFALL" }, code: "ACTION_NOT_ALLOWED", message: "discretionary refund" },
];

it.each(refusals)("refuses $name without changing the refund", async ({ reported = 21000n, setup, change, code = "VALIDATION_ERROR", message }) => {
  const { finance, refund, input, orderId, notifications } = await mismatch(reported, { owed: setup === "covered", discretionary: setup === "goodwill" });
  const where = { id: refund.id };
  if (setup === "pending") await db().refund.update({ where, data: { state: "PENDING" } });
  if (setup === "unflagged") await db().refund.update({ where, data: { verificationFlag: null } });
  if (setup === "covered") await db().refundObligation.create({
    data: { caseId: refund.caseId, orderId, receiptId: refund.receiptId, source: "SHORTFALL_PLATFORM", amountRwf: 1000n, platformFundedRwf: 1000n, dedupeKey: key() },
  });
  const snapshot = () => db().refund.findUniqueOrThrow({ where, select: { verificationFlag: true, version: true, amountRwf: true, resolutionReference: true } });
  const before = await snapshot();
  await expect(resolveRefundMismatch(finance, refund.id, { ...input, resolution: "ACCEPT_PROVIDER_AMOUNT", ...change }, key(), null))
    .rejects.toMatchObject({ code, ...(message && { message: expect.stringContaining(message) }) });
  expect(await snapshot()).toEqual(before);
  expect(await notifications()).toBe(0);
  expect(await db().auditEvent.count({ where: { entityId: refund.id, action: "REFUND_MISMATCH_RESOLVED" } })).toBe(0);
});

it("accepts a standalone UUID reference that contains a phone-like digit sequence", async () => {
  const { finance, refund, input } = await mismatch(21000n);
  const reference = "12345678-0788-4234-81ab-123456789abc";
  await resolveRefundMismatch(finance, refund.id, { ...input, resolution: "ACCEPT_PROVIDER_AMOUNT", reference }, key(), null);
  expect((await db().refund.findUniqueOrThrow({ where: { id: refund.id } })).resolutionReference).toBe(reference);
});

it("alerts only for recent, uncleared skipped earnings", async () => {
  const { vendorOrderIds } = await order();
  const where = { id: vendorOrderIds[0]! };
  const skippedAt = now();
  await db().vendorOrder.update({ where, data: { earningsSkippedAt: skippedAt } });
  let at = skippedAt.getTime() + RECENT_ALERT_SECONDS * 1000;
  const restore = setClockForTests(() => new Date(at));
  try {
    expect(await opsSummary()).toMatchObject({ vendorEarningsSkipped: 1, alerts: expect.arrayContaining(["VENDOR_EARNINGS_SKIPPED"]) });
    at += 1;
    const expired = await opsSummary();
    expect(expired.vendorEarningsSkipped).toBe(0);
    expect(expired.alerts).not.toContain("VENDOR_EARNINGS_SKIPPED");
  } finally {
    restore();
  }
  await db().vendorOrder.update({ where, data: { earningsSkippedAt: now() } });
  expect((await opsSummary()).vendorEarningsSkipped).toBe(1);
  await db().vendorOrder.update({ where, data: { earningsSkippedAt: null } });
  expect((await opsSummary()).alerts).not.toContain("VENDOR_EARNINGS_SKIPPED");
});

it("allows only ADMIN to change current third-party visibility and queues one seller sync per flip", async () => {
  const { sellerIds } = await order();
  const id = sellerIds[0]!;
  const admin = await staffIdentity("ADMIN");
  const seller = await db().seller.findUniqueOrThrow({ where: { id } });
  const input = { expectedVersion: seller.version, visible: true, reason };
  await expect(setSellerVisibleToShoppers(await staffIdentity("FINANCE"), id, input, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
  const token = key();
  const show = () => setSellerVisibleToShoppers(admin, id, input, token, null);
  const shown = await show();
  expect(shown).toEqual({ sellerId: id, version: seller.version + 1, visibleToShoppers: true });
  expect(await show()).toEqual(shown);
  await expect(setSellerVisibleToShoppers(admin, id, input, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  const noOpKey = key();
  const noOp = () => setSellerVisibleToShoppers(admin, id, { ...input, expectedVersion: shown.version }, noOpKey, null);
  expect(await noOp()).toEqual(shown);
  const audits = () => db().auditEvent.findMany({ where: { entityId: id, action: "SELLER_VISIBILITY_CHANGED" } });
  expect(await audits()).toMatchObject([{
    actorId: admin.staffId, reason, beforeSummary: { version: seller.version, visibleToShoppers: false }, afterSummary: { version: shown.version, visibleToShoppers: true },
  }]);
  const hidden = await setSellerVisibleToShoppers(admin, id, { ...input, expectedVersion: shown.version, visible: false }, key(), null);
  expect(hidden).toEqual({ sellerId: id, version: shown.version + 1, visibleToShoppers: false });
  expect(await show()).toEqual(hidden);
  expect(await noOp()).toEqual(hidden);
  expect(await audits()).toHaveLength(2);
  const jobs = await db().outboxJob.findMany({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: id } });
  expect(jobs).toHaveLength(2);
  for (const job of jobs) expect(job.payload).toMatchObject({ scope: { kind: "SELLER", sellerId: id } });
});

it("refuses publication of unapproved sellers and excludes the first-party shop", async () => {
  const { sellerIds } = await order();
  const admin = await staffIdentity("ADMIN");
  const draft = await db().seller.update({ where: { id: sellerIds[0]! }, data: { status: "DRAFT" } });
  const first = await db().seller.findFirstOrThrow({ where: { type: "FIRST_PARTY" } });
  const publish = (shop: { id: string; version: number }) =>
    setSellerVisibleToShoppers(admin, shop.id, { visible: true, expectedVersion: shop.version, reason }, key(), null);
  await expect(publish(draft)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  await expect(publish(first)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await db().auditEvent.count({ where: { action: "SELLER_VISIBILITY_CHANGED" } })).toBe(0);
});
