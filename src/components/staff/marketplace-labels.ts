import type { StaffOrderView, StaffVendorSliceView } from "@/modules/orders/staff-views";
import { formatRwf } from "@/modules/shared/money";

// Words and rules for the staff marketplace screens (Phase 2 M3b-2): Staff -> Orders (shops and
// rider trips), Staff -> Finance (seller payouts) and Staff -> Vendors (pilot visibility).
//
// Everything here is plain data in, plain data out, so server pages, client dialogs and unit tests
// share it. Each "can..." rule repeats a guard the server applies again when the request arrives;
// it only decides which buttons are worth showing.

// ---- Payout refusals -----------------------------------------------------------------------------

export const PAYOUT_CODES = [
  "PAYOUT_OUTSTANDING",
  "PAYOUT_ON_HOLD",
  "PAYOUT_DESTINATION_MISSING",
  "PAYOUT_COOLDOWN",
  "PAYOUT_DESTINATION_UNVERIFIED",
  "PAYOUT_BELOW_MINIMUM",
  "PAYOUT_OVER_BALANCE",
  "PAYOUT_NOT_DRAFT",
  "PAYOUT_SAME_APPROVER",
  "PAYOUT_SOLO_ADMIN_ONLY",
  "PAYOUT_SOLO_NOTE_REQUIRED",
  "PAYOUT_TRANSITION_NOT_ALLOWED",
  "PAYOUT_REFERENCE_REQUIRED",
] as const;

export type PayoutCode = (typeof PAYOUT_CODES)[number];

/** What Finance reads when a payout request is refused: what happened and what to do next. */
export const PAYOUT_CODE_MESSAGE: Record<PayoutCode, string> = {
  PAYOUT_OUTSTANDING: "This shop already has a payout in progress. Finish or cancel that payout first.",
  PAYOUT_ON_HOLD: "Payouts to this shop are on hold. Nothing can be paid until the hold is lifted.",
  PAYOUT_DESTINATION_MISSING: "This shop has not given a payout account yet. Ask the seller to add one in the seller app.",
  PAYOUT_COOLDOWN: "The shop changed its payout account less than 24 hours ago. Wait until 24 hours have passed, then try again.",
  PAYOUT_DESTINATION_UNVERIFIED: "The shop's current payout account is not verified. Verify it on the shop's page, then reserve a new payout.",
  PAYOUT_BELOW_MINIMUM: "This amount is below the minimum payout.",
  PAYOUT_OVER_BALANCE: "This amount is more than the shop's matured balance.",
  PAYOUT_NOT_DRAFT: "Only a draft payout can be approved. Reload to see where this payout stands now.",
  PAYOUT_SAME_APPROVER: "A second reviewer must approve this payout. You reserved it, so someone else has to approve it.",
  PAYOUT_SOLO_ADMIN_ONLY: "Only an administrator can approve a payout they reserved themselves. Ask a second reviewer to approve it.",
  PAYOUT_SOLO_NOTE_REQUIRED: "Write a note saying why you are approving your own payout.",
  PAYOUT_TRANSITION_NOT_ALLOWED: "This payout cannot be given that outcome from where it stands now.",
  PAYOUT_REFERENCE_REQUIRED: "Enter the transfer reference before marking this payout as paid.",
};

/** Refusals whose server message adds a fact the fixed text cannot hold (an amount, the state). */
const WITH_SERVER_DETAIL: ReadonlySet<PayoutCode> = new Set(["PAYOUT_BELOW_MINIMUM", "PAYOUT_OVER_BALANCE", "PAYOUT_TRANSITION_NOT_ALLOWED"]);

const isPayoutCode = (value: unknown): value is PayoutCode => typeof value === "string" && (PAYOUT_CODES as readonly string[]).includes(value);

