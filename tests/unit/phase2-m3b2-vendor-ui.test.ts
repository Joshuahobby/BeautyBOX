import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FulfillmentStopState, LedgerEntryType, PayoutState, VendorOrderState } from "@/generated/prisma/enums";
import { MAX_PICKUP_CODE_ATTEMPTS } from "@/modules/fulfillment/pickup-code";
import { VENDOR_ORDER_STATES } from "@/server/http/vendor-schemas";
import {
  cancelDialogCopy,
  cleanPickupCode,
  itemCountLabel,
  kigaliWhen,
  ORDER_COPY,
  ORDER_FILTERS,
  ORDER_STATE_LABEL,
  ORDER_STATE_TONE,
  orderActions,
  orderProblem,
  orderTimeLabel,
  PICKUP_CODE_TRIES,
  pickupCodeProblem,
  pickupTriesLeft,
  STOP_STATE_LABEL,
  stopStateLabel,
  triesLeftLabel,
  waitingOrdersLabel,
} from "@/components/vendor/order-labels";
import {
  balanceAmount,
  formatSignedRwf,
  holdExplanation,
  LEDGER_TYPE_LABEL,
  ledgerTypeLabel,
  maturedHelp,
  MONEY_COPY,
  PAYOUT_STATE_LABEL,
  PAYOUT_STATE_TONE,
  payoutStateLabel,
} from "@/components/vendor/money-labels";

// Phase 2 M3b-2, Task 3: the seller's Orders and Money screens. The wording and the rules that
// decide what a screen offers live in two plain modules, so they are checked here without a browser.

/** Every piece of text a module can put on a screen: its strings, and what its functions answer. */
function wording(value: unknown, samples: unknown[][], out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (typeof value === "function") {
    for (const args of samples) {
      try {
        wording((value as (...given: unknown[]) => unknown)(...args), samples, out);
      } catch {
        // A sample that does not fit this function says nothing.
      }
    }
  } else if (Array.isArray(value)) value.forEach((item) => wording(item, samples, out));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => wording(item, samples, out));
  return out;
}

const SAMPLES: unknown[][] = [
  [],
  [0],
  [1],
  [3],
  [168, false],
  [48, true],
  [45000, false],
  [-4000, true],
  ["BB-7K2M-R1-1", 18000],
  ["2026-12-23T12:30:00.000Z", "2026-12-23T10:00:00.000Z"],
  ["PENDING_PACK"],
  ["EARNING"],
  ["PAID"],
  [{ status: 409, code: "VERSION_CONFLICT", message: "This order changed since you opened it. Reload to see its current state." }],
];

const JARGON = [/slug/i, /\bSKU\b/i, /\bbps\b/i, /clawback/i, /VendorLedgerEntry/, /VendorOrder/, /FulfillmentStop/, /→/, /->/];
// As a whole label or message. Lower-case "ok" is a pill's colour key, never shown.
const BARE_WORDS = /^(OK|Ok|Okay|Yes|No|Oops)[.!]?$/;
const RAW_CODE = /\b[A-Z]{3,}_[A-Z_]+\b/;

describe("seller Orders and Money wording", () => {
  it("uses plain English: no internal names, no raw arrows and no one-word answers", async () => {
    const texts = [
      ...wording(await import("@/components/vendor/order-labels"), SAMPLES),
      ...wording(await import("@/components/vendor/money-labels"), SAMPLES),
      ...wording(await import("@/modules/ledger/statement-wording"), SAMPLES),
    ];
    expect(texts.length).toBeGreaterThan(80);
    for (const text of texts) {
      for (const banned of JARGON) expect(text, text).not.toMatch(banned);
      expect(text, text).not.toMatch(BARE_WORDS);
    }
  });

  it("never shows a state's internal code as its name", () => {
    const names = [
      ...Object.values(ORDER_STATE_LABEL),
      ...Object.values(STOP_STATE_LABEL),
      ...Object.values(LEDGER_TYPE_LABEL),
      ...Object.values(PAYOUT_STATE_LABEL),
      ...ORDER_FILTERS.map((filter) => filter.label),
    ];
    for (const name of names) expect(name, name).not.toMatch(RAW_CODE);
    expect(stopStateLabel("SOMETHING_NEW")).not.toMatch(RAW_CODE);
    expect(ledgerTypeLabel("SOMETHING_NEW")).toBe("Balance update");
    expect(payoutStateLabel("SOMETHING_NEW")).not.toMatch(RAW_CODE);
  });

  it("keeps the screens free of inline styles, next/image, raw arrows and ticking timers", () => {
    const files = [
      "src/components/vendor/VendorOrdersList.tsx",
      "src/components/vendor/VendorOrderDetailClient.tsx",
      "src/components/vendor/VendorMoneyView.tsx",
      "src/components/vendor/VendorStatement.tsx",
      "src/app/vendor/(workspace)/(focused)/statements/[month]/page.tsx",
      "src/components/vendor/OrderStatePill.tsx",
      "src/app/vendor/(workspace)/(tabs)/orders/page.tsx",
      "src/app/vendor/(workspace)/(focused)/orders/[vendorOrderId]/page.tsx",
      "src/app/vendor/(workspace)/(tabs)/money/page.tsx",
      "src/app/vendor/(workspace)/(tabs)/page.tsx",
    ];
    for (const file of files) {
      const source = readFileSync(path.resolve(import.meta.dirname, "../..", file), "utf8");
      expect(source, file).not.toMatch(/\bstyle=/);
      expect(source, file).not.toContain("next/image");
      expect(source, file).not.toContain("→");
      expect(source, file).not.toMatch(/setInterval|setTimeout/);
      // The product code is named in words; the field name never reaches the screen as a label.
      expect(source, file).not.toMatch(/>\s*SKU\b/);
    }
  });
});

