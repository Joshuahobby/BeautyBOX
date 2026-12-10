import { describe, expect, it } from "vitest";
import { BULK_ACTIONS, type BulkAction } from "@/modules/orders/bulk-actions";
import {
  BULK_SPECS,
  EMPTY_FORM,
  bulkFormError,
  bulkRequest,
  withoutOrderEntries,
  type BulkForm,
  type BulkItem,
  type Recipient,
} from "@/modules/orders/bulk-requests";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const ORDER = "11111111-1111-4111-8111-111111111111";

const item = (extra: Partial<BulkItem> = {}): BulkItem => ({
  id: ORDER,
  reference: "BB-TEST-0001",
  version: 7,
  state: "PAID",
  deliveryState: null,
  payment: null,
  receipts: [],
  financeRefunds: [],
  financeAttempts: [],
  ...extra,
});
const form = (extra: Partial<BulkForm> = {}): BulkForm => ({ ...EMPTY_FORM, ...extra });
const recipient: Recipient = {
  name: "Demo Recipient",
  phone: "+250788555111",
  email: "buyer@example.com",
  landmark: "",
  instructions: "",
};
const refund = (state: string, flag: string | null = null) => ({
  id: "r1",
  version: 3,
  amount: 5000,
  state,
  flag,
  reason: "Customer request",
  collected: 5000,
  remaining: 5000,
  waiting: 0,
  paymentFlagged: false,
});
const finance = (extra: Partial<BulkForm["finance"][string]> = {}) => ({
  [ORDER]: { subjectId: "r1", reviewed: true, paidAmount: "", providerReference: "", reason: " Reviewed ", ...extra },
});