/** The message for a failed payout request: by its payout code when it has one, else the server's own. */
export function payoutFailureMessage(payoutCode: string | null | undefined, serverMessage: string): string {
  const detail = serverMessage.trim();
  if (!isPayoutCode(payoutCode)) return detail || "Something went wrong. Please try again.";
  const message = PAYOUT_CODE_MESSAGE[payoutCode];
  return WITH_SERVER_DETAIL.has(payoutCode) && detail ? `${message} ${detail}` : message;
}

// ---- Rider pickup codes --------------------------------------------------------------------------

/**
 * A rider pickup code for the screen: digits two spaces apart (4  8  2  9) and a label that reads
 * them one by one. Takes the code plain or already spaced. Null for anything but four digits, so a
 * damaged value is never shown as a code.
 */
export function pickupCodeDisplay(code: string): { spaced: string; ariaLabel: string } | null {
  const digits = code.replace(/ /g, "");
  if (!/^\d{4}$/.test(digits)) return null;
  const each = digits.split("");
  return { spaced: each.join("  "), ariaLabel: `Rider pickup code: ${each.join(", ")}` };
}

/** Why a stop in the dispatch brief shows no code; null when it has one to show. */
export function pickupCodeNotice(
  stop: { sellerType: "FIRST_PARTY" | "THIRD_PARTY"; state: string; pickupCodeLocked: boolean; hasCode: boolean },
  choicePending: boolean,
): string | null {
  if (stop.state === "COLLECTED") return "Already collected";
  if (stop.sellerType === "FIRST_PARTY") return "No code needed";
  if (stop.pickupCodeLocked) return "Code locked";
  if (stop.hasCode) return null;
  if (choicePending) return "Code hidden while shopper choice is open";
  return "No code to show. Reload the order.";
}

// ---- The order's shops and rider trips -----------------------------------------------------------

/** The part of a staff order the marketplace section reads. It never holds a pickup code. */
export type MarketplaceOrder = Pick<
  StaffOrderView,
  "id" | "reference" | "version" | "state" | "totalRwf" | "hasThirdParty" | "complaintPayoutHoldActive" | "shopperChoiceState" | "shopperChoiceDeadlineAt" | "vendorSlices" | "fulfillments"
>;

type Slice = StaffVendorSliceView;
type Trip = MarketplaceOrder["fulfillments"][number];

export const SLICE_STATE_LABEL: Record<string, string> = {
  AWAITING_PAYMENT: "Awaiting payment",
  PAID_PENDING_ACCEPT: "Waiting for the shop",
  ACCEPTED: "Shop is packing",
  READY_FOR_PICKUP: "Ready for the rider",
  PICKED_UP: "Collected by the rider",
  IN_TRANSIT: "On the way",
  DELIVERED: "Delivered",
  CANCELLED_BEFORE_PICKUP: "Cancelled",
  ON_HOLD: "On hold",
};

export const STOP_STATE_LABEL: Record<string, string> = {
  PENDING_PACK: "Being packed",
  READY_FOR_PICKUP: "Ready to collect",
  COLLECTED: "Collected",
  CANCELLED: "Pickup cancelled",
};

export const TRIP_STATE_LABEL: Record<string, string> = {
  UNASSIGNED: "No rider yet",
  ASSIGNED: "Rider assigned",
  COLLECTED: "With the rider",
  DELIVERED: "Delivered",
  FAILED_ATTEMPT: "Delivery attempt failed",
  RETURNED: "Returned to BeautyBOX",
};

export type PillTone = "ok" | "warn" | "danger" | "plain";

export const SLICE_STATE_TONE: Record<string, PillTone> = {
  PAID_PENDING_ACCEPT: "warn",
  DELIVERED: "ok",
  CANCELLED_BEFORE_PICKUP: "danger",
  ON_HOLD: "warn",
};

export const TRIP_STATE_TONE: Record<string, PillTone> = { DELIVERED: "ok", FAILED_ATTEMPT: "danger", RETURNED: "warn" };