describe("order states", () => {
  it("names every state a shop can see, with a tone for its pill", () => {
    for (const state of VENDOR_ORDER_STATES) {
      expect(ORDER_STATE_LABEL[state], state).toBeTruthy();
      expect(ORDER_STATE_TONE[state], state).toBeTruthy();
    }
    expect(ORDER_STATE_LABEL).toMatchObject({
      PAID_PENDING_ACCEPT: "Waiting for you to accept",
      ACCEPTED: "Accepted",
      READY_FOR_PICKUP: "Ready for rider",
      PICKED_UP: "Collected by rider",
      DELIVERED: "Delivered",
      CANCELLED_BEFORE_PICKUP: "Cancelled",
    });
    // Green is kept for a finished delivery.
    expect(Object.entries(ORDER_STATE_TONE).filter(([, tone]) => tone === "ok").map(([state]) => state)).toEqual(["DELIVERED"]);
  });

  it("offers the seven filters in order, each one a state the API accepts", () => {
    expect(ORDER_FILTERS.map((filter) => filter.label)).toEqual(["All", "Waiting", "Accepted", "Ready", "Collected", "Delivered", "Cancelled"]);
    expect(ORDER_FILTERS[0]!.state).toBeNull();
    const states = ORDER_FILTERS.slice(1).map((filter) => filter.state);
    expect(states).toEqual(["PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP", "PICKED_UP", "DELIVERED", "CANCELLED_BEFORE_PICKUP"]);
    for (const state of states) {
      expect(VENDOR_ORDER_STATES as readonly string[]).toContain(state);
      expect(Object.values(VendorOrderState) as string[]).toContain(state);
    }
    expect(new Set(ORDER_FILTERS.map((filter) => filter.id)).size).toBe(ORDER_FILTERS.length);
  });

  it("names every pickup state in words", () => {
    for (const state of Object.values(FulfillmentStopState)) expect(STOP_STATE_LABEL[state], state).toBeTruthy();
    expect(stopStateLabel("PENDING_PACK")).toBe("Waiting for you to pack");
    expect(stopStateLabel("READY_FOR_PICKUP")).toBe("Packed and waiting for the rider");
    expect(stopStateLabel("COLLECTED")).toBe("Collected by the rider");
    expect(stopStateLabel("CANCELLED")).toBe("Pickup cancelled");
    expect(stopStateLabel(null)).toBe("No rider pickup planned yet");
  });

  it("counts items and waiting orders with the right plural", () => {
    expect(itemCountLabel(1)).toBe("1 item");
    expect(itemCountLabel(3)).toBe("3 items");
    expect(waitingOrdersLabel(1)).toBe("1 order is waiting for you to accept.");
    expect(waitingOrdersLabel(12)).toBe("12 orders are waiting for you to accept.");
    expect(ORDER_COPY.waitingTitle).toBe("Orders waiting for you");
  });
});

