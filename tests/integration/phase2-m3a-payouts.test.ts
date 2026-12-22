import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { decryptField, encryptField } from "@/server/crypto";
import { postDeliveryEarnings } from "@/modules/ledger/earnings";
import { sellerBalances } from "@/modules/ledger/ledger";
import { lockOrderAggregate, lockPayout } from "@/modules/shared/locks";
import { now } from "@/modules/shared/clock";
import { runDueJobs } from "@/modules/jobs/worker";
import { DEFERRED_JOB_TYPES } from "@/modules/jobs/deferred";
import type { ClaimedJob } from "@/modules/jobs/outbox";
import {
  PayoutRefusal,
  approvePayout,
  handleVendorPayoutExecute,
  invalidateDraftPayouts,
  reservePayout,
  resolvePayout,
  type PayoutRefusalCode,
  type PayoutView,
} from "@/modules/payouts/payouts";
import type { StaffIdentity } from "@/modules/staff/identity";
import { captureSql, explainPlan, planReadsIndex, seedThirdPartyOrder, staffIdentity } from "./vendor-helpers";
import { advanceSeconds, key, ownerQuery, resetDatabase, seedShop } from "./harness";

// Phase 2 M3a Task 9: Finance payouts. A seller is never paid twice and never paid early: the
// payout and its debit are written together under the seller lock, approval is dual control,
// and a failed or cancelled payout is reversed exactly once.

const HOUR = 3_600_000;

let finance: StaffIdentity;
let finance2: StaffIdentity;

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  finance = await staffIdentity("FINANCE");
  finance2 = await staffIdentity("FINANCE");
});

/** A third-party seller with `subtotalRwf` delivered (net of the default 10% commission) and the hold already over. */
async function maturedSeller(subtotalRwf = 20_000n, opts: { mature?: boolean } = {}) {
  const seeded = await seedThirdPartyOrder({
    sellers: [{ subtotalRwf, lines: [{ quantity: 1, unitPriceRwf: subtotalRwf }] }],
    state: "DISPATCHED",
    paid: true,
  });
  await transaction(async (tx) => {
    await lockOrderAggregate(tx, seeded.orderId);
    await postDeliveryEarnings(tx, seeded.orderId, now());
  });
  if (opts.mature ?? true) advanceSeconds(169 * 3_600);
  const sellerId = seeded.sellerIds[0]!;
  await giveDestination(sellerId);
  return { sellerId, orderId: seeded.orderId, vendorOrderId: seeded.vendorOrderIds[0]! };
}

/** A payout destination changed 72 hours ago and verified 60 hours ago (so the cooldown is over). */
async function giveDestination(sellerId: string, patch: Record<string, unknown> = {}) {
  const at = now().getTime();
  await db().seller.update({
    where: { id: sellerId },
    data: {
      payoutMethod: "MTN_MOMO_RWA",
      payoutDestinationEncrypted: encryptField("0788 123 457"),
      payoutDestinationMasked: "0788 ••• 457",
      payoutAccountHolderName: "Test Owner",
      payoutDestinationVersion: 1,
      payoutAccountUpdatedAt: new Date(at - 72 * HOUR),
      payoutDestinationVerifiedAt: new Date(at - 60 * HOUR),
      ...patch,
    },
  });
}

const reserve = (sellerId: string, amountRwf?: number, staff = finance) =>
  reservePayout(staff, { sellerId, ...(amountRwf === undefined ? {} : { amountRwf }) }, key(), null);

const approve = (payout: PayoutView, staff = finance2, soloApprovalNote?: string) =>
  approvePayout(staff, payout.id, { expectedVersion: payout.version, ...(soloApprovalNote ? { soloApprovalNote } : {}) }, key(), null);

const resolve = (payout: PayoutView, outcome: "PAID" | "FAILED" | "NEEDS_REVIEW" | "CANCELLED", extra: { providerReference?: string; note?: string } = {}, staff = finance) =>
  resolvePayout(staff, payout.id, { expectedVersion: payout.version, outcome, note: "Checked with the shop", ...extra }, key(), null);

async function refusal(promise: Promise<unknown>, code: PayoutRefusalCode) {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error, `expected ${code}`).toBeInstanceOf(PayoutRefusal);
  expect((error as PayoutRefusal).payoutCode).toBe(code);
}