/** A Phase 1 order (BeautyBOX's own goods, one trip) keeps its screen exactly as it was. */
export function showsMarketplacePanel(order: Pick<MarketplaceOrder, "hasThirdParty" | "vendorSlices" | "fulfillments">): boolean {
  return order.hasThirdParty || order.fulfillments.length > 1 || order.vendorSlices.length > 1;
}

/** The dispatch brief holds live pickup codes: Operations only, and never for a cancelled order. */
export function showsDispatchBrief(order: Pick<MarketplaceOrder, "state" | "hasThirdParty" | "fulfillments">, canWriteFulfillment: boolean): boolean {
  return canWriteFulfillment && order.state !== "CANCELLED" && (order.hasThirdParty || order.fulfillments.length > 1);
}

const isLiveSlice = (slice: Slice) => slice.state !== "CANCELLED_BEFORE_PICKUP";
const liveStop = (slice: Slice) => (isLiveSlice(slice) && slice.stop && slice.stop.state !== "CANCELLED" ? slice.stop : null);
const tripOf = (order: Pick<MarketplaceOrder, "fulfillments">, fulfillmentId: string) => order.fulfillments.find((trip) => trip.id === fulfillmentId) ?? null;
const hasNotLeft = (trip: Trip | null) => trip !== null && (trip.state === "UNASSIGNED" || trip.state === "ASSIGNED") && trip.collectedAt === null;

/** The slices whose pickup is on this trip, in pickup order. */
export function tripSlices(order: Pick<MarketplaceOrder, "vendorSlices">, fulfillmentId: string): Slice[] {
  return order.vendorSlices
    .filter((slice) => liveStop(slice)?.fulfillmentId === fulfillmentId)
    .sort((a, b) => a.stop!.sequence - b.stop!.sequence);
}

/**
 * Operations confirms a shop's pickup without the code. The shop must have accepted: the stop is
 * ready with the slice ready, or still being packed with the slice accepted. Not while the shopper
 * is choosing whether to take the rest of the order.
 */
export function canOverridePickup(order: Pick<MarketplaceOrder, "state" | "shopperChoiceState">, slice: Slice): boolean {
  if (slice.sellerType !== "THIRD_PARTY" || order.state === "CANCELLED" || order.shopperChoiceState === "PENDING") return false;
  const stop = liveStop(slice);
  if (!stop) return false;
  const packed = stop.state === "READY_FOR_PICKUP" && slice.state === "READY_FOR_PICKUP";
  const accepted = stop.state === "PENDING_PACK" && slice.state === "ACCEPTED";
  return packed || accepted;
}

/** States a slice can still be cancelled from: before the rider has its goods. */
const CANCELLABLE_SLICE_STATES: ReadonlySet<string> = new Set(["AWAITING_PAYMENT", "PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP", "ON_HOLD"]);

/**
 * A shop's items that are on hold: the shop stopped taking orders (closed, suspended or paused) before the
 * payment was confirmed, so the items were never passed to it. They are cancelled automatically; staff see
 * them only in the moment before that, or when that cancellation could not go through.
 */
export function isHeldForStoppedShop(slice: Pick<Slice, "sellerType" | "state">): boolean {
  return slice.sellerType === "THIRD_PARTY" && slice.state === "ON_HOLD";
}

/**
 * A suspended shop's items, and items on hold because their shop stopped taking orders, can be cancelled so
 * the rest of the order still goes out, until the rider has them. On a dispatched order that means goods
 * still waiting for a trip that has not left.
 */
export function canCancelSuspendedSlice(order: Pick<MarketplaceOrder, "state" | "fulfillments">, slice: Slice): boolean {
  if (slice.sellerType !== "THIRD_PARTY" || (slice.sellerStatus !== "SUSPENDED" && !isHeldForStoppedShop(slice))) return false;
  if (order.state === "CANCELLED" || order.state === "DELIVERED" || !CANCELLABLE_SLICE_STATES.has(slice.state)) return false;
  if (order.state !== "DISPATCHED") return true;
  const stop = liveStop(slice);
  return stop !== null && stop.state !== "COLLECTED" && tripOf(order, stop.fulfillmentId)?.collectedAt === null;
}

