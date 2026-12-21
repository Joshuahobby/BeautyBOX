import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, transaction, type Tx } from "@/server/db";
import { setAdaptersForTests } from "@/adapters/registry";
import { FakePaymentAdapter } from "@/adapters/payments/fake";
import type { RefundStatus } from "@/adapters/payments/types";
import { createProduct } from "@/modules/dev/fixtures";
import { openRefundCase } from "@/modules/refunds/cases";
import { addObligation, addResidualOrShortfall, owedUnallocatedRwf } from "@/modules/refunds/obligations";
import { decideRefund, requestRefund, resolveRefundReview, type RefundView } from "@/modules/refunds/refunds";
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

async function finance(): Promise<StaffIdentity> {
  const authUserId = randomUUID();
  const m = await db().staffMember.create({ data: { authUserId, email: `finance-${authUserId.slice(0, 6)}@example.test`, displayName: "Test FINANCE", role: "FINANCE" } });
  return { staffId: m.id, authUserId, role: m.role, displayName: m.displayName, email: m.email, roleVersion: m.roleVersion };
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