describe("bulk action table", () => {
  it("has an entry for every action on the screen", () => {
    expect(Object.keys(BULK_SPECS).sort()).toEqual(BULK_ACTIONS.map((a) => a.value).sort());
  });

  it("sends order commands with the order version and a trimmed reason", () => {
    for (const action of ["START_PREPARATION", "HOLD", "CANCEL", "DELETE_ORDER", "RESTORE_ORDER"] as BulkAction[]) {
      expect(bulkRequest(action, item(), form({ reason: "  Packed  " }))).toEqual({
        endpoint: `/staff/orders/${ORDER}/commands`,
        body: { action, expectedVersion: 7, reason: "Packed" },
      });
    }
  });

  it("adds the rider, time, confirmation, custody and fee each command needs", () => {
    const f = form({
      reason: "r",
      rider: " Moto 12 ",
      when: "2026-12-10T10:00",
      confirmation: " signed ",
      custody: "BEAUTYBOX",
      fee: "2500",
    });
    const at = new Date("2026-12-10T10:00").toISOString();
    expect(bulkRequest("ASSIGN_RIDER", item(), f).body).toEqual({
      action: "ASSIGN_RIDER",
      expectedVersion: 7,
      reason: "r",
      riderReference: "Moto 12",
    });
    expect(bulkRequest("HAND_OVER", item(), f).body).toMatchObject({ riderReference: "Moto 12", occurredAt: at });
    expect(bulkRequest("CONFIRM_DELIVERY", item(), f).body).toMatchObject({
      occurredAt: at,
      confirmationReference: "signed",
    });
    expect(bulkRequest("RECORD_FAILED_ATTEMPT", item(), f).body).toMatchObject({ occurredAt: at, custody: "BEAUTYBOX" });
    expect(bulkRequest("OVERRIDE_DELIVERY_FEE", item(), f).body).toMatchObject({ deliveryRwf: 2500 });
  });

  it("sends the trimmed corrected recipient with the command", () => {
    const f = form({
      reason: "Correction",
      recipients: { [ORDER]: { status: "ready", original: recipient, value: { ...recipient, name: " New Name " } } },
    });
    expect(bulkRequest("EDIT_RECIPIENT", item(), f).body).toEqual({
      action: "EDIT_RECIPIENT",
      expectedVersion: 7,
      reason: "Correction",
      ...recipient,
      name: "New Name",
    });
  });

  it("requests payment with the quoted figures and the confirmed number", () => {
    const quoted = item({ state: "AWAITING_PAYMENT", payment: { expectedRevision: 4, quoteId: "q1", totalRwf: 12900 } });
    const f = form({ payments: { [ORDER]: { phone: " +250788123000 ", method: "AIRTEL_RWA", confirmed: true } } });
    expect(bulkRequest("REQUEST_PAYMENT", quoted, f)).toEqual({
      endpoint: `/staff/orders/${ORDER}/payment`,
      body: {
        expectedVersion: 7,
        expectedRevision: 4,
        quoteId: "q1",
        acceptedTotalRwf: 12900,
        payerPhone: "+250788123000",
        method: "AIRTEL_RWA",
        customerConfirmed: true,
      },
    });
  });

  it("reissues links and requests refunds through their own endpoints", () => {
    expect(bulkRequest("REISSUE_ACCESS", item(), form({ reason: "Verified", accessCases: { [ORDER]: " CASE-1 " } }))).toEqual({
      endpoint: `/staff/orders/${ORDER}/access-links`,
      body: { expectedVersion: 7, verificationCaseReference: "CASE-1", reason: "Verified" },
    });
    expect(bulkRequest("REQUEST_REFUND", item(), form({ reason: "Asked", refunds: { [ORDER]: { receiptId: "p1", amount: "1000" } } }))).toEqual({
      endpoint: "/staff/refunds",
      body: { orderId: ORDER, receiptId: "p1", amountRwf: 1000, reason: "Asked" },
    });
  });

  it("acts on the chosen refund or payment record with its own reason", () => {
    const requested = item({ financeRefunds: [refund("REQUESTED")] });
    expect(bulkRequest("APPROVE_REFUND", requested, form({ finance: finance() }))).toEqual({
      endpoint: "/staff/refunds/r1/decision",
      body: { expectedVersion: 3, decision: "APPROVE", reason: "Reviewed" },
    });
    expect(bulkRequest("REJECT_REFUND", requested, form({ finance: finance() })).body).toMatchObject({ decision: "REJECT" });
    expect(bulkRequest("CHECK_REFUND", requested, form({ finance: finance() }))).toEqual({
      endpoint: "/staff/refunds/r1/reconcile",
      body: { reason: "Reviewed" },
    });
    expect(bulkRequest("CHECK_PAYMENT", item(), form({ finance: finance({ subjectId: "a1" }) }))).toEqual({
      endpoint: "/staff/payments/a1/reconcile",
      body: { reason: "Reviewed" },
    });
    const review = item({ financeRefunds: [refund("FAILED", "NEEDS_REVIEW")] });
    expect(bulkRequest("REFUND_RECORDS_MATCH", review, form({ finance: finance() }))).toEqual({
      endpoint: "/staff/refunds/r1/review-resolution",
      body: { expectedVersion: 3, outcome: "AS_RECORDED", reason: "Reviewed" },
    });
    expect(
      bulkRequest("REFUND_PAID_BY_PROVIDER", review, form({ finance: finance({ paidAmount: "700", providerReference: " P-1 " }) })).body,
    ).toEqual({ expectedVersion: 3, outcome: "PAID_BY_PROVIDER", paidAmountRwf: 700, providerReference: "P-1", reason: "Reviewed" });
  });

  it("shows the success message for the endpoint each action uses", () => {
    expect(BULK_SPECS.START_PREPARATION.success).toBe("Done");
    expect(BULK_SPECS.REQUEST_PAYMENT.success).toBe("Prompt requested; awaiting verification");
    expect(BULK_SPECS.REQUEST_REFUND.success).toBe("Refund requested; awaiting approval");
    expect(BULK_SPECS.CHECK_PAYMENT.success).toBe("Provider check queued; check status");
    expect(BULK_SPECS.REJECT_REFUND.success).toBe("Refund decision recorded; check status");
  });

  it("keeps shared fields but drops per-order entries when the action changes", () => {
    const f = withoutOrderEntries(form({ reason: "Keep", accessCases: { [ORDER]: "x" }, finance: finance() }));
    expect(f.reason).toBe("Keep");
    expect(f.accessCases).toEqual({});
    expect(f.finance).toEqual({});
  });
});

