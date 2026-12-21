import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, transaction, type Tx } from "@/server/db";
import { setAdaptersForTests } from "@/adapters/registry";
import { FakePaymentAdapter } from "@/adapters/payments/fake";
import type { InitiationResult, RefundRequest, RefundStatus } from "@/adapters/payments/types";
import { createProduct } from "@/modules/dev/fixtures";
import { openRefundCase, receiptRemaining } from "@/modules/refunds/cases";
import { addObligation, addObligationWithShortfall, addResidualOrShortfall, allocateRefund, owedUnallocatedRwf, resumeDeferredResidual } from "@/modules/refunds/obligations";
import { applyOrderCommand } from "@/modules/fulfillment/commands";
import { decideRefund, handleRefundCheck, receiptBudget, requestRefund, resolveRefundReview, type RefundView } from "@/modules/refunds/refunds";
import { lockOrderAggregate, lockReceipt } from "@/modules/shared/locks";
import type { StaffIdentity } from "@/modules/staff/identity";
import type { RefundCaseSource } from "@/generated/prisma/client";
import { DEST_3KM, addToCart, advanceSeconds, drainJobs, expectDomainError, newCustomer, pay, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";

// M3a Task 4: refund obligations (what each refund pays for), allocations verified by the
// provider's outcome, the full-cancel residual and the platform shortfall, and case closing that
// follows the obligations. Real PostgreSQL and domain code; the provider is the deterministic fake.

let shop: Shop;
let variantId: string;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  // 8,500 + 1,500 delivery (3 km) = a 10,000 RWF receipt.
  const product = await createProduct({
    sellerId: shop.seller.id,
    locationId: shop.location.id,
    dataOrigin: "SYNTHETIC_DEMO",
    categorySlug: "skincare",
    slug: "obligation-toner",
    title: "Obligation Toner",
    brand: "Test Brand",
    description: "Test product",
    variants: [{ sku: "T-OBLIGATION", priceRwf: 8500, lots: [{ quantity: 5 }] }],
  });
  variantId = product.variants[0]!.id;
});

async function staffAs(role: "FINANCE" | "OPERATIONS"): Promise<StaffIdentity> {
  const authUserId = randomUUID();
  const m = await db().staffMember.create({ data: { authUserId, email: `${role.toLowerCase()}-${authUserId.slice(0, 6)}@example.test`, displayName: `Test ${role}`, role } });
  return { staffId: m.id, authUserId, role: m.role, displayName: m.displayName, email: m.email, roleVersion: m.roleVersion };
}
const finance = () => staffAs("FINANCE");

/** Cancels the order through the real command (operations staff). */
async function cancelOrder(orderId: string) {
  const ops = await staffAs("OPERATIONS");
  const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  await applyOrderCommand(ops, orderId, { action: "CANCEL", expectedVersion: order.version, reason: "Customer asked" }, k(), null);
  expect((await db().order.findUniqueOrThrow({ where: { id: orderId } })).state).toBe("CANCELLED");
}

async function paidOrder() {
  const customer = await newCustomer();
  await addToCart(customer, variantId, 1);
  const ready = await readyCheckout(customer, DEST_3KM);
  expect(ready.total).toBe(10000);
  const { attemptId } = await pay(customer, ready);
  await drainJobs();
  await settleAndDrain(6);
  const attempt = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  const order = await db().order.findUniqueOrThrow({ where: { id: attempt.orderId } });
  expect(order.state).toBe("PAID");
  const receipt = await db().paymentReceipt.findFirstOrThrow({ where: { orderId: order.id } });
  expect(receipt.verifiedAmountRwf).toBe(10000n);
  const slice = await db().vendorOrder.findFirstOrThrow({ where: { orderId: order.id } });
  return { order, receipt, slice };
}

/** Runs fn the way the slice and return commands will: order aggregate, then the receipt, locked first. */
function underLocks<T>(orderId: string, receiptId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return transaction(async (tx) => {
    await lockOrderAggregate(tx, orderId);
    await lockReceipt(tx, receiptId);
    return fn(tx);
  });
}

async function caseWithObligation(p: Awaited<ReturnType<typeof paidOrder>>, amountRwf: bigint, source: RefundCaseSource = "PARTIAL_CANCEL") {
  return underLocks(p.order.id, p.receipt.id, async (tx) => {
    const caseId = await openRefundCase(tx, { orderId: p.order.id, receiptId: p.receipt.id, source, reason: "One shop's items were cancelled" });
    const { obligationId } = await addObligation(tx, {
      caseId: caseId!,
      orderId: p.order.id,
      receiptId: p.receipt.id,
      source: "PARTIAL_CANCEL",
      amountRwf,
      vendorOrderId: p.slice.id,
      dedupeKey: `partial-cancel:${p.slice.id}`,
    });
    return { caseId: caseId!, obligationId };
  });
}

const k = () => `test-${randomUUID()}`;

async function approvedRefund(staff: StaffIdentity, p: { order: { id: string }; receipt: { id: string } }, amountRwf: number, reason = "Refund"): Promise<RefundView> {
  const requested = await requestRefund(staff, { orderId: p.order.id, receiptId: p.receipt.id, amountRwf, reason }, k(), null);
  return decideRefund(staff, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason: "ok" }, k(), null);
}

async function settleRefund(refundId: string) {
  for (let i = 0; i < 8; i++) {
    await drainJobs();
    const r = await db().refund.findUniqueOrThrow({ where: { id: refundId } });
    if (r.state === "SUCCEEDED" || r.state === "FAILED") return r;
    advanceSeconds(10);
  }
  return db().refund.findUniqueOrThrow({ where: { id: refundId } });
}

const evidence = (refundId: string) => ({ ref: `devsim:refund:${refundId}`, observedAt: new Date().toISOString() });
const succeededWith = (refundId: string, amountRwf: number): RefundStatus => ({ kind: "SUCCEEDED", providerStatus: "COMPLETED", amountRwf, currency: "RWF", evidence: evidence(refundId) });
const fullCancel = (p: { order: { id: string }; receipt: { id: string } }, caseId: string) => ({ caseId, orderId: p.order.id, receiptId: p.receipt.id, source: "FULL_CANCEL" as const, dedupeKey: `full-cancel:${p.order.id}` });

