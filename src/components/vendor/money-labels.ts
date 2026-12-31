import { LEDGER_TYPE_LABEL, ledgerTypeLabel } from "@/modules/ledger/statement-wording";
import { formatRwf } from "@/modules/shared/money";

// The seller's Money screen (Phase 2 M3b-2): its wording and its amounts. Plain module, checked in
// tests/unit/phase2-m3b2-vendor-ui.test.ts. Internal codes never reach people. Wording for the
// founder to adjust here.

type Tone = "ok" | "warn" | "danger" | "plain";

// The names of ledger entry types live with the ledger, which the statement CSV also uses.
export { LEDGER_TYPE_LABEL, ledgerTypeLabel };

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
  // A closed shop sells nothing more, so nothing covers a balance below zero.
  belowZeroClosed: "Your balance is below zero and your shop is closed, so no future sale covers it. Contact BeautyBOX support to settle it.",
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
  /** An earlier, closed shop of the same seller (DR-223): nothing of it can be changed, so no "yet". */
  noAccountEarlier: "No payout account is saved for this shop.",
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
  statementsProblem: "We could not refresh your statements.",
  stoppedTitle: "This screen has stopped",
  reload: "Reload the page",
} as const;

/**
 * The payout-account screen (DR-222): the owner of an approved shop, or of a closed one, changes where BeautyBOX
 * pays the shop, with an e-mailed code. Wording for the founder to adjust here.
 */
export const PAYOUT_ACCOUNT_COPY = {
  title: "Payout account",
  lead: "BeautyBOX pays your shop to this account. To add or change it, we e-mail you a code to make sure it is you. Payouts then wait 24 hours, and until BeautyBOX has checked the new account.",
  current: "Your payout account now",
  none: MONEY_COPY.noAccount,
  newAccount: "New payout account",
  method: "Payout method",
  bankNumber: "Bank account number",
  bankHelp: "Letters and digits only, 6 to 34 characters.",
  mobileNumber: "Mobile Money number",
  mobileHelp: "A Rwanda mobile number registered for Mobile Money.",
  holder: "Name on the account",
  holderHelp: "Must match the name on your National ID or RDB certificate so payouts are not delayed.",
  send: "Send me a code",
  sending: "Sending the code",
  codeSent: (email: string | null) => `We sent a 6-digit code to ${email ?? "your e-mail address"}. It works for 10 minutes and only for the account below.`,
  code: "6-digit code",
  confirm: "Save this payout account",
  confirming: "Saving your payout account",
  resend: "Send a new code",
  edit: "Change the details",
  savedTitle: "Your payout account is saved",
  savedBody: "Payouts wait 24 hours, and until BeautyBOX has checked the new account. We have e-mailed you about the change.",
  sameTitle: "This is already your payout account",
  sameBody: "Nothing was changed.",
  failed: "Something went wrong. Please try again.",
  expired: "Your code has expired. Send a new one.",
  codeDigits: "Enter the 6 digits from the e-mail.",
  change: "Change payout account",
  add: "Add a payout account",
  ownerOnly: "Only the owner of an approved shop can change the payout account.",
  ownerOnlyClosed: "Only the owner of the shop can change the payout account.",
  backToMoney: "Back to Money",
  backToSettings: "Back to shop settings",
  backToClosed: "Back to your closed shop",
} as const;

/**
 * The line under the "Verified" or "Waiting for verification" pill on the payout-account screen: what still stands
 * between the shop and a payout to this account. `waitsUntil` is the end of the 24-hour wait as the seller reads it.
 * Null when the account is checked and no wait is running.
 */
export function payoutAccountWait(account: { verifiedAt: string | null }, waitsUntil: string | null): string | null {
  const wait = waitsUntil ? `No payout before ${waitsUntil}.` : null;
  if (account.verifiedAt) return wait;
  return wait ? `BeautyBOX checks this account before it pays you. ${wait}` : "BeautyBOX checks this account before it pays you.";
}

const plural = new Intl.PluralRules("en-US");

/** The part of that amount an open return request holds back (Phase 2 M4b): how much, never who asked or why. */
export const waitsForReturn = (heldRwf: number): string | null => (heldRwf > 0 ? `${formatRwf(heldRwf)} waits for a return request.` : null);

/** Under "Ready for next payout": what happens to that amount, which the pause, a balance below zero and an open return request change. */
export function maturedHelp(maturedRwf: number, payoutHoldActive: boolean, heldRwf = 0, closed = false): string {
  if (maturedRwf < 0) return closed ? "Your shop owes this to BeautyBOX. Contact BeautyBOX support to settle it." : "Future sales cover this before your next payout.";
  if (maturedRwf === 0) return "Nothing is ready for payout yet.";
  if (payoutHoldActive) return "Kept in your balance while payouts are paused.";
  if (heldRwf >= maturedRwf) return "BeautyBOX pays it when the return is finished.";
  if (heldRwf > 0) return "BeautyBOX pays the rest to your payout account on the next payout day.";
  return "BeautyBOX pays this to your payout account on the next payout day.";
}

export type ClosedShopNote = { tone: "info" | "warning"; title: string; body: string };

/**
 * What a closed shop reads at the top of its money screen. The owner can close a shop only when it is owed money that can be
 * paid or nothing, but BeautyBOX can close one that owes BeautyBOX, or is owed money with no payout account Finance has
 * checked, so this never promises a payout the shop will not get. A closed shop's owner can still add or change the
 * payout account (DR-222), and the note says so where that is what stands in the way.
 */
export function closedShopNote(money: { totalRwf: number; hasAccount: boolean; accountChecked: boolean; payoutHoldActive: boolean }): ClosedShopNote {
  const statements = "Your statements stay here to read.";
  const ask = "If you need anything else, contact BeautyBOX support.";
  const title = "Shoppers can no longer see your shop";
  if (money.totalRwf < 0) {
    return { tone: "warning", title: "Your shop owes BeautyBOX money", body: `${MONEY_COPY.belowZeroClosed} ${statements}` };
  }
  if (money.totalRwf === 0) return { tone: "info", title, body: `BeautyBOX holds no money for your shop. ${statements} ${ask}` };
  if (!money.hasAccount) {
    return {
      tone: "warning", title: "BeautyBOX cannot pay you yet",
      body: `BeautyBOX holds money for your shop but has no payout account for it. Add one under Payout account below. BeautyBOX pays you once it has checked the account. ${statements}`,
    };
  }
  if (!money.accountChecked) {
    return {
      tone: "warning", title: "BeautyBOX cannot pay you yet",
      body: `BeautyBOX has not checked your payout account yet, so it cannot pay it. If the account under Payout account below is wrong, change it there. ${statements} ${ask}`,
    };
  }
  if (money.payoutHoldActive) {
    return { tone: "info", title, body: `BeautyBOX is holding payouts to your shop for now, as the notice below says. ${statements} ${ask}` };
  }
  return { tone: "info", title, body: `BeautyBOX pays the balance below to your payout account on its payout days, as each part is ready. ${statements} ${ask}` };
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