describe("calm Kigali times", () => {
  const at = "2026-12-23T10:00:00.000Z"; // 12:00 in Kigali
  const order = {
    state: "PAID_PENDING_ACCEPT",
    slaDeadlineAt: "2026-12-23T12:30:00.000Z",
    acceptedAt: null,
    readyForPickupAt: null,
    pickedUpAt: null,
    deliveredConfirmedAt: null,
    cancelledAt: null,
    createdAt: "2026-12-23T09:45:00.000Z",
  };

  it("shows the hour in Kigali, and the day only when it is not today there", () => {
    expect(kigaliWhen("2026-12-23T12:30:00.000Z", at)).toEqual({ sameDay: true, text: "14:30" });
    expect(kigaliWhen("2026-12-24T06:30:00.000Z", at)).toEqual({ sameDay: false, text: "Thu 24 Dec, 08:30" });
    // 22:30 UTC is already the next day in Kigali.
    expect(kigaliWhen("2026-12-23T22:30:00.000Z", at)).toEqual({ sameDay: false, text: "Thu 24 Dec, 00:30" });
    expect(kigaliWhen("2026-12-23T22:30:00.000Z", "2026-12-23T22:05:00.000Z")).toEqual({ sameDay: true, text: "00:30" });
  });

  it("says what the shop is waiting on, as fixed words", () => {
    expect(orderTimeLabel(order, at)).toBe("Accept by 14:30");
    expect(orderTimeLabel({ ...order, slaDeadlineAt: "2026-12-24T06:30:00.000Z" }, at)).toBe("Accept by Thu 24 Dec, 08:30");
    expect(orderTimeLabel({ ...order, slaDeadlineAt: null }, at)).toBe("Waiting for acceptance");
    expect(orderTimeLabel({ ...order, state: "ACCEPTED", slaDeadlineAt: null, acceptedAt: "2026-12-23T09:50:00.000Z" }, at)).toBe("Accepted at 11:50");
    expect(orderTimeLabel({ ...order, state: "ACCEPTED", slaDeadlineAt: null }, at)).toBe("Accepted");
    expect(orderTimeLabel({ ...order, state: "READY_FOR_PICKUP", readyForPickupAt: "2026-12-23T09:55:00.000Z" }, at)).toBe("Ready since 11:55");
    expect(orderTimeLabel({ ...order, state: "PICKED_UP", pickedUpAt: "2026-12-22T14:00:00.000Z" }, at)).toBe("Collected on Tue 22 Dec, 16:00");
    expect(orderTimeLabel({ ...order, state: "IN_TRANSIT", pickedUpAt: "2026-12-23T08:00:00.000Z" }, at)).toBe("Collected at 10:00");
    expect(orderTimeLabel({ ...order, state: "DELIVERED", deliveredConfirmedAt: "2026-12-23T09:00:00.000Z" }, at)).toBe("Delivered at 11:00");
    expect(orderTimeLabel({ ...order, state: "CANCELLED_BEFORE_PICKUP", cancelledAt: "2026-12-23T09:59:00.000Z" }, at)).toBe("Cancelled at 11:59");
    expect(orderTimeLabel({ ...order, state: "ON_HOLD" }, at)).toBe("Placed at 11:45");
  });
});

describe("what an order screen offers", () => {
  const stop = (state: string, pickupCodeAttempts = 0, pickupCodeLocked = false) => ({ state, pickupCodeAttempts, pickupCodeLocked });

  it("offers one main step for each state", () => {
    expect(orderActions({ state: "PAID_PENDING_ACCEPT", stop: null })).toEqual({ primary: "ACCEPT", pickup: null, canCancel: true });
    expect(orderActions({ state: "ACCEPTED", stop: stop("PENDING_PACK") })).toEqual({ primary: "READY", pickup: null, canCancel: true });
    expect(orderActions({ state: "READY_FOR_PICKUP", stop: stop("READY_FOR_PICKUP") })).toEqual({ primary: null, pickup: "ENTRY", canCancel: true });
  });

  it("locks the code after five wrong tries and still lets the shop report no stock", () => {
    expect(orderActions({ state: "READY_FOR_PICKUP", stop: stop("READY_FOR_PICKUP", 5, true) })).toEqual({ primary: null, pickup: "LOCKED", canCancel: true });
  });

  it("offers nothing once the rider has the goods or the order is over", () => {
    const nothing = { primary: null, pickup: null, canCancel: false };
    expect(orderActions({ state: "READY_FOR_PICKUP", stop: stop("COLLECTED") })).toEqual(nothing);
    expect(orderActions({ state: "READY_FOR_PICKUP", stop: stop("CANCELLED") })).toEqual({ ...nothing, canCancel: true });
    for (const state of ["PICKED_UP", "IN_TRANSIT", "DELIVERED", "CANCELLED_BEFORE_PICKUP", "ON_HOLD"]) {
      expect(orderActions({ state, stop: stop("COLLECTED") }), state).toEqual(nothing);
    }
  });
});

