import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { db } from "@/server/db";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { FakePaymentAdapter } from "@/adapters/payments/fake";
import type { RefundStatus } from "@/adapters/payments/types";
import { setAdaptersForTests } from "@/adapters/registry";
import { now } from "@/modules/shared/clock";
import { opsSummary } from "@/modules/ops/summary";
import { reservePayout } from "@/modules/payouts/payouts";
import { issuePayoutDestinationStepUp, updateVendorPayoutDestination, verifyPayoutDestination } from "@/modules/payouts/destination";
import { requireEligibleVendorContext } from "@/modules/vendors/identity";
import { saveVendorOnboardingDraft } from "@/modules/vendors/onboarding";
import { setSellerVisibleToShoppers } from "@/modules/staff/vendors";
import { resolveRefundMismatch } from "@/modules/refunds/mismatch";
import { decideRefund, receiptBudget, requestRefund } from "@/modules/refunds/refunds";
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
async function mismatch(providerAmountRwf: bigint | null, owed = false) {
  class MismatchProvider extends FakePaymentAdapter {
    // The seeded receipt has no deposit in the simulator. Script both provider calls.
    override async initiateRefund() {
      return { kind: "ACCEPTED", providerStatus: "ACCEPTED" } as const;
    }

    override async getRefund(refundId: string): Promise<RefundStatus> {
      return {
        kind: "SUCCEEDED", providerStatus: "COMPLETED", currency: "RWF",
        amountRwf: providerAmountRwf === null ? null : Number(providerAmountRwf),
        evidence: { ref: refundId, observedAt: now().toISOString() },
      };
    }
  }
  setAdaptersForTests({ payments: new MismatchProvider() });
  const { orderId, receiptId } = await order();
  const finance = await staffIdentity("FINANCE");
  const c = await db().refundCase.create({ data: { orderId, receiptId, source: "CANCELLATION", reason } });
  if (owed) await db().refundObligation.create({ data: { caseId: c.id, orderId, receiptId: receiptId!, source: "FULL_CANCEL", amountRwf: 22000n, dedupeKey: key() } });
  const requested = await requestRefund(finance, { orderId, receiptId: receiptId!, amountRwf: 22000, reason }, key(), null);
  await decideRefund(finance, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason }, key(), null);
  await drainJobs();
  await settleAndDrain(10);
  const refund = await db().refund.findUniqueOrThrow({ where: { id: requested.id } });
  expect(refund).toMatchObject({ state: "SUCCEEDED", verificationFlag: "MISMATCH", providerAmountRwf });
  const state = async () => (await db().refundCase.findUniqueOrThrow({ where: { id: refund.caseId } })).state;
  expect(await state()).toBe("OPEN");
  const input = { expectedVersion: refund.version, reference: "statement-A", reason };
  return { finance, refund, state, input, orderId };
}

it.each([false, true])("records only the unpaid difference outside the provider budget (owed obligations %s)", async (owed) => {
  const { finance, refund, state, input, orderId } = await mismatch(21000n, owed);
  const token = key();
  const resolve = () => resolveRefundMismatch(finance, refund.id, { ...input, resolution: "RECORD_EXTRA_SHORTFALL" }, token, null);
  await resolve();
  await resolve();
  expect(await state()).toBe("CLOSED");
  expect(await db().refundObligation.findMany({ where: { caseId: refund.caseId, source: "SHORTFALL_PLATFORM" }, select: { amountRwf: true, platformFundedRwf: true } }))
    .toEqual([{ amountRwf: 1000n, platformFundedRwf: 1000n }]);
  expect((await receiptBudget(db(), refund.receiptId)).remainingRwf).toBe(0n);
  await expect(requestRefund(finance, { orderId, receiptId: refund.receiptId, amountRwf: 1, reason }, key(), null)).rejects.toMatchObject({ code: "REFUND_LIMIT" });
  expect(await db().auditEvent.count({ where: { action: "REFUND_MISMATCH_RESOLVED", entityId: refund.id } })).toBe(1);
});