/** The provider refuses refunds of the given amounts outright (a definite failure, no review). */
class RefusesAmounts extends FakePaymentAdapter {
  constructor(private readonly refused: number[]) {
    super();
  }
  override async initiateRefund(request: RefundRequest): Promise<InitiationResult> {
    return this.refused.includes(request.amountRwf) ? { kind: "REJECTED", failureCode: "INVALID_AMOUNT" } : super.initiateRefund(request);
  }
}

const caseState = async (id: string) => (await db().refundCase.findUniqueOrThrow({ where: { id } })).state;
const allocationsOf = (refundId: string) => db().refundAllocation.findMany({ where: { refundId }, orderBy: { createdAt: "asc" } });

describe("refund obligations and allocations", () => {
  it("partial obligation closes the case when covered", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const { caseId, obligationId } = await caseWithObligation(p, 4000n);

    const refund = await approvedRefund(staff, p, 4000, "Cancelled items");
    expect(refund).toMatchObject({ state: "QUEUED" });
    expect(await caseState(caseId)).toBe("OPEN");
    expect((await settleRefund(refund.id)).state).toBe("SUCCEEDED");

    const allocations = await allocationsOf(refund.id);
    expect(allocations).toHaveLength(1);
    expect(allocations[0]).toMatchObject({ obligationId, intendedAmountRwf: 4000n, verifiedAmountRwf: 4000n, releasedAt: null });
    // Only 4,000 of the 10,000 receipt was refunded, but that is all the case owed.
    expect(await caseState(caseId)).toBe("CLOSED");
  });

  it("case without obligations keeps the full-receipt rule", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const caseId = await underLocks(p.order.id, p.receipt.id, (tx) => openRefundCase(tx, { orderId: p.order.id, receiptId: p.receipt.id, source: "CANCELLATION", reason: "Cancelled" }));

    const first = await approvedRefund(staff, p, 4000);
    expect((await settleRefund(first.id)).state).toBe("SUCCEEDED");
    expect(await caseState(caseId!)).toBe("OPEN");
    const second = await approvedRefund(staff, p, 6000);
    expect((await settleRefund(second.id)).state).toBe("SUCCEEDED");
    expect(await caseState(caseId!)).toBe("CLOSED");

    expect(await db().refundObligation.count()).toBe(0);
    expect(await db().refundAllocation.count()).toBe(0);
  });

  it("residual full cancel adds only the remainder", async () => {
    const p = await paidOrder();
    const { caseId } = await caseWithObligation(p, 4000n);
    const full = { caseId, orderId: p.order.id, receiptId: p.receipt.id, source: "FULL_CANCEL" as const, dedupeKey: `full-cancel:${p.order.id}` };
    await underLocks(p.order.id, p.receipt.id, (tx) => addResidualOrShortfall(tx, full));

    const obligations = await db().refundObligation.findMany({ where: { receiptId: p.receipt.id }, orderBy: { createdAt: "asc" } });
    expect(obligations.map((o) => [o.source, o.amountRwf])).toEqual([
      ["PARTIAL_CANCEL", 4000n],
      ["FULL_CANCEL", 6000n],
    ]);
    expect(await underLocks(p.order.id, p.receipt.id, (tx) => owedUnallocatedRwf(tx, p.receipt.id))).toBe(0n);

    // A replay adds nothing: the residual is 0 now, and no shortfall is owed.
    await underLocks(p.order.id, p.receipt.id, (tx) => addResidualOrShortfall(tx, full));
    expect(await db().refundObligation.count({ where: { receiptId: p.receipt.id } })).toBe(2);
    expect(await db().auditEvent.count({ where: { action: "REFUND_SHORTFALL_RECORDED" } })).toBe(0);
  });

  it("goodwill consumed headroom records a shortfall", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await approvedRefund(staff, p, 7000, "Goodwill for a late delivery");
    expect((await settleRefund(goodwill.id)).state).toBe("SUCCEEDED");
    const goodwillObligation = await db().refundObligation.findUniqueOrThrow({ where: { dedupeKey: `goodwill:${goodwill.id}` } });
    expect(goodwillObligation).toMatchObject({ source: "GOODWILL", amountRwf: 7000n });
    expect(await allocationsOf(goodwill.id)).toMatchObject([{ obligationId: goodwillObligation.id, intendedAmountRwf: 7000n, verifiedAmountRwf: 7000n }]);
    // A staff request closes once its refunds are final, as before.
    expect(await caseState((await db().refund.findUniqueOrThrow({ where: { id: goodwill.id } })).caseId)).toBe("CLOSED");

    // Then a shop's items (4,000) are cancelled and the rest of the order follows: only 3,000
    // is left on the receipt, so the platform funds 1,000. Nothing throws.
    const { caseId } = await caseWithObligation(p, 4000n);
    await underLocks(p.order.id, p.receipt.id, (tx) =>
      addResidualOrShortfall(tx, { caseId, orderId: p.order.id, receiptId: p.receipt.id, source: "FULL_CANCEL", dedupeKey: `full-cancel:${p.order.id}` }),
    );
    const obligations = await db().refundObligation.findMany({ where: { caseId }, orderBy: { createdAt: "asc" } });
    expect(obligations.map((o) => [o.source, o.amountRwf, o.platformFundedRwf])).toEqual([
      ["PARTIAL_CANCEL", 4000n, 0n],
      ["SHORTFALL_PLATFORM", 1000n, 1000n],
    ]);
    expect(await db().auditEvent.count({ where: { action: "REFUND_SHORTFALL_RECORDED", entityId: obligations[1]!.id } })).toBe(1);

    // The 3,000 left on the receipt pays the rest; Finance settles the 1,000 outside pawaPay.
    const rest = await approvedRefund(staff, p, 3000, "Cancelled items");
    expect((await settleRefund(rest.id)).state).toBe("SUCCEEDED");
    expect(await caseState(caseId)).toBe("CLOSED");
  });

  it("contradictory late callback keeps evidence (DR-043)", async () => {
    // The status check is racing a run that recorded the refund as failed and contradicted
    // (flagged NEEDS_REVIEW); the provider then reports the refund completed.
    class LateSuccess extends FakePaymentAdapter {
      override async getRefund(refundId: string): Promise<RefundStatus> {
        await db().refund.update({ where: { providerRefundId: refundId }, data: { state: "FAILED", failureCode: "UNSPECIFIED_FAILURE", verificationFlag: "NEEDS_REVIEW", verifiedAt: new Date() } });
        return { kind: "SUCCEEDED", providerStatus: "COMPLETED", amountRwf: 4000, currency: "RWF", evidence: { ref: `devsim:refund:${refundId}`, observedAt: new Date().toISOString() } };
      }
    }
    setAdaptersForTests({ payments: new LateSuccess() });
    const staff = await finance();
    const p = await paidOrder();
    const { caseId } = await caseWithObligation(p, 4000n);
    const refund = await approvedRefund(staff, p, 4000, "Cancelled items");
    await drainJobs();
    advanceSeconds(10);
    await drainJobs();

    const flagged = await db().refund.findUniqueOrThrow({ where: { id: refund.id } });
    expect(flagged).toMatchObject({ state: "FAILED", verificationFlag: "NEEDS_REVIEW" });
    // The provider's success is kept as evidence on the allocation; the refund stays under review.
    expect(await allocationsOf(refund.id)).toMatchObject([{ intendedAmountRwf: 4000n, verifiedAmountRwf: 4000n, releasedAt: null }]);
    expect(await caseState(caseId)).toBe("OPEN");

    // Finance confirms it was paid: the budget trigger accepts it (the amount stayed reserved).
    const resolved = await resolveRefundReview(staff, refund.id, { expectedVersion: flagged.version, outcome: "PAID_BY_PROVIDER", providerReference: "PP-LATE-1", reason: "Dashboard shows it completed" }, k(), null);
    expect(resolved).toMatchObject({ state: "SUCCEEDED", amountRwf: 4000 });
    expect(await caseState(caseId)).toBe("CLOSED");
  });

  it("allocation released on reject", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const { caseId, obligationId } = await caseWithObligation(p, 4000n);
    const requested = await requestRefund(staff, { orderId: p.order.id, receiptId: p.receipt.id, amountRwf: 4000, reason: "Cancelled items" }, k(), null);
    expect(await allocationsOf(requested.id)).toMatchObject([{ obligationId, intendedAmountRwf: 4000n, verifiedAmountRwf: null, releasedAt: null }]);

    await decideRefund(staff, requested.id, { expectedVersion: requested.version, decision: "REJECT", reason: "Wrong amount" }, k(), null);
    const [released] = await allocationsOf(requested.id);
    expect(released!.releasedAt).not.toBeNull();
    expect(released!.verifiedAmountRwf).toBeNull();
    expect(await caseState(caseId)).toBe("OPEN");

    // The obligation is open again: the next refund is allocated to it and closes the case.
    const again = await approvedRefund(staff, p, 4000, "Cancelled items");
    expect(await allocationsOf(again.id)).toMatchObject([{ obligationId, intendedAmountRwf: 4000n }]);
    expect((await settleRefund(again.id)).state).toBe("SUCCEEDED");
    expect(await caseState(caseId)).toBe("CLOSED");
  });

  it("a refund beyond what a non-staff case owes is refused", async () => {
    const staff = await finance();
    const p = await paidOrder();
    await caseWithObligation(p, 4000n);
    await expectDomainError(requestRefund(staff, { orderId: p.order.id, receiptId: p.receipt.id, amountRwf: 5000, reason: "Too much" }, k(), null), "REFUND_LIMIT");
    expect(await db().refund.count()).toBe(0);
  });

  it("addObligation is idempotent by dedupe key", async () => {
    const p = await paidOrder();
    const first = await caseWithObligation(p, 4000n);
    const again = await underLocks(p.order.id, p.receipt.id, (tx) =>
      addObligation(tx, { caseId: first.caseId, orderId: p.order.id, receiptId: p.receipt.id, source: "PARTIAL_CANCEL", amountRwf: 4000n, vendorOrderId: p.slice.id, dedupeKey: `partial-cancel:${p.slice.id}` }),
    );
    expect(again).toEqual({ obligationId: first.obligationId, created: false });
    expect(await db().refundObligation.count()).toBe(1);
  });
});