describe("rider pickup code", () => {
  it("keeps four digits only", () => {
    expect(cleanPickupCode("12a 3456")).toBe("1234");
    expect(cleanPickupCode(" 0 0 7 ")).toBe("007");
    expect(cleanPickupCode("")).toBe("");
  });

  it("asks for all four digits before sending", () => {
    expect(pickupCodeProblem("")).toBe("Enter the 4-digit code the rider gives you.");
    expect(pickupCodeProblem("123")).toBe("Enter the 4-digit code the rider gives you.");
    expect(pickupCodeProblem("12345")).toBe("Enter the 4-digit code the rider gives you.");
    expect(pickupCodeProblem("12a4")).toBe("Enter the 4-digit code the rider gives you.");
    expect(pickupCodeProblem("0042")).toBeNull();
  });

  it("counts the tries left from the same limit the server uses", () => {
    expect(PICKUP_CODE_TRIES).toBe(MAX_PICKUP_CODE_ATTEMPTS);
    expect(pickupTriesLeft(0)).toBe(5);
    expect(pickupTriesLeft(3)).toBe(2);
    expect(pickupTriesLeft(9)).toBe(0);
    expect(triesLeftLabel(5)).toBe("5 tries left");
    expect(triesLeftLabel(1)).toBe("1 try left");
  });

  it("carries the anti-fraud line and the locked notice word for word", () => {
    expect(ORDER_COPY.pickupLead).toBe("Ask the BeautyBOX rider for their 4-digit pickup code before handing over the sealed bag");
    expect(ORDER_COPY.pickupLocked).toBe("Pickup code locked after 5 wrong tries. Contact BeautyBOX Operations to confirm handover.");
    expect(ORDER_COPY.confirmPickup).toBe("Confirm rider pickup");
  });
});

describe("cancelling for no stock", () => {
  it("names the exact order and the refund in RWF", () => {
    const copy = cancelDialogCopy("BB-7K2M-R1-1", 18000);
    expect(copy).toEqual({
      title: "Cancel order BB-7K2M-R1-1?",
      description: "The shopper will be refunded RWF 18,000 for your items. This cannot be undone.",
    });
    expect(`${copy.title} ${copy.description}`).toBe(
      "Cancel order BB-7K2M-R1-1? The shopper will be refunded RWF 18,000 for your items. This cannot be undone.",
    );
    expect(cancelDialogCopy("BB-9ZZZ-R2-3", 1250000).description).toContain("RWF 1,250,000");
  });

  it("names its buttons as the design does", () => {
    expect(ORDER_COPY.outOfStock).toBe("Item Out of Stock");
    expect(ORDER_COPY.cancelConfirm).toBe("Cancel my items");
    expect(ORDER_COPY.cancelKeep).toBe("Keep order");
    expect(ORDER_COPY.accept).toBe("Accept order");
    expect(ORDER_COPY.ready).toBe("Mark ready for rider");
    expect(ORDER_COPY.back).toBe("Back to orders");
  });
});

describe("when a request is refused", () => {
  it("stops the screen when another account is signed in, or none is", () => {
    expect(orderProblem({ status: 409, code: "ACCOUNT_CHANGED", message: "x" })).toEqual({
      message: "A different account is signed in now. Reload the page to continue.",
      stopped: true,
      reload: false,
    });
    expect(orderProblem({ status: 401, code: "UNAUTHORIZED", message: "x" })).toMatchObject({ stopped: true, message: "You are signed out. Sign in again to continue." });
  });

  it("reloads the order after a conflict and says so", () => {
    expect(orderProblem({ status: 409, code: "VERSION_CONFLICT", message: "x" })).toEqual({
      message: "This order changed since you opened it. The latest details are shown now. Check them, then try again.",
      stopped: false,
      reload: true,
    });
    expect(orderProblem({ status: 409, code: "ACTION_NOT_ALLOWED", message: "The rider has already collected these items." })).toEqual({
      message: "The rider has already collected these items.",
      stopped: false,
      reload: true,
    });
  });

  it("keeps the server's own words for a refusal and for a mistake in the form", () => {
    expect(orderProblem({ status: 403, code: "FORBIDDEN", message: "Your shop cannot act on orders right now." })).toMatchObject({
      message: "Your shop cannot act on orders right now.",
      stopped: false,
    });
    expect(orderProblem({ status: 422, code: "VALIDATION_ERROR", message: "That code is not right. 3 tries left." })).toEqual({
      message: "That code is not right. 3 tries left.",
      stopped: false,
      reload: true,
    });
    expect(orderProblem({ status: 404, code: "NOT_FOUND", message: "This item is unavailable." }).message).toBe(
      "This order is no longer in your list. Go back to your orders.",
    );
  });

  it("never claims a result it cannot confirm", () => {
    const uncertain = "We could not confirm whether that worked. Refresh to check before trying again.";
    expect(orderProblem({ status: 0, code: "UNCERTAIN", message: "x" })).toEqual({ message: uncertain, stopped: false, reload: true });
    expect(orderProblem({ status: 409, code: "IDEMPOTENCY_CONFLICT", message: "x" }).message).toBe(uncertain);
    expect(orderProblem(new Error("boom")).message).toBe(uncertain);
    expect(orderProblem({ status: 0, code: "NETWORK", message: "We couldn't reach BeautyBOX. Check your connection and try again." })).toEqual({
      message: "We couldn't reach BeautyBOX. Check your connection and try again.",
      stopped: false,
      reload: false,
    });
  });
});