describe("bulk form checks", () => {
  const error = (action: BulkAction, f: BulkForm, items: BulkItem[] = [item()]) => bulkFormError(action, items, f, NOW);

  it("needs a reason where the history records one, but not for payment prompts", () => {
    expect(error("START_PREPARATION", form())).toBe("Enter a reason. It is recorded in each order's history.");
    expect(error("START_PREPARATION", form({ reason: "Packed" }))).toBeNull();
    expect(error("REQUEST_PAYMENT", form())).toMatch(/customer confirmation/);
  });

  it("checks the rider, time and fee", () => {
    expect(error("ASSIGN_RIDER", form({ reason: "r" }))).toBe("Enter the rider reference.");
    expect(error("CONFIRM_DELIVERY", form({ reason: "r", when: "2026-12-11T10:00" }))).toBe(
      "Enter a valid time that is not in the future.",
    );
    expect(error("CONFIRM_DELIVERY", form({ reason: "r", when: "2026-12-10T10:00" }))).toBeNull();
    expect(error("OVERRIDE_DELIVERY_FEE", form({ reason: "r", fee: "0" }))).toMatch(/between 1 and 1,000,000/);
    expect(error("OVERRIDE_DELIVERY_FEE", form({ reason: "r", fee: "1500" }))).toBeNull();
  });

  it("refuses refunds above the receipt's remaining balance", () => {
    const paid = item({ receipts: [{ id: "p1", remaining: 2000, verifiedAt: "2026-12-10T09:00:00Z" }] });
    const f = (amount: string) => form({ reason: "r", refunds: { [ORDER]: { receiptId: "p1", amount } } });
    expect(error("REQUEST_REFUND", f("2001"), [paid])).toMatch(/remaining balance/);
    expect(error("REQUEST_REFUND", f("2000"), [paid])).toBeNull();
  });

  it("needs a reviewed, eligible record for finance actions", () => {
    const requested = item({ financeRefunds: [refund("REQUESTED")] });
    expect(error("APPROVE_REFUND", form({ finance: finance({ reviewed: false }) }), [requested])).toMatch(/confirm its details/);
    expect(error("CHECK_REFUND", form({ finance: finance() }), [requested])).toMatch(/confirm its details/);
    expect(error("APPROVE_REFUND", form({ finance: finance() }), [requested])).toBeNull();
    const review = item({ financeRefunds: [refund("FAILED", "NEEDS_REVIEW")] });
    const paid = (paidAmount: string) => form({ finance: finance({ paidAmount, providerReference: "P-1" }) });
    expect(error("REFUND_PAID_BY_PROVIDER", paid("5001"), [review])).toMatch(/provider amount/);
    expect(error("REFUND_PAID_BY_PROVIDER", paid("700"), [review])).toBeNull();
  });

  it("refuses recipient corrections that are not loaded or change nothing", () => {
    expect(error("EDIT_RECIPIENT", form({ reason: "r" }))).toMatch(/must load for each order/);
    const same = form({ reason: "r", recipients: { [ORDER]: { status: "ready", original: recipient, value: recipient } } });
    expect(error("EDIT_RECIPIENT", same)).toBe("Nothing was changed for BB-TEST-0001. Correct a detail or deselect the order.");
    const blank = form({
      reason: "r",
      recipients: { [ORDER]: { status: "ready", original: recipient, value: { ...recipient, phone: " " } } },
    });
    expect(error("EDIT_RECIPIENT", blank)).toBe("Enter a recipient name and phone for each selected order.");
  });
});