/** Shops whose pickup can move to a new trip: not collected yet, on a trip that has not left. */
export function splitCandidates(order: Pick<MarketplaceOrder, "state" | "vendorSlices" | "fulfillments">): Slice[] {
  if (order.state === "CANCELLED") return [];
  return order.vendorSlices.filter((slice) => {
    const stop = liveStop(slice);
    return stop !== null && stop.state !== "COLLECTED" && hasNotLeft(tripOf(order, stop.fulfillmentId));
  });
}

/** Why this choice of shops cannot be split off; null when it can. Every trip must keep a pickup. */
export function splitSelectionError(order: Pick<MarketplaceOrder, "state" | "vendorSlices" | "fulfillments">, vendorOrderIds: readonly string[]): string | null {
  if (vendorOrderIds.length === 0) return "Choose at least one shop to move.";
  const chosen = new Set(vendorOrderIds);
  const moving = splitCandidates(order).filter((slice) => chosen.has(slice.id));
  if (moving.length !== chosen.size) return "One of these shops can no longer be moved. Reload the order.";
  for (const fulfillmentId of new Set(moving.map((slice) => slice.stop!.fulfillmentId))) {
    const staying = order.vendorSlices.some((slice) => liveStop(slice)?.fulfillmentId === fulfillmentId && !chosen.has(slice.id));
    if (!staying) return `Leave at least one shop on Trip ${tripOf(order, fulfillmentId)!.sequence}.`;
  }
  return null;
}

/** Whether any choice of shops could be split off at all. */
export function canOfferSplit(order: Pick<MarketplaceOrder, "state" | "vendorSlices" | "fulfillments">): boolean {
  return splitCandidates(order).some((slice) => splitSelectionError(order, [slice.id]) === null);
}

const listOf = new Intl.ListFormat("en-GB", { style: "long", type: "conjunction" });

/** The question the split dialog asks before it sends anything: the exact shops and the order. */
export function splitConfirmation(order: Pick<MarketplaceOrder, "reference" | "vendorSlices">, vendorOrderIds: readonly string[]): string {
  const chosen = new Set(vendorOrderIds);
  const shops = order.vendorSlices.filter((slice) => chosen.has(slice.id)).map((slice) => `${slice.sellerName} (${slice.reference})`);
  return `Move ${listOf.format(shops)} to a new rider trip on order ${order.reference}? The new trip is assigned, handed over and delivered on its own. This cannot be undone.`;
}

export type TripActions = {
  assign: boolean;
  handOver: boolean;
  /** Why the handover is not offered yet, when the trip is otherwise ready for it. */
  handOverBlocked: string | null;
  confirmDelivery: boolean;
  failedAttempt: boolean;
  hold: boolean;
  release: boolean;
};

const NO_TRIP_ACTIONS: TripActions = { assign: false, handOver: false, handOverBlocked: null, confirmDelivery: false, failedAttempt: false, hold: false, release: false };

/**
 * What can be done with one rider trip now. A trip carries goods when a live pickup is on it, or
 * when it is the first trip and a live slice has no pickup planned (BeautyBOX's own goods).
 */