describe("seller money", () => {
  it("names every ledger entry type in words", () => {
    for (const type of Object.values(LedgerEntryType)) expect(LEDGER_TYPE_LABEL[type], type).toBeTruthy();
    expect(ledgerTypeLabel("EARNING")).toBe("Order earning");
    expect(ledgerTypeLabel("RETURN_CLAWBACK")).toBe("Return adjustment");
    expect(ledgerTypeLabel("PAYOUT_DEBIT")).toBe("Payout reserved");
    expect(ledgerTypeLabel("PAYOUT_REVERSAL")).toBe("Payout returned to balance");
    expect(ledgerTypeLabel("MANUAL_ADJUSTMENT")).toBe("Adjustment");
  });

  it("names every payout state in words, with a tone for its pill", () => {
    for (const state of Object.values(PayoutState)) {
      expect(PAYOUT_STATE_LABEL[state], state).toBeTruthy();
      expect(PAYOUT_STATE_TONE[state], state).toBeTruthy();
    }
    expect(PAYOUT_STATE_LABEL).toEqual({
      DRAFT: "Preparing",
      PROCESSING: "Being sent",
      PAID: "Paid",
      FAILED: "Failed",
      NEEDS_REVIEW: "Under review",
      CANCELLED: "Cancelled",
    });
  });

  it("titles the three balances as the design does", () => {
    expect(MONEY_COPY.matured).toBe("Ready for next payout (Tue & Fri)");
    expect(MONEY_COPY.pending).toBe("Pending hold");
    expect(MONEY_COPY.total).toBe("Total balance");
    expect(MONEY_COPY.belowZero).toBe("Your balance is below zero. Future sales cover this before your next payout.");
    expect(MONEY_COPY.verified).toBe("Verified by BeautyBOX");
    expect(MONEY_COPY.unverified).toBe("Waiting for verification");
  });

  it("explains the hold in hours", () => {
    expect(holdExplanation(168, false)).toBe("Held for 168 hours after delivery.");
    expect(holdExplanation(168, true)).toBe("Held for 168 hours after delivery.");
    expect(holdExplanation(48, true)).toBe("Held for 48 hours after delivery. Faster payout is on for your shop.");
    expect(holdExplanation(1, false)).toBe("Held for 1 hour after delivery.");
  });

  it("never promises a payout that will not happen", () => {
    expect(maturedHelp(45000, false)).toBe("BeautyBOX pays this to your payout account on the next payout day.");
    expect(maturedHelp(45000, true)).toBe("Kept in your balance while payouts are paused.");
    expect(maturedHelp(0, false)).toBe("Nothing is ready for payout yet.");
    expect(maturedHelp(-4000, false)).toBe("Future sales cover this before your next payout.");
    expect(maturedHelp(-4000, true)).toBe("Future sales cover this before your next payout.");
  });

  it("writes an amount below zero with a minus sign, never by colour alone", () => {
    expect(formatSignedRwf(13500)).toBe("RWF 13,500");
    expect(formatSignedRwf(0)).toBe("RWF 0");
    expect(formatSignedRwf(-4000)).toBe("−RWF 4,000");
    expect(formatSignedRwf(13500, true)).toBe("+RWF 13,500");
    expect(formatSignedRwf(-1500, true)).toBe("−RWF 1,500");
    expect(formatSignedRwf(0, true)).toBe("RWF 0");
    expect(balanceAmount(-4000)).toEqual({ text: "−RWF 4,000", negative: true });
    expect(balanceAmount(0)).toEqual({ text: "RWF 0", negative: false });
  });
});