describe("fix round 1: goodwill in flight, verification amounts, releases", () => {
  it("goodwill in flight at full cancel, then FAILED: the deferred residual is the whole remainder and the case closes only when it is refunded", async () => {
    setAdaptersForTests({ payments: new RefusesAmounts([7000]) });
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await approvedRefund(staff, p, 7000, "Goodwill for a late delivery");
    expect(goodwill.state).toBe("QUEUED");
    const { caseId } = await caseWithObligation(p, 4000n);
    expect(caseId).toBe((await db().refund.findUniqueOrThrow({ where: { id: goodwill.id } })).caseId);
    await cancelOrder(p.order.id);
    await underLocks(p.order.id, p.receipt.id, (tx) => addResidualOrShortfall(tx, fullCancel(p, caseId)));
    // Goodwill is in flight: nothing is recorded yet, the deferral is audited.
    expect(await db().refundObligation.count({ where: { caseId, source: { in: ["FULL_CANCEL", "SHORTFALL_PLATFORM"] } } })).toBe(0);
    expect(await db().auditEvent.count({ where: { action: "REFUND_RESIDUAL_DEFERRED", entityId: caseId } })).toBe(1);

    // The goodwill fails: its allocation is released and the residual is computed from final state.
    expect((await settleRefund(goodwill.id)).state).toBe("FAILED");
    const owed = await db().refundObligation.findMany({ where: { caseId, source: { not: "GOODWILL" } }, orderBy: { createdAt: "asc" } });
    expect(owed.map((o) => [o.source, o.amountRwf])).toEqual([
      ["PARTIAL_CANCEL", 4000n],
      ["FULL_CANCEL", 6000n],
    ]);
    expect(await db().auditEvent.count({ where: { action: "REFUND_RESIDUAL_RESUMED", entityId: caseId } })).toBe(1);
    expect(await caseState(caseId)).toBe("OPEN");
    const first = await approvedRefund(staff, p, 6000, "Cancelled order");
    expect((await settleRefund(first.id)).state).toBe("SUCCEEDED");
    expect(await caseState(caseId)).toBe("OPEN");
    const second = await approvedRefund(staff, p, 4000, "Cancelled order");
    expect((await settleRefund(second.id)).state).toBe("SUCCEEDED");
    expect(await caseState(caseId)).toBe("CLOSED");
  });

  it("goodwill in flight at full cancel, then SUCCEEDED: residual 0 and shortfall 1,000, the same as goodwill that succeeded first", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await approvedRefund(staff, p, 7000, "Goodwill for a late delivery");
    const { caseId } = await caseWithObligation(p, 4000n);
    await cancelOrder(p.order.id);
    await underLocks(p.order.id, p.receipt.id, (tx) => addResidualOrShortfall(tx, fullCancel(p, caseId)));
    expect(await db().refundObligation.count({ where: { caseId, source: { in: ["FULL_CANCEL", "SHORTFALL_PLATFORM"] } } })).toBe(0);

    expect((await settleRefund(goodwill.id)).state).toBe("SUCCEEDED");
    // 10,000 paid; goodwill 7,000 consumed; the partial 4,000 is owed; 3,000 is left: the
    // residual is 0 and the platform funds 1,000. Total to the shopper 7,000 + 3,000 + 1,000.
    const recorded = async () =>
      (await db().refundObligation.findMany({ where: { caseId, source: { not: "GOODWILL" } }, orderBy: { createdAt: "asc" } })).map((o) => [o.source, o.amountRwf, o.platformFundedRwf, o.dedupeKey]);
    const expected = [
      ["PARTIAL_CANCEL", 4000n, 0n, `partial-cancel:${p.slice.id}`],
      ["SHORTFALL_PLATFORM", 1000n, 1000n, `full-cancel:${p.order.id}:shortfall`],
    ];
    expect(await recorded()).toEqual(expected);
    expect(await db().auditEvent.count({ where: { action: "REFUND_SHORTFALL_RECORDED" } })).toBe(1);
    expect(await caseState(caseId)).toBe("OPEN");

    // A replay of the finishing hook, or of the full cancel, adds nothing.
    await underLocks(p.order.id, p.receipt.id, (tx) => resumeDeferredResidual(tx, p.receipt.id));
    await underLocks(p.order.id, p.receipt.id, (tx) => addResidualOrShortfall(tx, fullCancel(p, caseId)));
    expect(await recorded()).toEqual(expected);
    expect(await db().auditEvent.count({ where: { action: "REFUND_SHORTFALL_RECORDED" } })).toBe(1);
    expect(await db().auditEvent.count({ where: { action: "REFUND_RESIDUAL_RESUMED" } })).toBe(1);

    const rest = await approvedRefund(staff, p, 3000, "Cancelled order");
    expect((await settleRefund(rest.id)).state).toBe("SUCCEEDED");
    expect(await caseState(caseId)).toBe("CLOSED");
    const paid = await db().refund.findMany({ where: { receiptId: p.receipt.id, state: "SUCCEEDED" } });
    expect(paid.reduce((n, r) => n + r.amountRwf, 0n) + 1000n).toBe(11000n);
  });

  it("MISMATCH verifies the provider's amount; a full cancel then platform-funds the gap and closes the case", async () => {
    class PaysLess extends FakePaymentAdapter {
      override async getRefund(refundId: string): Promise<RefundStatus> {
        return succeededWith(refundId, 9000);
      }
    }
    setAdaptersForTests({ payments: new PaysLess() });
    const staff = await finance();
    const p = await paidOrder();
    const { caseId } = await caseWithObligation(p, 10000n);
    const refund = await approvedRefund(staff, p, 10000, "Cancelled items");
    expect(await settleRefund(refund.id)).toMatchObject({ state: "SUCCEEDED", verificationFlag: "MISMATCH", providerAmountRwf: 9000n });
    expect(await allocationsOf(refund.id)).toMatchObject([{ intendedAmountRwf: 10000n, verifiedAmountRwf: 9000n }]);
    expect(await caseState(caseId)).toBe("OPEN");

    // Nothing is left on the receipt and no refund will follow: the 1,000 is platform-funded.
    await underLocks(p.order.id, p.receipt.id, (tx) => addResidualOrShortfall(tx, fullCancel(p, caseId)));
    const obligations = await db().refundObligation.findMany({ where: { caseId }, orderBy: { createdAt: "asc" } });
    expect(obligations.map((o) => [o.source, o.amountRwf])).toEqual([
      ["PARTIAL_CANCEL", 10000n],
      ["SHORTFALL_PLATFORM", 1000n],
    ]);
    expect(await caseState(caseId)).toBe("CLOSED");
  });

  it("FAILED without review releases the allocations", async () => {
    setAdaptersForTests({ payments: new RefusesAmounts([4000]) });
    const staff = await finance();
    const p = await paidOrder();
    const { caseId, obligationId } = await caseWithObligation(p, 4000n);
    const refund = await approvedRefund(staff, p, 4000, "Cancelled items");
    expect(await settleRefund(refund.id)).toMatchObject({ state: "FAILED", verificationFlag: null });
    const [allocation] = await allocationsOf(refund.id);
    expect(allocation).toMatchObject({ obligationId, verifiedAmountRwf: null });
    expect(allocation!.releasedAt).not.toBeNull();
    expect(await caseState(caseId)).toBe("OPEN");
  });

  it("a provider success after the release still writes the verified amount (DR-043)", async () => {
    // A second status check finishes first and records the refund as failed (releasing its
    // allocation); this check's success then arrives.
    class RacingChecks extends FakePaymentAdapter {
      calls = 0;
      override async getRefund(refundId: string): Promise<RefundStatus> {
        this.calls++;
        if (this.calls === 1) {
          const job = await db().outboxJob.findFirstOrThrow({ where: { type: "REFUND_CHECK" } });
          await handleRefundCheck({ ...job, leaseOwner: "other-run" });
          return succeededWith(refundId, 4000);
        }
        return { kind: "FAILED", providerStatus: "FAILED", failureCode: "REFUND_FAILED", evidence: evidence(refundId) };
      }
    }
    setAdaptersForTests({ payments: new RacingChecks() });
    const staff = await finance();
    const p = await paidOrder();
    const { caseId } = await caseWithObligation(p, 4000n);
    const refund = await approvedRefund(staff, p, 4000, "Cancelled items");
    await settleRefund(refund.id);

    expect(await db().refund.findUniqueOrThrow({ where: { id: refund.id } })).toMatchObject({ state: "FAILED", verificationFlag: "NEEDS_REVIEW" });
    const [allocation] = await allocationsOf(refund.id);
    expect(allocation!.releasedAt).not.toBeNull();
    expect(allocation!.verifiedAmountRwf).toBe(4000n);
    expect(await db().auditEvent.count({ where: { entityId: refund.id, action: "REFUND_COMPLETED_AFTER_FAILURE" } })).toBe(1);
    expect(await caseState(caseId)).toBe("OPEN");
  });

  it("a late success then a lower PAID_BY_PROVIDER amount never closes the case short", async () => {
    class LateSuccess extends FakePaymentAdapter {
      override async getRefund(refundId: string): Promise<RefundStatus> {
        await db().refund.update({ where: { providerRefundId: refundId }, data: { state: "FAILED", failureCode: "UNSPECIFIED_FAILURE", verificationFlag: "NEEDS_REVIEW", verifiedAt: new Date() } });
        return succeededWith(refundId, 4000);
      }
    }
    setAdaptersForTests({ payments: new LateSuccess() });
    const staff = await finance();
    const p = await paidOrder();
    const { caseId } = await caseWithObligation(p, 4000n);
    const refund = await approvedRefund(staff, p, 4000, "Cancelled items");
    await settleRefund(refund.id);
    const flagged = await db().refund.findUniqueOrThrow({ where: { id: refund.id } });
    expect(await allocationsOf(refund.id)).toMatchObject([{ verifiedAmountRwf: 4000n }]);

    // Finance finds only 3,000 actually paid back: the allocation's 4,000 evidence cannot count beyond it.
    await resolveRefundReview(staff, refund.id, { expectedVersion: flagged.version, outcome: "PAID_BY_PROVIDER", providerReference: "PP-3000", paidAmountRwf: 3000, reason: "Dashboard shows 3,000" }, k(), null);
    expect(await caseState(caseId)).toBe("OPEN");
  });
});

