import { describe, expect, it } from "vitest";
import { closedShopNote, PAYOUT_ACCOUNT_COPY, payoutAccountWait } from "@/components/vendor/money-labels";
import { asPayout, payoutAccountProblem, type PayoutAccountFields } from "@/lib/payout-account-form";
import { vendorPayoutAccountInput, vendorPayoutAccountStepUpInput, vendorStepUpIssueInput } from "@/server/http/vendor-schemas";

// DR-222: the payout-account screen. What it checks before asking for a code, what it sends, and what it says.

const momo: PayoutAccountFields = { method: "MTN_MOMO_RWA", destination: "0788 123 457", holder: "Test Owner" };
const bank: PayoutAccountFields = { method: "BANK_TRANSFER", destination: "RW00 1234-5678 9012", holder: "Synthetic Shop Ltd" };
const SELLER = "11111111-1111-4111-8111-111111111111";
const CHALLENGE = "22222222-2222-4222-8222-222222222222";

describe("what the form checks before it asks for a code", () => {
  it("accepts a Rwanda mobile number and a bank account written with spaces or hyphens", () => {
    expect(payoutAccountProblem(momo)).toBeNull();
    expect(payoutAccountProblem({ ...momo, method: "AIRTEL_RWA", destination: "+250 733 123 457" })).toBeNull();
    expect(payoutAccountProblem(bank)).toBeNull();
  });

  it("names the first thing wrong, in the order of the form", () => {
    expect(payoutAccountProblem({ ...momo, destination: " " })).toEqual({ field: "destination", message: "Enter the Mobile Money number." });
    expect(payoutAccountProblem({ ...momo, destination: "12345" })?.field).toBe("destination");
    expect(payoutAccountProblem({ ...bank, destination: "" })).toEqual({ field: "destination", message: "Enter the bank account number." });
    expect(payoutAccountProblem({ ...bank, destination: "12 34" })?.field).toBe("destination");
    expect(payoutAccountProblem({ ...bank, destination: "RW00/1234/5678" })?.field).toBe("destination");
    expect(payoutAccountProblem({ ...bank, destination: "", holder: "" })?.field).toBe("destination");
    expect(payoutAccountProblem({ ...momo, holder: " A " })).toEqual({ field: "holder", message: "Enter the name on the account." });
    expect(payoutAccountProblem({ ...momo, holder: "A".repeat(101) })?.field).toBe("holder");
  });

  it("sends what the server accepts, for the code and for the change", () => {
    for (const fields of [momo, bank]) {
      const payout = asPayout({ ...fields, destination: `  ${fields.destination} `, holder: ` ${fields.holder} ` });
      expect(payout).toEqual({ method: fields.method, destination: fields.destination, accountHolderName: fields.holder });
      const edit = { expectedSellerId: SELLER, expectedVersion: 3, payout };
      expect(vendorPayoutAccountStepUpInput.safeParse({ action: "VENDOR_PAYOUT_DESTINATION", ...edit }).success).toBe(true);
      expect(vendorStepUpIssueInput.safeParse({ action: "VENDOR_PAYOUT_DESTINATION", ...edit }).success).toBe(true);
      expect(vendorPayoutAccountInput.safeParse({ ...edit, stepUp: { challengeId: CHALLENGE, code: "123456" } }).success).toBe(true);
    }
  });
});

