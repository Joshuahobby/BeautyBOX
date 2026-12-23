import { formatRwf } from "@/modules/shared/money";

// The seller's Money screen (Phase 2 M3b-2): its wording and its amounts. Plain module, checked in
// tests/unit/phase2-m3b2-vendor-ui.test.ts. Internal codes never reach people. Wording for the
// founder to adjust here.

type Tone = "ok" | "warn" | "danger" | "plain";

/** What moved the shop's balance, in words a seller recognises. */
export const LEDGER_TYPE_LABEL: Record<string, string> = {
  EARNING: "Order earning",
  RETURN_CLAWBACK: "Return adjustment",
  RETURN_COLLECTION_FEE: "Return collection fee",
  RETURN_DELIVERY_REFUND: "Delivery fee refunded for a return",
  PAYOUT_DEBIT: "Payout reserved",
  PAYOUT_REVERSAL: "Payout returned to balance",
  MANUAL_ADJUSTMENT: "Adjustment",
};

export const ledgerTypeLabel = (type: string) => LEDGER_TYPE_LABEL[type] ?? "Balance update";

/** Where a payout to the shop stands. Always shown with an icon. */
export const PAYOUT_STATE_LABEL: Record<string, string> = {
  DRAFT: "Preparing",
  PROCESSING: "Being sent",
  PAID: "Paid",
  FAILED: "Failed",
  NEEDS_REVIEW: "Under review",
  CANCELLED: "Cancelled",
};

export const PAYOUT_STATE_TONE: Record<string, Tone> = {
  DRAFT: "plain",
  PROCESSING: "warn",
  PAID: "ok",
  FAILED: "danger",
  NEEDS_REVIEW: "warn",
  CANCELLED: "plain",
};

export const payoutStateLabel = (state: string) => PAYOUT_STATE_LABEL[state] ?? "Being updated";

export const MONEY_COPY = {
  title: "Money",
  refresh: "Refresh",
  refreshing: "Refreshing",
  updated: (time: string) => `Updated at ${time}.`,
  balances: "Your balance",
  matured: "Ready for next payout (Tue & Fri)",
  pending: "Pending hold",
  total: "Total balance",
  totalHelp: "Ready for payout plus pending hold.",
  belowZero: "Your balance is below zero. Future sales cover this before your next payout.",
  belowZeroTitle: "Balance below zero",
  holdTitle: "Payouts to your shop are paused",
  holdBody: "BeautyBOX Finance has paused payouts to your shop. Your earnings stay in your balance. Contact BeautyBOX Operations to find out more.",
  account: "Payout account",
  accountMethod: "Method",
  accountNumber: "Account",
  accountHolder: "Account holder",
  verified: "Verified by BeautyBOX",
  unverified: "Waiting for verification",
  unverifiedHelp: "BeautyBOX checks your payout account before the first payout.",
  noAccount: "No payout account is saved for your shop yet.",
  activity: "Balance activity",
  forOrder: (reference: string) => `Order ${reference}`,
  heldUntil: (when: string) => `Held until ${when}`,
  note: (note: string) => `Note from BeautyBOX: ${note}`,
  payouts: "Payouts",
  noPayouts: "No payouts yet. BeautyBOX pays out on Tuesdays and Fridays.",
  payoutTo: (destination: string) => `To ${destination}`,
  payoutStarted: (when: string) => `Started ${when}`,
  payoutFinished: (when: string) => `Finished ${when}`,
  payoutReference: (reference: string) => `Payment reference: ${reference}`,
  payoutFailure: (note: string) => `What went wrong: ${note}`,
  stoppedTitle: "This screen has stopped",
  reload: "Reload the page",
} as const;

const plural = new Intl.PluralRules("en-US");

/** Under "Ready for next payout": what happens to that amount, which the pause and a balance below zero both change. */
export function maturedHelp(maturedRwf: number, payoutHoldActive: boolean): string {
  if (maturedRwf < 0) return "Future sales cover this before your next payout.";
  if (maturedRwf === 0) return "Nothing is ready for payout yet.";
  if (payoutHoldActive) return "Kept in your balance while payouts are paused.";
  return "BeautyBOX pays this to your payout account on the next payout day.";
}

/** How long a new earning waits before it can be paid out (DR-171), in the hours the shop was promised. */
export function holdExplanation(holdHours: number, fastPayoutEnabled: boolean): string {
  const hours = `${holdHours.toLocaleString("en-US")} ${plural.select(holdHours) === "one" ? "hour" : "hours"}`;
  return `Held for ${hours} after delivery.${fastPayoutEnabled && holdHours < 168 ? " Faster payout is on for your shop." : ""}`;
}

/**
 * RWF that may be below zero: a debit in the list, or a balance the shop owes. The minus sign says
 * so in the text itself, never the colour alone. `showPlus` marks money coming in, for the activity list.
 */
export function formatSignedRwf(amountRwf: number, showPlus = false): string {
  if (amountRwf < 0) return `−${formatRwf(-amountRwf)}`;
  return `${showPlus && amountRwf > 0 ? "+" : ""}${formatRwf(amountRwf)}`;
}

/** A balance card's amount, and whether it is below zero. */
export const balanceAmount = (amountRwf: number) => ({ text: formatSignedRwf(amountRwf), negative: amountRwf < 0 });