export function tripActions(order: MarketplaceOrder, trip: Trip): TripActions {
  if (order.state === "CANCELLED") return NO_TRIP_ACTIONS;
  const firstSequence = Math.min(...order.fulfillments.map((t) => t.sequence));
  const onTrip = tripSlices(order, trip.id);
  const unplanned = order.vendorSlices.some((slice) => isLiveSlice(slice) && !liveStop(slice));
  const carries = onTrip.length > 0 || (trip.sequence === firstSequence && unplanned);
  const active = order.state === "PREPARING" || order.state === "DISPATCHED";
  const out = trip.state === "COLLECTED" || trip.state === "FAILED_ATTEMPT";
  const assign = carries && active && (trip.state === "UNASSIGNED" || trip.state === "ASSIGNED" || (order.state === "DISPATCHED" && trip.state === "FAILED_ATTEMPT"));
  const readyForHandover = carries && active && trip.state === "ASSIGNED" && trip.riderReference !== null;
  const handOverBlocked = !readyForHandover
    ? null
    : order.shopperChoiceState === "PENDING"
      ? "Wait for the shopper's choice before the handover."
      : onTrip.some((slice) => slice.sellerType === "THIRD_PARTY" && slice.stop!.state !== "COLLECTED")
        ? "Confirm every shop pickup on this trip before the handover."
        : null;
  return {
    assign,
    handOver: readyForHandover && handOverBlocked === null,
    handOverBlocked,
    confirmDelivery: carries && order.state === "DISPATCHED" && out,
    failedAttempt: carries && order.state === "DISPATCHED" && out,
    hold: carries && order.state !== "DELIVERED" && !trip.heldAtHub && trip.state !== "DELIVERED",
    release: trip.heldAtHub,
  };
}

export const TRIP_SCOPED_COMMANDS = ["ASSIGN_RIDER", "HAND_OVER", "CONFIRM_DELIVERY", "RECORD_FAILED_ATTEMPT"] as const;

/** On a marketplace order with rider trips, all four trip commands belong to the trip cards so none can leak into top-level Next steps on split or redelivery states. */
export function orderLevelRiderStepsSuppressed(order: MarketplaceOrder): readonly string[] {
  return showsMarketplacePanel(order) && order.fulfillments.length > 0 ? TRIP_SCOPED_COMMANDS : [];
}

/**
 * The order commands that the marketplace panel offers under a rider trip instead. The order page
 * leaves these out of "Next steps", so each appears once; a step no trip offers stays where it was.
 */
export function tripStepsShownPerTrip(order: MarketplaceOrder): string[] {
  if (!showsMarketplacePanel(order)) return [];
  const perTrip = order.fulfillments.map((trip) => tripActions(order, trip));
  const steps: [string, (actions: TripActions) => boolean][] = [
    ["ASSIGN_RIDER", (a) => a.assign],
    ["HAND_OVER", (a) => a.handOver || a.handOverBlocked !== null],
    ["CONFIRM_DELIVERY", (a) => a.confirmDelivery],
    ["RECORD_FAILED_ATTEMPT", (a) => a.failedAttempt],
  ];
  return steps.filter(([, offered]) => perTrip.some(offered)).map(([action]) => action);
}

// ---- Refund mismatch -----------------------------------------------------------------------------

type MismatchRefund = { state: string; verificationFlag: string | null; amountRwf: number; providerAmountRwf: number | null };

export type MismatchResolution = "ACCEPT_PROVIDER_AMOUNT" | "RECORD_EXTRA_SHORTFALL" | "MARK_UNDER_REVIEW_COMPLETE";

/** Finance settles a refund the provider completed for another amount. On every order, Phase 1 included. */
export function isMismatchResolvable(refund: Pick<MismatchRefund, "state" | "verificationFlag">, canApproveRefunds: boolean): boolean {
  return canApproveRefunds && refund.state === "SUCCEEDED" && refund.verificationFlag === "MISMATCH";
}

/** The ways to settle it. A gap paid by BeautyBOX exists only when the provider paid less than approved. */
export function mismatchOptions(refund: Pick<MismatchRefund, "amountRwf" | "providerAmountRwf">): { value: MismatchResolution; label: string }[] {
  const underpaid = refund.providerAmountRwf === null || refund.providerAmountRwf < refund.amountRwf;
  return [
    { value: "ACCEPT_PROVIDER_AMOUNT" as const, label: "Accept the amount the provider paid" },
    ...(underpaid ? [{ value: "RECORD_EXTRA_SHORTFALL" as const, label: "Accept it, and BeautyBOX pays the difference directly" }] : []),
    { value: "MARK_UNDER_REVIEW_COMPLETE" as const, label: "Review finished: record the amount confirmed" },
  ];
}