describe("what the server takes", () => {
  const edit = { expectedSellerId: SELLER, expectedVersion: 3, payout: asPayout(bank) };
  const change = { ...edit, stepUp: { challengeId: CHALLENGE, code: "123456" } };

  it("stores a bank account without its spaces and a mobile number in one form", () => {
    expect(vendorPayoutAccountInput.parse(change).payout.destination).toBe("RW00123456789012");
    const a = vendorPayoutAccountInput.parse({ ...change, payout: asPayout(momo) }).payout.destination;
    const b = vendorPayoutAccountInput.parse({ ...change, payout: asPayout({ ...momo, destination: "+250788123457" }) }).payout.destination;
    expect(a).toBe(b);
  });

  it("refuses anything else: no version, no code, an unknown method, an extra field", () => {
    const bad: unknown[] = [
      { ...change, expectedVersion: 0 }, { ...change, expectedVersion: undefined }, { ...change, stepUp: undefined },
      { ...change, stepUp: { challengeId: CHALLENGE, code: "12345" } }, { ...change, stepUp: { challengeId: "x", code: "123456" } },
      { ...change, payout: { ...change.payout, method: "CASH" } }, { ...change, payout: { ...change.payout, destination: "12" } },
      { ...change, payout: { ...change.payout, accountHolderName: "A" } }, { ...change, payout: { ...change.payout, extra: 1 } },
      { ...change, extra: true }, { ...change, action: "VENDOR_PAYOUT_DESTINATION" },
    ];
    for (const body of bad) expect(vendorPayoutAccountInput.safeParse(body).success, JSON.stringify(body)).toBe(false);
    // The code request takes the account and the version, and nothing that belongs to another action.
    const ask = { action: "VENDOR_PAYOUT_DESTINATION", ...edit };
    for (const body of [{ ...ask, expectedVersion: undefined }, { ...ask, payout: undefined }, { ...ask, address: {} }, { ...ask, payload: {} }, { ...ask, stepUp: change.stepUp }]) {
      expect(vendorStepUpIssueInput.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
    // No other action takes a payout account.
    expect(vendorStepUpIssueInput.safeParse({ action: "VENDOR_CLOSE_SHOP", expectedVersion: 3, payout: edit.payout }).success).toBe(false);
    expect(vendorStepUpIssueInput.safeParse({ action: "VENDOR_ONBOARDING_SUBMIT", payout: edit.payout }).success).toBe(false);
  });
});

describe("what the seller reads", () => {
  it("says what still stands between the shop and a payout to this account", () => {
    expect(payoutAccountWait({ verifiedAt: null }, null)).toBe("BeautyBOX checks this account before it pays you.");
    expect(payoutAccountWait({ verifiedAt: null }, "1 Jan 2027, 10:00")).toBe("BeautyBOX checks this account before it pays you. No payout before 1 Jan 2027, 10:00.");
    expect(payoutAccountWait({ verifiedAt: "2026-12-31T08:00:00.000Z" }, "1 Jan 2027, 10:00")).toBe("No payout before 1 Jan 2027, 10:00.");
    // A checked account with no wait running needs no line: the pill says it.
    expect(payoutAccountWait({ verifiedAt: "2026-12-31T08:00:00.000Z" }, null)).toBeNull();
  });

  it("uses the same words for adding an account as for changing one", () => {
    expect(PAYOUT_ACCOUNT_COPY.lead).toContain("To add or change it");
    for (const text of [PAYOUT_ACCOUNT_COPY.confirm, PAYOUT_ACCOUNT_COPY.confirming, PAYOUT_ACCOUNT_COPY.savedTitle]) expect(text).not.toMatch(/chang/i);
  });

  it("tells the truth about the wait and never shows a full number in its own words", () => {
    for (const text of [PAYOUT_ACCOUNT_COPY.lead, PAYOUT_ACCOUNT_COPY.savedBody]) {
      expect(text).toContain("24 hours");
      expect(text).toContain("checked the new account");
    }
    expect(PAYOUT_ACCOUNT_COPY.codeSent("owner@example.test")).toContain("owner@example.test");
    expect(PAYOUT_ACCOUNT_COPY.codeSent(null)).toContain("your e-mail address");
  });

  it("tells a closed shop it can add or correct its account, instead of sending it to support", () => {
    const base = { totalRwf: 4_000, hasAccount: true, accountChecked: true, payoutHoldActive: false };
    const none = closedShopNote({ ...base, hasAccount: false, accountChecked: false });
    expect(none).toMatchObject({ tone: "warning", title: "BeautyBOX cannot pay you yet" });
    expect(none.body).toContain("Add one under Payout account below");
    expect(none.body).not.toContain("cannot add one");
    const unchecked = closedShopNote({ ...base, accountChecked: false });
    expect(unchecked.body).toContain("change it there");
    for (const note of [none, unchecked]) expect(note.body).toContain("Your statements stay here to read.");
  });
});