describe("fix round 2: a full-cancel residual waits for final goodwill (ruling R8)", () => {
  it("while the residual is deferred, covering the partial does not close the case", async () => {
    const staff = await finance();
    const p = await paidOrder();
    // Goodwill requested (it can still be approved): in flight.
    const goodwill = await requestRefund(staff, { orderId: p.order.id, receiptId: p.receipt.id, amountRwf: 2000, reason: "Goodwill" }, k(), null);
    const { caseId } = await caseWithObligation(p, 4000n);
    await underLocks(p.order.id, p.receipt.id, (tx) => addResidualOrShortfall(tx, fullCancel(p, caseId)));
    expect(await db().auditEvent.count({ where: { action: "REFUND_RESIDUAL_DEFERRED", entityId: caseId } })).toBe(1);

    const partial = await approvedRefund(staff, p, 4000, "Cancelled items");
    expect((await settleRefund(partial.id)).state).toBe("SUCCEEDED");
    expect(await caseState(caseId)).toBe("OPEN");

    // The goodwill is rejected while the order is not cancelled yet: the residual cannot be
    // computed, every refund is final and the partial is covered, and the case still stays open.
    const g = await db().refund.findUniqueOrThrow({ where: { id: goodwill.id } });
    await decideRefund(staff, goodwill.id, { expectedVersion: g.version, decision: "REJECT", reason: "Not owed" }, k(), null);
    expect(await caseState(caseId)).toBe("OPEN");
    expect(await db().refundObligation.count({ where: { caseId, source: "FULL_CANCEL" } })).toBe(0);

    await cancelOrder(p.order.id);
    await underLocks(p.order.id, p.receipt.id, (tx) => resumeDeferredResidual(tx, p.receipt.id));
    expect(await db().refundObligation.findFirstOrThrow({ where: { caseId, source: "FULL_CANCEL" } })).toMatchObject({ amountRwf: 6000n });
    // A replay adds nothing.
    await underLocks(p.order.id, p.receipt.id, (tx) => resumeDeferredResidual(tx, p.receipt.id));
    expect(await db().refundObligation.count({ where: { caseId, source: { not: "GOODWILL" } } })).toBe(2);
    expect(await caseState(caseId)).toBe("OPEN");

    const rest = await approvedRefund(staff, p, 6000, "Cancelled order");
    expect((await settleRefund(rest.id)).state).toBe("SUCCEEDED");
    expect(await caseState(caseId)).toBe("CLOSED");
  });

  it("a goodwill refund that fails under review keeps its allocation and the deferral, until finance resolves it as recorded", async () => {
    /** First submission: the provider is busy with a refund made outside the app (flagged for review); then a plain refusal. */
    class BusyThenRefuses extends FakePaymentAdapter {
      private calls = 0;
      override async initiateRefund(request: RefundRequest): Promise<InitiationResult> {
        if (request.amountRwf !== 7000) return super.initiateRefund(request);
        this.calls += 1;
        return this.calls === 1 ? { kind: "UNKNOWN", reason: "busy", refusedForNow: "BUSY" } : { kind: "REJECTED", failureCode: "INVALID_AMOUNT" };
      }
    }
    setAdaptersForTests({ payments: new BusyThenRefuses() });
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await approvedRefund(staff, p, 7000, "Goodwill for a late delivery");
    const { caseId } = await caseWithObligation(p, 4000n);
    await cancelOrder(p.order.id);
    await underLocks(p.order.id, p.receipt.id, (tx) => addResidualOrShortfall(tx, fullCancel(p, caseId)));

    let failed = await db().refund.findUniqueOrThrow({ where: { id: goodwill.id } });
    for (let i = 0; i < 12 && failed.state !== "FAILED"; i++) {
      await drainJobs();
      advanceSeconds(310);
      failed = await db().refund.findUniqueOrThrow({ where: { id: goodwill.id } });
    }
    expect(failed).toMatchObject({ state: "FAILED", verificationFlag: "NEEDS_REVIEW" });
    // The release follows the refund's own flag: a refund failed under review is not released,
    // is not final, and the residual stays deferred.
    expect(await allocationsOf(goodwill.id)).toMatchObject([{ releasedAt: null, verifiedAmountRwf: null }]);
    expect(await db().refundObligation.count({ where: { caseId, source: { in: ["FULL_CANCEL", "SHORTFALL_PLATFORM"] } } })).toBe(0);
    expect(await caseState(caseId)).toBe("OPEN");

    await resolveRefundReview(staff, goodwill.id, { expectedVersion: failed.version, outcome: "AS_RECORDED", reason: "Provider confirms it failed" }, k(), null);
    expect((await allocationsOf(goodwill.id))[0]!.releasedAt).not.toBeNull();
    expect(await db().refundObligation.findFirstOrThrow({ where: { caseId, source: "FULL_CANCEL" } })).toMatchObject({ amountRwf: 6000n });
    expect(await db().refundObligation.count({ where: { caseId, source: "SHORTFALL_PLATFORM" } })).toBe(0);
    expect(await caseState(caseId)).toBe("OPEN");
  });
});