/** Without an amount from the provider, Finance must type the amount that was paid. */
export function mismatchAmountRequired(refund: Pick<MismatchRefund, "providerAmountRwf">): boolean {
  return refund.providerAmountRwf === null;
}

/**
 * What is wrong with the amount typed for a resolution (undefined when left blank), by the server's
 * own rules (resolveRefundMismatch), so Finance is told before anything is sent. Null when it can go.
 */
export function mismatchAmountError(
  refund: Pick<MismatchRefund, "amountRwf" | "providerAmountRwf">,
  resolution: MismatchResolution,
  typedRwf: number | undefined,
): string | null {
  const approved = refund.amountRwf;
  const reported = refund.providerAmountRwf;
  if (resolution === "MARK_UNDER_REVIEW_COMPLETE") {
    if (typedRwf === undefined) return reported === null || reported > approved ? "Enter the amount the review confirmed was paid." : null;
    if (reported !== null && typedRwf > reported) return `Enter at most ${formatRwf(reported)}, the amount the provider reported.`;
    return typedRwf === 0 ? "Enter an amount above 0." : null;
  }
  if (typedRwf === undefined) return reported === null ? "Enter the amount the provider paid." : null;
  if (reported !== null && typedRwf !== reported) return `The provider reported ${formatRwf(reported)}. Leave this blank to use that amount.`;
  if (resolution === "RECORD_EXTRA_SHORTFALL") {
    return typedRwf >= approved ? `BeautyBOX pays a difference only when the provider paid less than the ${formatRwf(approved)} approved.` : null;
  }
  return typedRwf === 0 ? "Enter an amount above 0." : null;
}

// ---- Shop visibility (pilot) ---------------------------------------------------------------------

export const MARKETPLACE_OFF_NOTE = "Shoppers cannot see any marketplace shop while Marketplace is off in Settings.";

/** The one visibility change on offer for a shop: show it, or hide it. Only an approved shop has one. */
export function visibilityAction(
  shop: { shopName: string; status: string; visibleToShoppers: boolean },
  marketplaceEnabled: boolean,
): { visible: boolean; triggerLabel: string; title: string; summary: string[]; warning?: string; confirmLabel: string } | null {
  if (shop.status !== "APPROVED") return null;
  if (shop.visibleToShoppers) {
    return {
      visible: false,
      triggerLabel: "Hide shop from shoppers",
      title: `Hide ${shop.shopName} from shoppers`,
      summary: [`${shop.shopName} and its products leave the shop pages and search. Orders already placed carry on as normal.`],
      confirmLabel: "Hide shop",
    };
  }
  return {
    visible: true,
    triggerLabel: "Show shop to shoppers",
    title: `Show ${shop.shopName} to shoppers`,
    summary: [`${shop.shopName} and its approved products appear to shoppers, who can order from it.`],
    ...(marketplaceEnabled ? {} : { warning: MARKETPLACE_OFF_NOTE }),
    confirmLabel: "Show shop",
  };
}

// ---- Seller payouts ------------------------------------------------------------------------------

export const PAYOUT_STATE_LABEL: Record<string, string> = {
  DRAFT: "Draft, waiting for approval",
  PROCESSING: "Approved, to be paid",
  PAID: "Paid",
  NEEDS_REVIEW: "Needs review",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
};

export const PAYOUT_STATE_SHORT: Record<string, string> = {
  DRAFT: "Draft",
  PROCESSING: "To be paid",
  PAID: "Paid",
  NEEDS_REVIEW: "Needs review",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
};

export const PAYOUT_STATE_TONE: Record<string, PillTone> = { PAID: "ok", NEEDS_REVIEW: "warn", FAILED: "danger", DRAFT: "warn" };