it("accepts a lower provider amount and keeps a cancellation open for the unpaid balance", async () => {
  const { finance, refund, state, input } = await mismatch(21000n);
  await resolveRefundMismatch(finance, refund.id, { ...input, resolution: "ACCEPT_PROVIDER_AMOUNT" }, key(), null);
  expect(await state()).toBe("OPEN");
  expect((await receiptBudget(db(), refund.receiptId)).remainingRwf).toBe(1000n);
  expect(await db().refund.findUnique({ where: { id: refund.id } })).toMatchObject({ verificationFlag: null, version: refund.version + 1, resolutionReference: input.reference });
});

it("finishes review of unreadable evidence with Finance confirmation and verifies the allocations", async () => {
  const { finance, refund, state, input } = await mismatch(null, true);
  const review = { ...input, resolution: "MARK_UNDER_REVIEW_COMPLETE" as const, resolvedAmountRwf: 22000 };
  await expect(resolveRefundMismatch(await staffIdentity("SUPPORT"), refund.id, review, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(resolveRefundMismatch(finance, refund.id, { ...review, reference: " " }, key(), null)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await expect(resolveRefundMismatch(finance, refund.id, { ...review, expectedVersion: 0 }, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  await resolveRefundMismatch(finance, refund.id, review, key(), null);
  expect((await db().refundAllocation.findFirstOrThrow({ where: { refundId: refund.id } })).verifiedAmountRwf).toBe(22000n);
  expect(await state()).toBe("CLOSED");
  expect((await receiptBudget(db(), refund.receiptId)).remainingRwf).toBe(0n);
});

it("rolls back an over-budget provider amount without clearing the mismatch", async () => {
  const { finance, refund, input } = await mismatch(23000n);
  await expect(resolveRefundMismatch(finance, refund.id, { ...input, resolution: "ACCEPT_PROVIDER_AMOUNT" }, key(), null)).rejects.toMatchObject({ code: "REFUND_LIMIT" });
  expect(await db().refund.findUnique({ where: { id: refund.id } })).toMatchObject({ verificationFlag: "MISMATCH", version: refund.version });
  expect(await db().auditEvent.count({ where: { action: "REFUND_MISMATCH_RESOLVED" } })).toBe(0);
});

it("alerts until skipped earnings are cleared", async () => {
  const { vendorOrderIds } = await order();
  const where = { id: vendorOrderIds[0]! };
  await db().vendorOrder.update({ where, data: { earningsSkippedAt: now() } });
  expect(await opsSummary()).toMatchObject({ vendorEarningsSkipped: 1, alerts: expect.arrayContaining(["VENDOR_EARNINGS_SKIPPED"]) });
  await db().vendorOrder.update({ where, data: { earningsSkippedAt: null } });
  expect((await opsSummary()).alerts).not.toContain("VENDOR_EARNINGS_SKIPPED");
});

it("allows only ADMIN to change current third-party visibility and queues one seller sync per flip", async () => {
  const { sellerIds } = await order();
  const id = sellerIds[0]!;
  const admin = await staffIdentity("ADMIN");
  const input = { expectedVersion: 1, visible: true, reason };
  await expect(setSellerVisibleToShoppers(await staffIdentity("FINANCE"), id, input, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
  const token = key();
  await setSellerVisibleToShoppers(admin, id, input, token, null);
  await setSellerVisibleToShoppers(admin, id, input, token, null);
  await expect(setSellerVisibleToShoppers(admin, id, input, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  expect((await db().seller.findUniqueOrThrow({ where: { id } })).visibleToShoppers).toBe(true);
  await setSellerVisibleToShoppers(admin, id, { ...input, expectedVersion: 2 }, key(), null);
  await setSellerVisibleToShoppers(admin, id, { ...input, expectedVersion: 3, visible: false }, key(), null);
  expect((await db().seller.findUniqueOrThrow({ where: { id } })).visibleToShoppers).toBe(false);
  const jobs = await db().outboxJob.findMany({ where: { type: "MEDIA_PUBLIC_SYNC_BATCH", entityId: id } });
  expect(jobs).toHaveLength(2);
  for (const job of jobs) expect(job.payload).toMatchObject({ scope: { kind: "SELLER", sellerId: id } });
});