describe("Task 8 fix round 1: a mandatory obligation with a platform shortfall (ruling R11)", () => {
  /** A return-style obligation of 8,000 on the receipt, its case opened even when the receipt is exhausted. */
  function returnObligation(p: Awaited<ReturnType<typeof paidOrder>>, dedupeKey: string, caseId?: string) {
    return underLocks(p.order.id, p.receipt.id, async (tx) => {
      const id = caseId ?? (await openRefundCase(tx, { orderId: p.order.id, receiptId: p.receipt.id, source: "RETURN", reason: "Returned items" }, { evenWhenExhausted: true }))!;
      const result = await addObligationWithShortfall(tx, { caseId: id, orderId: p.order.id, receiptId: p.receipt.id, source: "RETURN", amountRwf: 8000n, dedupeKey });
      return { caseId: id, ...result };
    });
  }

  it("records the shortfall once; a replay returns the same numbers and writes nothing", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await approvedRefund(staff, p, 3000, "Goodwill");
    expect((await settleRefund(goodwill.id)).state).toBe("SUCCEEDED");

    const dedupeKey = `return:${randomUUID()}`;
    const first = await returnObligation(p, dedupeKey);
    // 10,000 collected, 3,000 goodwill paid: 7,000 can still go through pawaPay, 1,000 is platform-funded.
    expect(first).toMatchObject({ created: true, payableRwf: 7000n, shortfallRwf: 1000n });
    const shortfall = await db().refundObligation.findUniqueOrThrow({ where: { dedupeKey: `${dedupeKey}:shortfall` } });
    expect(shortfall).toMatchObject({ source: "SHORTFALL_PLATFORM", amountRwf: 1000n, platformFundedRwf: 1000n, caseId: first.caseId });

    const before = { obligations: await db().refundObligation.count(), audits: await db().auditEvent.count() };
    const replay = await returnObligation(p, dedupeKey, first.caseId);
    expect(replay).toEqual({ caseId: first.caseId, obligationId: first.obligationId, created: false, payableRwf: 7000n, shortfallRwf: 1000n });
    expect({ obligations: await db().refundObligation.count(), audits: await db().auditEvent.count() }).toEqual(before);
    expect(await db().auditEvent.count({ where: { action: "REFUND_SHORTFALL_RECORDED" } })).toBe(1);
  });

  it("no shortfall when the receipt can pay it all", async () => {
    const p = await paidOrder();
    expect(await returnObligation(p, `return:${randomUUID()}`)).toMatchObject({ created: true, payableRwf: 8000n, shortfallRwf: 0n });
    expect(await db().refundObligation.count({ where: { source: "SHORTFALL_PLATFORM" } })).toBe(0);
  });

  it("an exhausted receipt opens a case only with evenWhenExhausted; the whole amount is then a shortfall", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await approvedRefund(staff, p, 10000, "Goodwill");
    expect((await settleRefund(goodwill.id)).state).toBe("SUCCEEDED");
    const opened = (evenWhenExhausted: boolean) => underLocks(p.order.id, p.receipt.id, (tx) =>
      openRefundCase(tx, { orderId: p.order.id, receiptId: p.receipt.id, source: "RETURN", reason: "Returned items" }, { evenWhenExhausted }));
    expect(await opened(false)).toBeNull();
    expect(await opened(true)).not.toBeNull();
    expect(await returnObligation(p, `return:${randomUUID()}`)).toMatchObject({ payableRwf: 0n, shortfallRwf: 8000n });
  });

  it("an earlier uncovered gap is not inherited: the shortfall is at most the obligation's own amount (ruling R14)", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await approvedRefund(staff, p, 3000, "Goodwill");
    expect((await settleRefund(goodwill.id)).state).toBe("SUCCEEDED");

    // The old path records no shortfall: 8,000 owed against the 7,000 still refundable leaves 1,000 uncovered.
    const caseId = await underLocks(p.order.id, p.receipt.id, async (tx) => {
      const id = (await openRefundCase(tx, { orderId: p.order.id, receiptId: p.receipt.id, source: "PARTIAL_CANCEL", reason: "Cancelled items" }))!;
      await addObligation(tx, { caseId: id, orderId: p.order.id, receiptId: p.receipt.id, source: "PARTIAL_CANCEL", amountRwf: 8000n, dedupeKey: `partial-cancel:${randomUUID()}` });
      return id;
    });
    expect(await db().refundObligation.count({ where: { source: "SHORTFALL_PLATFORM" } })).toBe(0);

    // A 500 RWF return: the receipt-wide gap is 1,500, but the return records only its own 500.
    const dedupeKey = `return:${randomUUID()}`;
    const addReturn = () => underLocks(p.order.id, p.receipt.id, (tx) =>
      addObligationWithShortfall(tx, { caseId, orderId: p.order.id, receiptId: p.receipt.id, source: "RETURN", amountRwf: 500n, dedupeKey }));
    const first = await addReturn();
    expect(first).toMatchObject({ created: true, payableRwf: 0n, shortfallRwf: 500n });
    expect(first.shortfallRwf).toBeLessThanOrEqual(500n);
    const shortfall = await db().refundObligation.findUniqueOrThrow({ where: { dedupeKey: `${dedupeKey}:shortfall` } });
    expect(shortfall).toMatchObject({ source: "SHORTFALL_PLATFORM", amountRwf: 500n, platformFundedRwf: 500n });
    const recorded = await db().auditEvent.findFirstOrThrow({ where: { action: "REFUND_SHORTFALL_RECORDED", entityId: shortfall.id } });
    expect(recorded.afterSummary).toMatchObject({ amountRwf: 500 });

    const before = { obligations: await db().refundObligation.count(), audits: await db().auditEvent.count() };
    expect(await addReturn()).toEqual({ obligationId: first.obligationId, created: false, payableRwf: 0n, shortfallRwf: 500n });
    expect({ obligations: await db().refundObligation.count(), audits: await db().auditEvent.count() }).toEqual(before);
  });
});