export const PAYOUT_FILTER_STATES = ["DRAFT", "PROCESSING", "NEEDS_REVIEW", "PAID", "FAILED", "CANCELLED"] as const;
export type PayoutFilterState = (typeof PAYOUT_FILTER_STATES)[number];

export const isPayoutFilterState = (value: string | undefined): value is PayoutFilterState =>
  value !== undefined && (PAYOUT_FILTER_STATES as readonly string[]).includes(value);

/**
 * Dual control on a draft payout. Someone else's payout is simply reviewed. Your own needs a second
 * reviewer, unless you are an administrator, who may approve alone with a written note.
 */
export function payoutApprovalMode(input: { createdByStaffId: string; currentStaffId: string; isAdmin: boolean }): "REVIEWER" | "SOLO_ADMIN_NOTE" | "SECOND_REVIEWER_NEEDED" {
  if (input.createdByStaffId !== input.currentStaffId) return "REVIEWER";
  return input.isAdmin ? "SOLO_ADMIN_NOTE" : "SECOND_REVIEWER_NEEDED";
}

export const SECOND_REVIEWER_HINT = "A second reviewer must approve this payout";

export type PayoutOutcome = "PAID" | "FAILED" | "NEEDS_REVIEW";

/** The outcomes that can be recorded from a payout's state. A draft is only ever cancelled. */
export function payoutOutcomeOptions(state: string): { value: PayoutOutcome; label: string }[] {
  const paid = { value: "PAID" as const, label: "Paid: the transfer went through" };
  const failed = { value: "FAILED" as const, label: "Failed: the money goes back to the shop's balance" };
  if (state === "PROCESSING") return [paid, failed, { value: "NEEDS_REVIEW" as const, label: "Needs review: the result is not clear yet" }];
  if (state === "NEEDS_REVIEW") return [paid, failed];
  return [];
}

type HeldBalance = { maturedRwf: number; heldForReturnsRwf?: number };

/** What a payout can take now: the ready balance without what open return requests hold back (Phase 2 M4b). */
export const payableNow = ({ maturedRwf, heldForReturnsRwf = 0 }: HeldBalance): number => Math.max(0, maturedRwf - heldForReturnsRwf);

/** Why less than the ready balance can be paid; null when nothing is held back. */
export const heldLine = (seller: HeldBalance): string | null =>
  seller.heldForReturnsRwf
    ? `${formatRwf(seller.heldForReturnsRwf)} is held back for open return requests, so at most ${formatRwf(payableNow(seller))} can be paid now.`
    : null;

/** Why no payout can be reserved for a shop now, in a few calm words; null when one can. */
export function reserveBlocker(seller: {
  maturedRwf: number;
  payoutHoldActive: boolean;
  payoutDestinationMasked: string | null;
  payoutDestinationVerifiedAt: string | null;
  hasOutstandingPayout: boolean;
  heldForReturnsRwf?: number;
}): string | null {
  if (seller.hasOutstandingPayout) return "A payout is already in progress.";
  if (seller.payoutHoldActive) return "Payouts are on hold.";
  if (seller.maturedRwf < 0) return "The shop owes BeautyBOX money.";
  if (seller.maturedRwf === 0) return "Nothing is ready to pay yet.";
  if (payableNow(seller) === 0) return "All of it is held back for open return requests.";
  if (!seller.payoutDestinationMasked) return "No payout account yet.";
  if (!seller.payoutDestinationVerifiedAt) return "Verify the payout account first.";
  return null;
}

// ---- Dates and counts ----------------------------------------------------------------------------

const kigaliDate = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Kigali", day: "numeric", month: "short", year: "numeric" });

/** A calendar date as it is in Kigali (20 Dec 2026). */
export function formatKigaliDate(iso: string | Date): string {
  return kigaliDate.format(new Date(iso));
}

const pluralRules = new Intl.PluralRules("en-GB");

/** "1 wrong code", "3 wrong codes". */
export function countOf(count: number, one: string, other: string): string {
  return `${count} ${pluralRules.select(count) === "one" ? one : other}`;
}