const balance = (sellerId: string) => transaction((tx) => sellerBalances(tx, sellerId));
const entries = (sellerId: string, type: "PAYOUT_DEBIT" | "PAYOUT_REVERSAL") => db().vendorLedgerEntry.findMany({ where: { sellerId, type } });
const payoutRows = (sellerId: string) => db().vendorPayout.findMany({ where: { sellerId } });

describe("reservePayout", () => {
  it("writes a draft payout and its debit together", async () => {
    const { sellerId } = await maturedSeller();
    expect(await balance(sellerId)).toEqual({ maturedRwf: 18_000n, pendingRwf: 0n, totalRwf: 18_000n });

    const payout = await reserve(sellerId);
    expect(payout).toMatchObject({ sellerId, state: "DRAFT", adapter: "MANUAL_FINANCE", amountRwf: 18_000n, destinationVersion: 1, destinationMasked: "0788 ••• 457", createdByStaffId: finance.staffId, version: 1 });
    const [debit] = await entries(sellerId, "PAYOUT_DEBIT");
    expect(debit).toMatchObject({ amountRwf: -18_000n, vendorPayoutId: payout.id, dedupeKey: `payout-debit:${payout.id}` });
    expect(await balance(sellerId)).toEqual({ maturedRwf: 0n, pendingRwf: 0n, totalRwf: 0n });

    // The destination is kept as it was, so a later change cannot redirect the money.
    const stored = await db().vendorPayout.findUniqueOrThrow({ where: { id: payout.id } });
    expect(JSON.parse(decryptField(stored.destinationSnapshotEncrypted))).toEqual({
      method: "MTN_MOMO_RWA", destination: "0788 123 457", accountHolderName: "Test Owner", version: 1,
    });
    expect(await db().auditEvent.count({ where: { entityType: "vendor_payout", entityId: payout.id, action: "PAYOUT_RESERVED" } })).toBe(1);
  });

  it("a replay with the same key returns the same payout and one debit", async () => {
    const { sellerId } = await maturedSeller();
    const replayKey = key();
    const first = await reservePayout(finance, { sellerId }, replayKey, null);
    const second = await reservePayout(finance, { sellerId }, replayKey, null);
    expect(second.id).toBe(first.id);
    expect(await payoutRows(sellerId)).toHaveLength(1);
    expect(await entries(sellerId, "PAYOUT_DEBIT")).toHaveLength(1);
  });

  it("two concurrent reservations → one payout, one debit", async () => {
    const { sellerId } = await maturedSeller();
    const results = await Promise.allSettled([reserve(sellerId), reserve(sellerId, undefined, finance2)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const [lost] = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(lost!.reason).toBeInstanceOf(PayoutRefusal);
    expect((lost!.reason as PayoutRefusal).payoutCode).toBe("PAYOUT_OUTSTANDING");
    expect(await payoutRows(sellerId)).toHaveLength(1);
    expect(await entries(sellerId, "PAYOUT_DEBIT")).toHaveLength(1);
    expect((await balance(sellerId)).maturedRwf).toBe(0n);
  });

  it("each refusal code in order", async () => {
    const { sellerId } = await maturedSeller();
    const first = await reserve(sellerId);

    // 1. An outstanding payout is reported before everything else, whatever else is wrong.
    await db().seller.update({ where: { id: sellerId }, data: { payoutHoldActive: true, payoutDestinationEncrypted: null } });
    await refusal(reserve(sellerId), "PAYOUT_OUTSTANDING");
    await resolve(first, "CANCELLED");
    // The cancel put the money back; now each remaining rule, in order.
    // 2. On hold, while the destination is also missing.
    await refusal(reserve(sellerId), "PAYOUT_ON_HOLD");
    await db().seller.update({ where: { id: sellerId }, data: { payoutHoldActive: false } });
    // 3. Destination missing.
    await refusal(reserve(sellerId), "PAYOUT_DESTINATION_MISSING");
    // 4. Changed 1 hour ago (also unverified): the cooldown is reported first.
    await giveDestination(sellerId, { payoutAccountUpdatedAt: new Date(now().getTime() - HOUR), payoutDestinationVerifiedAt: null });
    await refusal(reserve(sellerId), "PAYOUT_COOLDOWN");
    // 5. Old enough but never verified, then verified before the last change.
    await giveDestination(sellerId, { payoutDestinationVerifiedAt: null });
    await refusal(reserve(sellerId), "PAYOUT_DESTINATION_UNVERIFIED");
    await giveDestination(sellerId, { payoutDestinationVerifiedAt: new Date(now().getTime() - 100 * HOUR) });
    await refusal(reserve(sellerId), "PAYOUT_DESTINATION_UNVERIFIED");
    // 6. All clear: the payout goes through.
    await giveDestination(sellerId);
    const ok = await reserve(sellerId);
    expect(ok.state).toBe("DRAFT");
  });

  it("the cooldown is exactly 24 hours", async () => {
    const { sellerId } = await maturedSeller();
    await giveDestination(sellerId, { payoutAccountUpdatedAt: new Date(now().getTime() - 24 * HOUR + 60_000), payoutDestinationVerifiedAt: new Date(now().getTime()) });
    await refusal(reserve(sellerId), "PAYOUT_COOLDOWN");
    advanceSeconds(120);
    expect((await reserve(sellerId)).state).toBe("DRAFT");
  });

  it("below the minimum is refused, whether the balance or the amount is small", async () => {
    const small = await maturedSeller(4_000n); // net 3,600, minimum 5,000
    await refusal(reserve(small.sellerId), "PAYOUT_BELOW_MINIMUM");
    const { sellerId } = await maturedSeller();
    await refusal(reserve(sellerId, 4_999), "PAYOUT_BELOW_MINIMUM");
    expect((await reserve(sellerId, 5_000)).amountRwf).toBe(5_000n);
  });

  it("over-balance refused; pending earnings not payable", async () => {
    const { sellerId } = await maturedSeller(20_000n, { mature: false });
    expect(await balance(sellerId)).toMatchObject({ maturedRwf: 0n, pendingRwf: 18_000n });
    // Pending money is not payable, however much is asked for.
    await refusal(reserve(sellerId), "PAYOUT_BELOW_MINIMUM");
    await refusal(reserve(sellerId, 18_000), "PAYOUT_BELOW_MINIMUM");
    expect(await payoutRows(sellerId)).toHaveLength(0);

    advanceSeconds(169 * 3_600);
    await refusal(reserve(sellerId, 18_001), "PAYOUT_OVER_BALANCE");
    expect(await payoutRows(sellerId)).toHaveLength(0);
    expect(await entries(sellerId, "PAYOUT_DEBIT")).toHaveLength(0);
    // Part of the balance can be paid; the rest stays available.
    const partial = await reserve(sellerId, 10_000);
    expect(partial.amountRwf).toBe(10_000n);
    expect((await balance(sellerId)).maturedRwf).toBe(8_000n);
  });

  it("is for third-party sellers with the payouts capability only", async () => {
    const { sellerId } = await maturedSeller();
    const ops = await staffIdentity("OPERATIONS");
    await expect(reserve(sellerId, undefined, ops)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const firstParty = (await db().seller.findFirstOrThrow({ where: { type: "FIRST_PARTY" } })).id;
    await expect(reserve(firstParty)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(reserve(randomUUID())).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(reserve(sellerId, 0)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("the outstanding-payout lookup can use the one-outstanding-per-seller index", async () => {
    // Task 11 regression: Prisma sent the states as CAST($n::text AS "PayoutState"), which the
    // planner cannot fold, so it could never prove the partial index's WHERE state IN (...).
    const { sellerId } = await maturedSeller();
    await reserve(sellerId);
    const { queries, error } = await captureSql(() => reserve(sellerId)); // refused right after the lookup
    expect(error).toBeInstanceOf(PayoutRefusal);
    expect((error as PayoutRefusal).payoutCode).toBe("PAYOUT_OUTSTANDING");
    const lookups = queries.filter((c) => /FROM "?commerce"?\."?vendor_payouts"?/.test(c.query) && !/FOR UPDATE|INSERT/.test(c.query));
    expect(lookups).toHaveLength(1);
    // A handful of rows: sequential scans are switched off so the plan shows which index the query can use.
    const plan = await explainPlan(lookups[0]!, ["enable_seqscan = off"]);
    expect(planReadsIndex(plan, "vendor_payouts_one_outstanding_per_seller"), plan.text).toBe(true);
  });
});

describe("approvePayout", () => {
  it("moves a draft to PROCESSING and queues the execute job", async () => {
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId);
    const approved = await approve(draft);
    expect(approved).toMatchObject({ state: "PROCESSING", approvedByStaffId: finance2.staffId, soloApprovalNote: null, version: 2 });
    expect(approved.approvedAt).not.toBeNull();
    const jobs = await db().outboxJob.findMany({ where: { type: "VENDOR_PAYOUT_EXECUTE" } });
    expect(jobs).toMatchObject([{ entityId: draft.id, uniqueIntentKey: `vendor-payout-execute:${draft.id}`, state: "READY" }]);
  });

  it("a stale version and a payout that is not a draft are refused", async () => {
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId);
    await expect(approvePayout(finance2, draft.id, { expectedVersion: 7 }, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    const approved = await approve(draft);
    await refusal(approve(approved, finance), "PAYOUT_NOT_DRAFT");
    await expect(approvePayout(finance2, randomUUID(), { expectedVersion: 1 }, key(), null)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("same approver refused when two finance staff exist", async () => {
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId);
    // A solo note does not help: two people can execute payouts.
    await refusal(approvePayout(finance, draft.id, { expectedVersion: 1, soloApprovalNote: "I am sure" }, key(), null), "PAYOUT_SAME_APPROVER");
    expect((await db().vendorPayout.findUniqueOrThrow({ where: { id: draft.id } })).state).toBe("DRAFT");
    expect((await approve(draft, finance2)).state).toBe("PROCESSING");
  });

  it("an inactive colleague does not count as a second approver", async () => {
    await db().staffMember.update({ where: { id: finance2.staffId }, data: { isActive: false } });
    const admin = await staffIdentity("ADMIN");
    await db().staffMember.update({ where: { id: finance.staffId }, data: { isActive: false } });
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId, undefined, admin);
    expect((await approve(draft, admin, "Only administrator on duty")).state).toBe("PROCESSING");
  });

  it("solo ADMIN approval needs a note", async () => {
    await db().staffMember.updateMany({ where: { id: { in: [finance.staffId, finance2.staffId] } }, data: { isActive: false } });
    const admin = await staffIdentity("ADMIN");
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId, undefined, admin);
    await refusal(approvePayout(admin, draft.id, { expectedVersion: 1 }, key(), null), "PAYOUT_SOLO_NOTE_REQUIRED");
    await refusal(approvePayout(admin, draft.id, { expectedVersion: 1, soloApprovalNote: "   " }, key(), null), "PAYOUT_SOLO_NOTE_REQUIRED");
    const approved = await approvePayout(admin, draft.id, { expectedVersion: 1, soloApprovalNote: "Only administrator on duty this week" }, key(), null);
    expect(approved).toMatchObject({ state: "PROCESSING", approvedByStaffId: admin.staffId, soloApprovalNote: "Only administrator on duty this week" });
    const audited = await db().auditEvent.findFirstOrThrow({ where: { entityId: draft.id, action: "PAYOUT_APPROVED" } });
    expect(audited.reason).toBe("Only administrator on duty this week");
  });

  it("a lone FINANCE member cannot approve their own payout", async () => {
    await db().staffMember.update({ where: { id: finance2.staffId }, data: { isActive: false } });
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId);
    await refusal(approvePayout(finance, draft.id, { expectedVersion: 1, soloApprovalNote: "No one else is here" }, key(), null), "PAYOUT_SOLO_ADMIN_ONLY");
  });
});

describe("resolvePayout", () => {
  async function processing(subtotalRwf = 20_000n) {
    const seller = await maturedSeller(subtotalRwf);
    const draft = await reserve(seller.sellerId);
    return { ...seller, payout: await approve(draft) };
  }

  it("PAID needs a reference and keeps the debit", async () => {
    const { sellerId, payout } = await processing();
    await refusal(resolve(payout, "PAID"), "PAYOUT_REFERENCE_REQUIRED");
    await refusal(resolve(payout, "PAID", { providerReference: "  " }), "PAYOUT_REFERENCE_REQUIRED");
    const paid = await resolve(payout, "PAID", { providerReference: "MTN-TRANSFER-5521" });
    expect(paid).toMatchObject({ state: "PAID", providerReference: "MTN-TRANSFER-5521", version: 3 });
    expect(paid.resolvedAt).not.toBeNull();
    expect(await entries(sellerId, "PAYOUT_REVERSAL")).toHaveLength(0);
    expect((await balance(sellerId)).totalRwf).toBe(0n);
  });

  it("failed payout reversed exactly once under replay and race", async () => {
    const { sellerId, payout } = await processing();
    const sameKey = key();
    const input = { expectedVersion: payout.version, outcome: "FAILED" as const, note: "The transfer bounced" };
    // Five calls at once: three different keys, and the same key twice.
    const settled = await Promise.allSettled([
      resolvePayout(finance, payout.id, input, key(), null),
      resolvePayout(finance2, payout.id, input, key(), null),
      resolvePayout(finance, payout.id, input, sameKey, null),
      resolvePayout(finance, payout.id, input, sameKey, null),
      resolvePayout(finance, payout.id, input, key(), null),
    ]);
    expect(settled.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
    for (const result of settled) expect((result as PromiseFulfilledResult<PayoutView>).value).toMatchObject({ id: payout.id, state: "FAILED", version: 3 });

    const reversals = await entries(sellerId, "PAYOUT_REVERSAL");
    expect(reversals).toHaveLength(1);
    expect(reversals[0]).toMatchObject({ amountRwf: 18_000n, dedupeKey: `payout-reversal:${payout.id}`, vendorPayoutId: payout.id });
    expect(await balance(sellerId)).toEqual({ maturedRwf: 18_000n, pendingRwf: 0n, totalRwf: 18_000n });
    expect(await db().auditEvent.count({ where: { entityId: payout.id, action: "PAYOUT_FAILED" } })).toBe(1);

    // Later replays (the old key, a new key, a stale version) return the same result and write nothing.
    const again = await resolvePayout(finance, payout.id, input, sameKey, null);
    const fresh = await resolvePayout(finance2, payout.id, { ...input, expectedVersion: 99 }, key(), null);
    expect(again).toMatchObject({ state: "FAILED", version: 3 });
    expect(fresh).toMatchObject({ state: "FAILED", version: 3 });
    expect(await entries(sellerId, "PAYOUT_REVERSAL")).toHaveLength(1);
    expect((await db().vendorPayout.findUniqueOrThrow({ where: { id: payout.id } })).version).toBe(3);

    // A final state never turns into another one, and the freed money can be paid out again.
    await refusal(resolve({ ...payout, version: 3 }, "PAID", { providerReference: "LATE-REF" }), "PAYOUT_TRANSITION_NOT_ALLOWED");
    expect((await db().vendorPayout.findUniqueOrThrow({ where: { id: payout.id } })).state).toBe("FAILED");
    expect((await reserve(sellerId)).amountRwf).toBe(18_000n);
  });

  it("cancelled draft reversed", async () => {
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId);
    expect((await balance(sellerId)).maturedRwf).toBe(0n);
    const cancelled = await resolve(draft, "CANCELLED", { note: "Wrong amount" });
    expect(cancelled).toMatchObject({ state: "CANCELLED", failureNote: "Wrong amount" });
    expect(await entries(sellerId, "PAYOUT_REVERSAL")).toHaveLength(1);
    expect(await balance(sellerId)).toEqual({ maturedRwf: 18_000n, pendingRwf: 0n, totalRwf: 18_000n });
    // Cancelling again changes nothing.
    await resolve({ ...cancelled }, "CANCELLED");
    expect(await entries(sellerId, "PAYOUT_REVERSAL")).toHaveLength(1);
    // A cancel is only for a draft: an approved payout is failed, not cancelled.
    const second = await approve(await reserve(sellerId));
    await refusal(resolve(second, "CANCELLED"), "PAYOUT_TRANSITION_NOT_ALLOWED");
  });

  it("needs-review keeps the debit", async () => {
    const { sellerId, payout } = await processing();
    const review = await resolve(payout, "NEEDS_REVIEW", { note: "The shop says the number is wrong" });
    expect(review).toMatchObject({ state: "NEEDS_REVIEW", failureNote: "The shop says the number is wrong", resolvedAt: null });
    expect(await entries(sellerId, "PAYOUT_REVERSAL")).toHaveLength(0);
    expect((await balance(sellerId)).totalRwf).toBe(0n);
    // The shop still has an outstanding payout, so a second one is refused.
    await refusal(reserve(sellerId), "PAYOUT_OUTSTANDING");
    // From review it can still be paid or failed (the failure puts the money back).
    const failed = await resolve(review, "FAILED", { note: "Could not reach the shop" });
    expect(failed.state).toBe("FAILED");
    expect((await balance(sellerId)).maturedRwf).toBe(18_000n);
  });

  it("a numeric mobile-money transfer id is accepted as the reference", async () => {
    const { payout } = await processing();
    await expect(resolve(payout, "PAID", { providerReference: "x".repeat(121) })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await resolve(payout, "PAID", { providerReference: "MP261221184523456789" })).toMatchObject({ state: "PAID", providerReference: "MP261221184523456789" });
  });

  it("needs-review can be paid", async () => {
    const { payout } = await processing();
    const review = await resolve(payout, "NEEDS_REVIEW");
    expect((await resolve(review, "PAID", { providerReference: "REF-1" })).state).toBe("PAID");
  });

  it("stale version and bad transitions are refused; a note is required", async () => {
    const { payout } = await processing();
    await expect(resolvePayout(finance, payout.id, { expectedVersion: 1, outcome: "FAILED", note: "x" }, key(), null)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(resolvePayout(finance, payout.id, { expectedVersion: payout.version, outcome: "FAILED", note: " " }, key(), null)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const ops = await staffIdentity("OPERATIONS");
    await expect(resolve(payout, "FAILED", {}, ops)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(resolve({ ...payout, id: randomUUID() }, "FAILED")).rejects.toMatchObject({ code: "NOT_FOUND" });
    // A draft cannot be marked paid, failed or in review.
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId);
    for (const outcome of ["PAID", "FAILED", "NEEDS_REVIEW"] as const) {
      await refusal(resolve(draft, outcome, { providerReference: "REF" }), "PAYOUT_TRANSITION_NOT_ALLOWED");
    }
  });
});

describe("final fix wave: payout wording, holds and review replays", () => {
  async function message(promise: Promise<unknown>) {
    const error = await promise.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }

  it("A1: amounts are written as RWF 5,000", async () => {
    const small = await maturedSeller(4_000n);
    expect(await message(reserve(small.sellerId))).toBe("The matured balance is below the minimum payout of RWF 5,000.");
    const { sellerId } = await maturedSeller();
    expect(await message(reserve(sellerId, 0))).toBe("Enter a payout amount of at least RWF 1.");
    expect(await message(reserve(sellerId, 18_001))).toBe("At most RWF 18,000 can be paid out now.");
    expect(await message(reserve(sellerId, 4_999))).toBe("The minimum payout is RWF 5,000.");
  });

  it("A1: cancelling a payout in review says to resolve the review first", async () => {
    const { sellerId } = await maturedSeller();
    const review = await resolve(await approve(await reserve(sellerId)), "NEEDS_REVIEW");
    const error = await resolve(review, "CANCELLED").then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(PayoutRefusal);
    expect(error).toMatchObject({ payoutCode: "PAYOUT_TRANSITION_NOT_ALLOWED", message: "This payout is being reviewed. Resolve the review first." });
  });

  it("C2: a payout is not approved while the shop's payouts are on hold, or after its destination changed", async () => {
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId);
    await db().seller.update({ where: { id: sellerId }, data: { payoutHoldActive: true } });
    await refusal(approve(draft), "PAYOUT_ON_HOLD");
    expect((await db().vendorPayout.findUniqueOrThrow({ where: { id: draft.id } })).state).toBe("DRAFT");

    await db().seller.update({ where: { id: sellerId }, data: { payoutHoldActive: false, payoutDestinationVersion: 2 } });
    const changed = await approve(draft).then(() => null, (e: unknown) => e);
    expect(changed).toMatchObject({ payoutCode: "PAYOUT_DESTINATION_UNVERIFIED", message: "The payout destination changed after this payout was reserved. Cancel it and reserve a new one." });
    expect((await db().vendorPayout.findUniqueOrThrow({ where: { id: draft.id } })).state).toBe("DRAFT");

    await db().seller.update({ where: { id: sellerId }, data: { payoutDestinationVersion: 1 } });
    expect((await approve(draft)).state).toBe("PROCESSING");
  });

  it("C2: approval locks the seller before the payout (DR-011)", async () => {
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId);
    const { queries, error } = await captureSql(() => approve(draft));
    expect(error).toBeUndefined();
    const locks = queries.map((q) => q.query).filter((q) => /FOR UPDATE/.test(q));
    const sellerAt = locks.findIndex((q) => /"?sellers"?/.test(q));
    const payoutAt = locks.findIndex((q) => /"?vendor_payouts"?/.test(q));
    expect(sellerAt, locks.join("\n")).toBeGreaterThanOrEqual(0);
    expect(sellerAt).toBeLessThan(payoutAt);
  });

  it("M5.3: a payout already in review is not silently returned for a stale or repeated review", async () => {
    const { payout } = await (async () => {
      const seller = await maturedSeller();
      return { payout: await approve(await reserve(seller.sellerId)) };
    })();
    const review = await resolve(payout, "NEEDS_REVIEW", { note: "First look" });
    // A stale version is a conflict, not the same result.
    await expect(resolve(payout, "NEEDS_REVIEW", { note: "A new note" })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    // The current version cannot move review to review.
    await refusal(resolve(review, "NEEDS_REVIEW", { note: "A new note" }), "PAYOUT_TRANSITION_NOT_ALLOWED");
    expect(await db().vendorPayout.findUniqueOrThrow({ where: { id: payout.id } })).toMatchObject({ state: "NEEDS_REVIEW", failureNote: "First look", version: review.version });
  });
});

describe("destination change", () => {
  it("destination change invalidates a draft", async () => {
    const { sellerId } = await maturedSeller();
    const draft = await reserve(sellerId);
    const cancelled = await transaction((tx) => invalidateDraftPayouts(tx, sellerId));
    expect(cancelled).toBe(draft.id);
    expect(await db().vendorPayout.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ state: "CANCELLED", failureNote: "The payout destination changed" });
    expect(await entries(sellerId, "PAYOUT_REVERSAL")).toHaveLength(1);
    expect(await balance(sellerId)).toEqual({ maturedRwf: 18_000n, pendingRwf: 0n, totalRwf: 18_000n });
    expect(await db().auditEvent.count({ where: { entityId: draft.id, action: "PAYOUT_CANCELLED", actorType: "SYSTEM" } })).toBe(1);
    // Nothing left to cancel.
    expect(await transaction((tx) => invalidateDraftPayouts(tx, sellerId))).toBeNull();
    expect(await entries(sellerId, "PAYOUT_REVERSAL")).toHaveLength(1);
  });

  it("an approved payout is left to Finance", async () => {
    const { sellerId } = await maturedSeller();
    const approved = await approve(await reserve(sellerId));
    expect(await transaction((tx) => invalidateDraftPayouts(tx, sellerId))).toBeNull();
    expect((await db().vendorPayout.findUniqueOrThrow({ where: { id: approved.id } })).state).toBe("PROCESSING");
    expect(await entries(sellerId, "PAYOUT_REVERSAL")).toHaveLength(0);
  });
});

describe("VENDOR_PAYOUT_EXECUTE", () => {
  const jobFor = (entityId: string): ClaimedJob => ({ id: randomUUID(), type: "VENDOR_PAYOUT_EXECUTE", entityId, payload: {}, attempts: 1, uniqueIntentKey: `test-${entityId}`, leaseOwner: "w" });

  async function approved() {
    const { sellerId } = await maturedSeller();
    return { sellerId, payout: await approve(await reserve(sellerId)) };
  }

  it("execute handler completes MANUAL_FINANCE", async () => {
    const { payout } = await approved();
    expect(DEFERRED_JOB_TYPES).not.toContain("VENDOR_PAYOUT_EXECUTE");
    // The real worker picks up the job the approval queued.
    expect(await runDueJobs({ batchSize: 10, maxRuntimeMs: 5_000 })).toMatchObject({ claimed: 1, completed: 1, retryDue: 0, needsReview: 0 });
    expect(await db().outboxJob.findUniqueOrThrow({ where: { uniqueIntentKey: `vendor-payout-execute:${payout.id}` } })).toMatchObject({ state: "SUCCEEDED", lastErrorCode: null });
    const waiting = await db().auditEvent.findMany({ where: { entityId: payout.id, action: "PAYOUT_AWAITING_MANUAL_TRANSFER" } });
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ actorType: "SYSTEM", entityType: "vendor_payout" });
    // It only audits: the payout is still waiting for Finance to record the transfer.
    expect(await db().vendorPayout.findUniqueOrThrow({ where: { id: payout.id } })).toMatchObject({ state: "PROCESSING", version: payout.version });

    // Running the same job again writes no second audit.
    expect(await handleVendorPayoutExecute(jobFor(payout.id))).toEqual({ kind: "DONE" });
    expect(await db().auditEvent.count({ where: { entityId: payout.id, action: "PAYOUT_AWAITING_MANUAL_TRANSFER" } })).toBe(1);
  });

  it("a PAWAPAY_PAYOUT payout goes to review and the debit stays", async () => {
    const { sellerId, payout } = await approved();
    // The adapter cannot change through the app (a trigger pins it), so the row is changed as the owner would.
    await ownerQuery(`ALTER TABLE commerce.vendor_payouts DISABLE TRIGGER vendor_payouts_guard`);
    try {
      await ownerQuery(`UPDATE commerce.vendor_payouts SET adapter = 'PAWAPAY_PAYOUT' WHERE id = $1`, [payout.id]);
    } finally {
      await ownerQuery(`ALTER TABLE commerce.vendor_payouts ENABLE TRIGGER vendor_payouts_guard`);
    }
    expect(await handleVendorPayoutExecute(jobFor(payout.id))).toEqual({ kind: "DONE" });
    const row = await db().vendorPayout.findUniqueOrThrow({ where: { id: payout.id } });
    expect(row).toMatchObject({ state: "NEEDS_REVIEW", failureNote: "Automatic payouts are not switched on", version: payout.version + 1 });
    expect(await db().auditEvent.count({ where: { entityId: payout.id, action: "PAYOUT_NEEDS_REVIEW", actorType: "SYSTEM" } })).toBe(1);
    expect(await entries(sellerId, "PAYOUT_REVERSAL")).toHaveLength(0);
    expect((await balance(sellerId)).totalRwf).toBe(0n);
    expect(await db().auditEvent.count({ where: { entityId: payout.id, action: "PAYOUT_AWAITING_MANUAL_TRANSFER" } })).toBe(0);
    // A second run finds a payout that is no longer PROCESSING and leaves it alone.
    expect(await handleVendorPayoutExecute(jobFor(payout.id))).toEqual({ kind: "DONE" });
    expect((await db().vendorPayout.findUniqueOrThrow({ where: { id: payout.id } })).version).toBe(payout.version + 1);
  });

  it("does nothing for a payout that is no longer processing, and flags a missing one", async () => {
    const { payout } = await approved();
    const paid = await resolve(payout, "PAID", { providerReference: "REF-9" });
    expect(await handleVendorPayoutExecute(jobFor(payout.id))).toEqual({ kind: "DONE" });
    expect(await db().auditEvent.count({ where: { entityId: payout.id, action: "PAYOUT_AWAITING_MANUAL_TRANSFER" } })).toBe(0);
    expect((await db().vendorPayout.findUniqueOrThrow({ where: { id: payout.id } })).version).toBe(paid.version);
    expect(await handleVendorPayoutExecute(jobFor(randomUUID()))).toEqual({ kind: "NEEDS_REVIEW", errorCode: "PAYOUT_NOT_FOUND" });
  });

  it("deferred types never exhaust", async () => {
    // Only the payout batch is still parked by a deferring handler; the payout job is real, and M3b-1
    // shipped the handlers of VENDOR_ORDER_SLA_CHECK and ORDER_CHOICE_DEADLINE.
    expect([...DEFERRED_JOB_TYPES].sort()).toEqual(["VENDOR_PAYOUT_BATCH"]);
  });
});

describe("lockPayout", () => {
  it("a missing id returns null", async () => {
    expect(await transaction((tx) => lockPayout(tx, randomUUID()))).toBeNull();
  });

  it("returns the id and holds the row: a second transaction waits until the first commits", async () => {
    const { sellerId } = await maturedSeller();
    const payout = await reserve(sellerId);
    const events: string[] = [];
    let releaseFirst!: () => void;
    const hold = new Promise<void>((resolveHold) => (releaseFirst = resolveHold));
    let locked!: () => void;
    const firstLocked = new Promise<void>((resolveLocked) => (locked = resolveLocked));

    const first = transaction(async (tx) => {
      expect(await lockPayout(tx, payout.id)).toBe(payout.id);
      events.push("first locked");
      locked();
      await hold;
      events.push("first commits");
    });
    await firstLocked;
    const second = transaction(async (tx) => {
      const id = await lockPayout(tx, payout.id);
      events.push("second locked");
      return id;
    });
    // Give the second transaction time to reach the lock; it must still be waiting.
    await new Promise((r) => setTimeout(r, 400));
    expect(events).toEqual(["first locked"]);
    releaseFirst();
    await first;
    expect(await second).toBe(payout.id);
    expect(events).toEqual(["first locked", "first commits", "second locked"]);
  });
});