describe("final fix wave: refunds never pay what is platform-funded, and never count past what a refund paid", () => {
  /** A mandatory obligation recorded the way a return or a slice cancel records it, on the receipt's case. */
  function mandatory(p: Awaited<ReturnType<typeof paidOrder>>, source: "RETURN" | "PARTIAL_CANCEL", amountRwf: bigint) {
    return underLocks(p.order.id, p.receipt.id, async (tx) => {
      const caseId = (await openRefundCase(tx, { orderId: p.order.id, receiptId: p.receipt.id, source, reason: "Owed items" }, { evenWhenExhausted: true }))!;
      const dedupeKey = `${source === "RETURN" ? "return" : "partial-cancel"}:${randomUUID()}`;
      const owed = await addObligationWithShortfall(tx, { caseId, orderId: p.order.id, receiptId: p.receipt.id, source, amountRwf, dedupeKey });
      return { caseId, dedupeKey, ...owed };
    });
  }

  /** The REQUESTED refund acceptReturn creates for a return's payable part, allocated to its own obligation. */
  function returnRefund(p: Awaited<ReturnType<typeof paidOrder>>, caseId: string, obligationId: string, amountRwf: bigint) {
    return underLocks(p.order.id, p.receipt.id, async (tx) => {
      const refund = await tx.refund.create({ data: { caseId, receiptId: p.receipt.id, amountRwf, reason: "Return" }, select: { id: true } });
      await allocateRefund(tx, refund.id, { targetObligationId: obligationId });
      return refund.id;
    });
  }

  it("B1: goodwill in flight, a cancelled slice's shortfall, then the goodwill fails: pawaPay pays only the payable part", async () => {
    setAdaptersForTests({ payments: new RefusesAmounts([7000]) });
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await approvedRefund(staff, p, 7000, "Goodwill for a late delivery");
    const owed = await mandatory(p, "PARTIAL_CANCEL", 5000n);
    expect(owed).toMatchObject({ payableRwf: 3000n, shortfallRwf: 2000n });
    expect((await settleRefund(goodwill.id)).state).toBe("FAILED");

    // 10,000 is refundable again, but 2,000 of the 5,000 is BeautyBOX's to pay outside pawaPay.
    const refused = await expectDomainError(requestRefund(staff, { orderId: p.order.id, receiptId: p.receipt.id, amountRwf: 5000, reason: "Cancelled items" }, k(), null), "REFUND_LIMIT");
    expect((refused as Error).message).toBe("At most RWF 3,000 is still owed on this refund case.");
    const rest = await approvedRefund(staff, p, 3000, "Cancelled items");
    expect((await settleRefund(rest.id)).state).toBe("SUCCEEDED");
    expect(await caseState(owed.caseId)).toBe("CLOSED");
  });

  it("B1: a staff refund requested before the return's refund is approved cannot claim the platform-funded part", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await approvedRefund(staff, p, 6000, "Goodwill");
    expect((await settleRefund(goodwill.id)).state).toBe("SUCCEEDED");
    const owed = await mandatory(p, "RETURN", 6000n);
    expect(owed).toMatchObject({ payableRwf: 4000n, shortfallRwf: 2000n });
    await returnRefund(p, owed.caseId, owed.obligationId, owed.payableRwf);

    const refused = await expectDomainError(requestRefund(staff, { orderId: p.order.id, receiptId: p.receipt.id, amountRwf: 2000, reason: "More" }, k(), null), "REFUND_LIMIT");
    expect((refused as Error).message).toBe("Nothing more is owed on this refund case.");
    expect(await db().refund.count({ where: { receiptId: p.receipt.id } })).toBe(2);
  });

  it("B2: after a lower PAID_BY_PROVIDER amount, the rest of the obligation can still be refunded and the case closes", async () => {
    class LateSuccess extends FakePaymentAdapter {
      override async getRefund(refundId: string): Promise<RefundStatus> {
        const r = await db().refund.findUniqueOrThrow({ where: { providerRefundId: refundId } });
        if (r.amountRwf !== 4000n) return super.getRefund(refundId);
        await db().refund.update({ where: { providerRefundId: refundId }, data: { state: "FAILED", failureCode: "UNSPECIFIED_FAILURE", verificationFlag: "NEEDS_REVIEW", verifiedAt: new Date() } });
        return succeededWith(refundId, 4000);
      }
    }
    setAdaptersForTests({ payments: new LateSuccess() });
    const staff = await finance();
    const p = await paidOrder();
    const { caseId, obligationId } = await caseWithObligation(p, 4000n);
    const refund = await approvedRefund(staff, p, 4000, "Cancelled items");
    await settleRefund(refund.id);
    const flagged = await db().refund.findUniqueOrThrow({ where: { id: refund.id } });
    await resolveRefundReview(staff, refund.id, { expectedVersion: flagged.version, outcome: "PAID_BY_PROVIDER", providerReference: "PP-3000", paidAmountRwf: 3000, reason: "Dashboard shows 3,000" }, k(), null);
    expect(await caseState(caseId)).toBe("OPEN");

    const rest = await approvedRefund(staff, p, 1000, "The rest of the cancelled items");
    expect(await allocationsOf(rest.id)).toMatchObject([{ obligationId, intendedAmountRwf: 1000n }]);
    expect((await settleRefund(rest.id)).state).toBe("SUCCEEDED");
    expect(await caseState(caseId)).toBe("CLOSED");
  });

  it("B2: a goodwill refund recorded as paid for less consumes only what it paid", async () => {
    class LateSuccess extends FakePaymentAdapter {
      override async getRefund(refundId: string): Promise<RefundStatus> {
        await db().refund.update({ where: { providerRefundId: refundId }, data: { state: "FAILED", failureCode: "UNSPECIFIED_FAILURE", verificationFlag: "NEEDS_REVIEW", verifiedAt: new Date() } });
        return succeededWith(refundId, 4000);
      }
    }
    setAdaptersForTests({ payments: new LateSuccess() });
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await approvedRefund(staff, p, 4000, "Goodwill");
    await settleRefund(goodwill.id);
    const flagged = await db().refund.findUniqueOrThrow({ where: { id: goodwill.id } });
    await resolveRefundReview(staff, goodwill.id, { expectedVersion: flagged.version, outcome: "PAID_BY_PROVIDER", providerReference: "PP-3000", paidAmountRwf: 3000, reason: "Dashboard shows 3,000" }, k(), null);
    // 10,000 collected, 3,000 paid back as goodwill: 7,000 is still owed to the shopper on a full cancel.
    expect(await underLocks(p.order.id, p.receipt.id, (tx) => owedUnallocatedRwf(tx, p.receipt.id))).toBe(7000n);
  });

  it("B3 (ruling R20): a requested goodwill refund cannot use the headroom a return still needs", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await requestRefund(staff, { orderId: p.order.id, receiptId: p.receipt.id, amountRwf: 3000, reason: "Goodwill" }, k(), null);
    const owed = await mandatory(p, "RETURN", 8000n);
    expect(owed.caseId).toBe((await db().refund.findUniqueOrThrow({ where: { id: goodwill.id } })).caseId);
    expect(owed).toMatchObject({ payableRwf: 8000n, shortfallRwf: 0n });
    const returned = await returnRefund(p, owed.caseId, owed.obligationId, 8000n);

    const refused = await expectDomainError(decideRefund(staff, goodwill.id, { expectedVersion: goodwill.version, decision: "APPROVE", reason: "ok" }, k(), null), "REFUND_LIMIT");
    expect((refused as Error).message).toBe("Approve the refunds owed for returned or cancelled items first.");
    expect(await db().refundObligation.count({ where: { source: "SHORTFALL_PLATFORM" } })).toBe(0);
    expect((await db().refund.findUniqueOrThrow({ where: { id: goodwill.id } })).state).toBe("REQUESTED");

    // The return's refund goes first; the goodwill then fits only within what is left.
    const r2 = await db().refund.findUniqueOrThrow({ where: { id: returned } });
    await decideRefund(staff, returned, { expectedVersion: r2.version, decision: "APPROVE", reason: "ok" }, k(), null);
    expect((await settleRefund(returned)).state).toBe("SUCCEEDED");
    await expectDomainError(decideRefund(staff, goodwill.id, { expectedVersion: goodwill.version, decision: "APPROVE", reason: "ok" }, k(), null), "REFUND_LIMIT");
    await decideRefund(staff, goodwill.id, { expectedVersion: goodwill.version, decision: "REJECT", reason: "Over budget" }, k(), null);
    expect(await caseState(owed.caseId)).toBe("CLOSED");
  });

  it("B3 (ruling R20): goodwill that leaves enough for what is owed is approved", async () => {
    const staff = await finance();
    const p = await paidOrder();
    const goodwill = await requestRefund(staff, { orderId: p.order.id, receiptId: p.receipt.id, amountRwf: 2000, reason: "Goodwill" }, k(), null);
    const owed = await mandatory(p, "RETURN", 8000n);
    await returnRefund(p, owed.caseId, owed.obligationId, 8000n);
    expect(await decideRefund(staff, goodwill.id, { expectedVersion: goodwill.version, decision: "APPROVE", reason: "ok" }, k(), null)).toMatchObject({ state: "QUEUED" });
  });

  it("B4: a refund the provider confirms in another currency verifies nothing and keeps the case open", async () => {
    class OtherCurrency extends FakePaymentAdapter {
      override async getRefund(refundId: string): Promise<RefundStatus> {
        return { kind: "SUCCEEDED", providerStatus: "COMPLETED", amountRwf: 4000, currency: "UGX", evidence: evidence(refundId) };
      }
    }
    setAdaptersForTests({ payments: new OtherCurrency() });
    const staff = await finance();
    const p = await paidOrder();
    const { caseId } = await caseWithObligation(p, 4000n);
    const refund = await approvedRefund(staff, p, 4000, "Cancelled items");
    expect(await settleRefund(refund.id)).toMatchObject({ state: "SUCCEEDED", verificationFlag: "MISMATCH", providerAmountRwf: null });
    expect(await allocationsOf(refund.id)).toMatchObject([{ intendedAmountRwf: 4000n, verifiedAmountRwf: null }]);
    expect(await caseState(caseId)).toBe("OPEN");
  });

  it("B4: a refund the provider confirms for more than was sent does not close the case", async () => {
    class PaysMore extends FakePaymentAdapter {
      override async getRefund(refundId: string): Promise<RefundStatus> {
        return succeededWith(refundId, 5000);
      }
    }
    setAdaptersForTests({ payments: new PaysMore() });
    const staff = await finance();
    const p = await paidOrder();
    const { caseId } = await caseWithObligation(p, 4000n);
    const refund = await approvedRefund(staff, p, 4000, "Cancelled items");
    expect(await settleRefund(refund.id)).toMatchObject({ state: "SUCCEEDED", verificationFlag: "MISMATCH", providerAmountRwf: 5000n });
    expect(await caseState(caseId)).toBe("OPEN");
  });

  it("B4: an unresolved over-amount MISMATCH also keeps a staff-request case open", async () => {
    class PaysMore extends FakePaymentAdapter {
      override async getRefund(refundId: string): Promise<RefundStatus> {
        return succeededWith(refundId, 3000);
      }
    }
    setAdaptersForTests({ payments: new PaysMore() });
    const staff = await finance();
    const p = await paidOrder();
    const refund = await approvedRefund(staff, p, 2000, "Goodwill");
    expect(await settleRefund(refund.id)).toMatchObject({ state: "SUCCEEDED", verificationFlag: "MISMATCH", providerAmountRwf: 3000n });
    expect(await caseState((await db().refund.findUniqueOrThrow({ where: { id: refund.id } })).caseId)).toBe("OPEN");
  });
});

describe("final fix wave: receipt budgets are exact bigint (M2)", () => {
  it("receiptRemaining and receiptBudget count in bigint and agree", async () => {
    const p = await paidOrder();
    const staff = await finance();
    await approvedRefund(staff, p, 1_000);
    const remaining = await transaction((tx) => receiptRemaining(tx, p.receipt.id));
    expect(typeof remaining).toBe("bigint");
    const budget = await receiptBudget(db(), p.receipt.id);
    expect(budget).toMatchObject({ collectedRwf: p.receipt.verifiedAmountRwf, reservedRwf: 1_000n, refundedRwf: 0n, remainingRwf: remaining });
    // The display numbers stay the same amounts.
    expect(budget.remaining).toBe(Number(remaining));
    expect(budget.collected).toBe(Number(p.receipt.verifiedAmountRwf));
  });
});
