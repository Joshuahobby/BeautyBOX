import { describe, expect, it } from "vitest";
import {
  BULK_ACTIONS,
  allowedBulkActions,
  bulkIneligibleReason,
  type BulkAction,
  type BulkEligibilityItem,
  type BulkPermissions,
} from "@/modules/orders/bulk-actions";

const order = (state: string, extra: Partial<BulkEligibilityItem> = {}): BulkEligibilityItem => ({
  state,
  deliveryState: null,
  payment: null,
  receipts: [],
  financeRefunds: [],
  financeAttempts: [],
  ...extra,
});
const eligible = (action: BulkAction, item: BulkEligibilityItem) => bulkIneligibleReason(action, item) === null;
const all: BulkPermissions = {
  fulfillment: true,
  cancel: true,
  delivery: true,
  delete: true,
  payment: true,
  access: true,
  refund: true,
  approve: true,
  reconcile: true,
};

describe("bulk order actions", () => {
  it("lists actions in workflow groups, with restore only for removed orders", () => {
    expect([...new Set(BULK_ACTIONS.map((a) => a.group))]).toEqual([
      "Fulfilment",
      "Customer and payment",
      "Refunds and finance",
      "Close",
    ]);
    expect(allowedBulkActions(all, true).map((a) => a.value)).toEqual(["RESTORE_ORDER"]);
    expect(allowedBulkActions(all, false).map((a) => a.value)).not.toContain("RESTORE_ORDER");
  });

  it("offers only the actions a role may take", () => {
    const support = { ...all, fulfillment: false, cancel: false, delivery: false, delete: false, payment: false, approve: false, reconcile: false };
    expect(allowedBulkActions(support, false).map((a) => a.value)).toEqual(["REISSUE_ACCESS", "REQUEST_REFUND"]);
  });

  it("matches fulfilment actions to order state", () => {
    expect(eligible("START_PREPARATION", order("PAID"))).toBe(true);
    expect(eligible("START_PREPARATION", order("ON_HOLD"))).toBe(true);
    expect(eligible("START_PREPARATION", order("CANCELLED"))).toBe(false);
    expect(eligible("ASSIGN_RIDER", order("PREPARING"))).toBe(true);
    expect(eligible("HAND_OVER", order("PREPARING"))).toBe(false);
    expect(eligible("HAND_OVER", order("PREPARING", { deliveryState: "ASSIGNED" }))).toBe(true);
    expect(eligible("CONFIRM_DELIVERY", order("PAID"))).toBe(false);
    expect(eligible("CONFIRM_DELIVERY", order("DISPATCHED"))).toBe(true);
    expect(eligible("HOLD", order("DISPATCHED"))).toBe(false);
  });

  it("keeps recipient corrections and cancellation to orders not yet handed over", () => {
    for (const state of ["AWAITING_PAYMENT", "PAID", "PREPARING", "ON_HOLD"]) {
      expect(eligible("EDIT_RECIPIENT", order(state))).toBe(true);
      expect(eligible("CANCEL", order(state))).toBe(true);
    }
    for (const state of ["DISPATCHED", "DELIVERED", "CANCELLED"]) {
      expect(eligible("EDIT_RECIPIENT", order(state))).toBe(false);
      expect(eligible("CANCEL", order(state))).toBe(false);
    }
  });

  it("needs a payable quote before requesting payment", () => {
    expect(bulkIneligibleReason("REQUEST_PAYMENT", order("AWAITING_PAYMENT"))).toMatch(/new delivery quote/);
    expect(eligible("REQUEST_PAYMENT", order("AWAITING_PAYMENT", { payment: { quoteId: "q" } }))).toBe(true);
    expect(eligible("REQUEST_PAYMENT", order("PAID", { payment: { quoteId: "q" } }))).toBe(false);
  });

  it("removes only closed orders", () => {
    expect(eligible("DELETE_ORDER", order("DELIVERED"))).toBe(true);
    expect(eligible("DELETE_ORDER", order("CANCELLED"))).toBe(true);
    expect(eligible("DELETE_ORDER", order("PAID"))).toBe(false);
  });

  it("needs a matching record for refund and finance actions", () => {
    expect(eligible("REQUEST_REFUND", order("PAID"))).toBe(false);
    expect(eligible("REQUEST_REFUND", order("PAID", { receipts: [{}] }))).toBe(true);
    const requested = order("CANCELLED", { financeRefunds: [{ state: "REQUESTED", flag: null }] });
    expect(eligible("APPROVE_REFUND", requested)).toBe(true);
    expect(eligible("CHECK_REFUND", requested)).toBe(false);
    expect(eligible("REFUND_RECORDS_MATCH", requested)).toBe(false);
    const failedReview = order("CANCELLED", { financeRefunds: [{ state: "FAILED", flag: "NEEDS_REVIEW" }] });
    expect(eligible("REFUND_PAID_BY_PROVIDER", failedReview)).toBe(true);
    expect(eligible("CHECK_PAYMENT", order("AWAITING_PAYMENT", { financeAttempts: [{ state: "PENDING", flag: null }] }))).toBe(true);
    expect(eligible("CHECK_PAYMENT", order("AWAITING_PAYMENT", { financeAttempts: [{ state: "FAILED", flag: null }] }))).toBe(false);
  });
});
