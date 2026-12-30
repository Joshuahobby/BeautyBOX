import { describe, expect, it } from "vitest";
import {
  canCancelSuspendedSlice,
  isHeldForStoppedShop,
  canOfferSplit,
  canOverridePickup,
  formatKigaliDate,
  isMismatchResolvable,
  mismatchAmountError,
  mismatchAmountRequired,
  mismatchOptions,
  orderLevelRiderStepsSuppressed,
  PAYOUT_CODE_MESSAGE,
  PAYOUT_CODES,
  payoutApprovalMode,
  payoutFailureMessage,
  payoutOutcomeOptions,
  pickupCodeDisplay,
  pickupCodeNotice,
  reserveBlocker,
  showsDispatchBrief,
  showsMarketplacePanel,
  splitCandidates,
  splitConfirmation,
  splitSelectionError,
  TRIP_SCOPED_COMMANDS,
  tripActions,
  tripStepsShownPerTrip,
  visibilityAction,
  type MarketplaceOrder,
} from "@/components/staff/marketplace-labels";

// Staff -> Orders, Finance and Vendors marketplace screens (Phase 2 M3b-2 Task 4). The screens are
// thin: what they offer and what they say is decided by these helpers, which are tested here.

type Slice = MarketplaceOrder["vendorSlices"][number];
type Trip = MarketplaceOrder["fulfillments"][number];

const TRIP_1 = "11111111-1111-4111-8111-111111111111";
const TRIP_2 = "22222222-2222-4222-8222-222222222222";

function trip(over: Partial<Trip> = {}): Trip {
  return { id: TRIP_1, sequence: 1, state: "UNASSIGNED", riderReference: null, heldAtHub: false, splitReason: null, collectedAt: null, deliveredAt: null, deliveredConfirmedAt: null, ...over };
}

function slice(n: number, over: Partial<Slice> = {}, stop: Partial<NonNullable<Slice["stop"]>> | null = {}): Slice {
  return {
    id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`,
    reference: `BB-7K2M-R1-${n}`,
    sellerId: `bbbbbbbb-bbbb-4bbb-8bbb-00000000000${n}`,
    sellerName: ["BeautyBOX", "Kigali Glow", "Nyamirambo Naturals", "Kimironko Curls"][n] ?? `Shop ${n}`,
    sellerType: n === 0 ? "FIRST_PARTY" : "THIRD_PARTY",
    sellerStatus: "APPROVED",
    state: "ACCEPTED",
    subtotalRwf: 18_000,
    slaDeadlineAt: null,
    acceptedAt: null,
    readyForPickupAt: null,
    pickedUpAt: null,
    deliveredConfirmedAt: null,
    cancelledAt: null,
    cancellationReason: null,
    stop:
      stop === null
        ? null
        : { id: `cccccccc-cccc-4ccc-8ccc-00000000000${n}`, fulfillmentId: TRIP_1, fulfillmentSequence: 1, state: "PENDING_PACK", sequence: n + 1, pickupCodeAttempts: 0, pickupCodeLocked: false, ...stop },
    ...over,
  };
}

function order(over: Partial<MarketplaceOrder> = {}): MarketplaceOrder {
  return {
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    reference: "BB-7K2M",
    version: 7,
    state: "PREPARING",
    totalRwf: 56_000,
    hasThirdParty: true,
    complaintPayoutHoldActive: false,
    shopperChoiceState: null,
    shopperChoiceDeadlineAt: null,
    vendorSlices: [slice(1), slice(2)],
    fulfillments: [trip()],
    ...over,
  };
}

describe("payout refusal codes", () => {
  it("has a plain-English message for each of the 13 codes", () => {
    expect([...PAYOUT_CODES].sort()).toEqual(
      [
        "PAYOUT_OUTSTANDING", "PAYOUT_ON_HOLD", "PAYOUT_DESTINATION_MISSING", "PAYOUT_COOLDOWN", "PAYOUT_DESTINATION_UNVERIFIED",
        "PAYOUT_BELOW_MINIMUM", "PAYOUT_OVER_BALANCE", "PAYOUT_NOT_DRAFT", "PAYOUT_SAME_APPROVER", "PAYOUT_SOLO_ADMIN_ONLY",
        "PAYOUT_SOLO_NOTE_REQUIRED", "PAYOUT_TRANSITION_NOT_ALLOWED", "PAYOUT_REFERENCE_REQUIRED",
      ].sort(),
    );
    expect(Object.keys(PAYOUT_CODE_MESSAGE).sort()).toEqual([...PAYOUT_CODES].sort());
    const messages = PAYOUT_CODES.map((code) => PAYOUT_CODE_MESSAGE[code]);
    expect(new Set(messages).size).toBe(13);
    for (const message of messages) {
      expect(message).toMatch(/^[A-Z].+\.$/);
      // Plain English: no enum names, no jargon, no raw arrow.
      expect(message).not.toMatch(/PAYOUT_|[A-Z]{2,}_[A-Z]|→|\bbps\b|clawback|VendorLedgerEntry/);
    }
  });

  it.each([
    ["PAYOUT_OUTSTANDING", /already has a payout in progress/],
    ["PAYOUT_ON_HOLD", /on hold/],
    ["PAYOUT_DESTINATION_MISSING", /has not given a payout account/],
    ["PAYOUT_COOLDOWN", /24 hours/],
    ["PAYOUT_DESTINATION_UNVERIFIED", /not verified/],
    ["PAYOUT_BELOW_MINIMUM", /below the minimum payout/],
    ["PAYOUT_OVER_BALANCE", /more than the shop's matured balance/],
    ["PAYOUT_NOT_DRAFT", /Only a draft payout/],
    ["PAYOUT_SAME_APPROVER", /second reviewer must approve/],
    ["PAYOUT_SOLO_ADMIN_ONLY", /Only an administrator/],
    ["PAYOUT_SOLO_NOTE_REQUIRED", /Write a note/],
    ["PAYOUT_TRANSITION_NOT_ALLOWED", /cannot be given that outcome/],
    ["PAYOUT_REFERENCE_REQUIRED", /transfer reference/],
  ] as const)("%s says what to do", (code, expected) => {
    expect(payoutFailureMessage(code, "server text")).toMatch(expected);
  });

  it("adds the server's detail where it carries the amount or the state", () => {
    expect(payoutFailureMessage("PAYOUT_BELOW_MINIMUM", "The minimum payout is RWF 5,000.")).toBe(
      `${PAYOUT_CODE_MESSAGE.PAYOUT_BELOW_MINIMUM} The minimum payout is RWF 5,000.`,
    );
    expect(payoutFailureMessage("PAYOUT_OVER_BALANCE", "At most RWF 40,000 can be paid out now.")).toContain("At most RWF 40,000 can be paid out now.");
    expect(payoutFailureMessage("PAYOUT_TRANSITION_NOT_ALLOWED", "A paid payout cannot be marked failed.")).toContain("A paid payout cannot be marked failed.");
    // Every other code stands on its own.
    expect(payoutFailureMessage("PAYOUT_ON_HOLD", "Payouts to this shop are on hold.")).toBe(PAYOUT_CODE_MESSAGE.PAYOUT_ON_HOLD);
  });

  it("falls back to the server's own message for an error without a known payout code", () => {
    expect(payoutFailureMessage(undefined, "This payout changed since you opened it.")).toBe("This payout changed since you opened it.");
    expect(payoutFailureMessage("PAYOUT_SOMETHING_NEW", "A later rule refused this.")).toBe("A later rule refused this.");
    expect(payoutFailureMessage(null, "")).toBe("Something went wrong. Please try again.");
  });
});

describe("rider pickup code", () => {
  it("is shown digit by digit and read digit by digit", () => {
    expect(pickupCodeDisplay("4829")).toEqual({ spaced: "4  8  2  9", ariaLabel: "Rider pickup code: 4, 8, 2, 9" });
    // The dispatch brief already sends it spaced: the result is the same.
    expect(pickupCodeDisplay("4  8  2  9")).toEqual({ spaced: "4  8  2  9", ariaLabel: "Rider pickup code: 4, 8, 2, 9" });
    // A leading zero is a digit like any other.
    expect(pickupCodeDisplay("0070")).toEqual({ spaced: "0  0  7  0", ariaLabel: "Rider pickup code: 0, 0, 7, 0" });
  });

  it("shows nothing rather than a code that is not four digits", () => {
    for (const bad of ["", "482", "48291", "48a9", "4 8 2"]) expect(pickupCodeDisplay(bad)).toBeNull();
  });

  it("says why a stop has no code", () => {
    const shop = { sellerType: "THIRD_PARTY" as const, state: "READY_FOR_PICKUP" as const, pickupCodeLocked: false, hasCode: false };
    expect(pickupCodeNotice({ ...shop, state: "COLLECTED" }, false)).toBe("Already collected");
    expect(pickupCodeNotice({ ...shop, pickupCodeLocked: true }, false)).toBe("Code locked");
    expect(pickupCodeNotice(shop, true)).toBe("Code hidden while shopper choice is open");
    // Collected wins over everything; a locked code stays locked while the shopper decides.
    expect(pickupCodeNotice({ ...shop, state: "COLLECTED", pickupCodeLocked: true }, true)).toBe("Already collected");
    expect(pickupCodeNotice({ ...shop, pickupCodeLocked: true }, true)).toBe("Code locked");
    expect(pickupCodeNotice({ ...shop, sellerType: "FIRST_PARTY" }, false)).toBe("No code needed");
    expect(pickupCodeNotice(shop, false)).toBe("No code to show. Reload the order.");
    expect(pickupCodeNotice({ ...shop, hasCode: true }, false)).toBeNull();
  });
});

describe("which orders show the marketplace section and the dispatch brief", () => {
  const phase1 = order({ hasThirdParty: false, vendorSlices: [slice(0, {}, null)], fulfillments: [trip()] });

  it("leaves a Phase 1 order exactly as it was", () => {
    expect(showsMarketplacePanel(phase1)).toBe(false);
    expect(showsMarketplacePanel({ ...phase1, vendorSlices: [], fulfillments: [] })).toBe(false);
    expect(showsDispatchBrief(phase1, true)).toBe(false);
  });

  it("shows the section for a shop's items, more than one slice or more than one trip", () => {
    expect(showsMarketplacePanel(order())).toBe(true);
    expect(showsMarketplacePanel({ ...phase1, vendorSlices: [slice(0, {}, null), slice(0, { id: "x" }, null)] })).toBe(true);
    expect(showsMarketplacePanel({ ...phase1, fulfillments: [trip(), trip({ id: TRIP_2, sequence: 2 })] })).toBe(true);
  });

  it("offers the dispatch brief to Operations only, and never for a cancelled order", () => {
    expect(showsDispatchBrief(order(), true)).toBe(true);
    expect(showsDispatchBrief(order(), false)).toBe(false);
    expect(showsDispatchBrief(order({ state: "CANCELLED" }), true)).toBe(false);
    expect(showsDispatchBrief({ ...phase1, fulfillments: [trip(), trip({ id: TRIP_2, sequence: 2 })] }, true)).toBe(true);
    // Two BeautyBOX slices on one trip have no pickup to brief.
    const twoOwnSlices = { ...phase1, vendorSlices: [slice(0, {}, null), slice(0, { id: "x" }, null)] };
    expect(showsDispatchBrief(twoOwnSlices, true)).toBe(false);
  });
});

describe("per-shop actions", () => {
  it("offers the pickup override only where the server accepts it", () => {
    const o = order();
    expect(canOverridePickup(o, slice(1))).toBe(true); // accepted, still packing
    expect(canOverridePickup(o, slice(1, { state: "READY_FOR_PICKUP" }, { state: "READY_FOR_PICKUP" }))).toBe(true);
    expect(canOverridePickup(o, slice(1, { state: "READY_FOR_PICKUP" }, { state: "READY_FOR_PICKUP", pickupCodeAttempts: 5, pickupCodeLocked: true }))).toBe(true);
    expect(canOverridePickup(o, slice(1, { state: "PAID_PENDING_ACCEPT" }))).toBe(false); // the shop has not accepted
    expect(canOverridePickup(o, slice(1, { state: "PICKED_UP" }, { state: "COLLECTED" }))).toBe(false);
    expect(canOverridePickup(o, slice(1, {}, { state: "CANCELLED" }))).toBe(false);
    expect(canOverridePickup(o, slice(1, {}, null))).toBe(false);
    expect(canOverridePickup(o, slice(0))).toBe(false); // BeautyBOX's own goods
    expect(canOverridePickup(order({ state: "CANCELLED" }), slice(1))).toBe(false);
    expect(canOverridePickup(order({ shopperChoiceState: "PENDING" }), slice(1))).toBe(false);
  });

  it("offers cancelling a suspended shop's items only before pickup", () => {
    const suspended = (over: Partial<Slice> = {}, stop: Partial<NonNullable<Slice["stop"]>> | null = {}) => slice(1, { sellerStatus: "SUSPENDED", ...over }, stop);
    expect(canCancelSuspendedSlice(order(), suspended())).toBe(true);
    expect(canCancelSuspendedSlice(order(), suspended({ state: "PAID_PENDING_ACCEPT" }))).toBe(true);
    expect(canCancelSuspendedSlice(order(), suspended({ state: "ON_HOLD" }))).toBe(true);
    expect(canCancelSuspendedSlice(order(), slice(1))).toBe(false); // the shop is not suspended
    expect(canCancelSuspendedSlice(order(), suspended({ sellerType: "FIRST_PARTY" }))).toBe(false);
    expect(canCancelSuspendedSlice(order(), suspended({ state: "CANCELLED_BEFORE_PICKUP" }))).toBe(false);
    for (const state of ["PICKED_UP", "IN_TRANSIT", "DELIVERED"] as const) expect(canCancelSuspendedSlice(order(), suspended({ state }))).toBe(false);
    expect(canCancelSuspendedSlice(order({ state: "CANCELLED" }), suspended())).toBe(false);
    expect(canCancelSuspendedSlice(order({ state: "DELIVERED" }), suspended())).toBe(false);
    // A dispatched order: only goods still waiting at the shop for a trip that has not left.
    const left = order({ state: "DISPATCHED", fulfillments: [trip({ state: "COLLECTED", collectedAt: "2026-12-23T09:00:00.000Z" })] });
    expect(canCancelSuspendedSlice(left, suspended())).toBe(false);
    const later = order({ state: "DISPATCHED", fulfillments: [trip({ state: "COLLECTED", collectedAt: "2026-12-23T09:00:00.000Z" }), trip({ id: TRIP_2, sequence: 2 })] });
    expect(canCancelSuspendedSlice(later, suspended({}, { fulfillmentId: TRIP_2, fulfillmentSequence: 2 }))).toBe(true);
    expect(canCancelSuspendedSlice(later, suspended({}, null))).toBe(false);
  });

  it("offers cancelling a shop's held items whatever the shop's status (DR-219)", () => {
    // On hold: the shop stopped taking orders before the payment was confirmed. It has no pickup stop.
    const held = (over: Partial<Slice> = {}) => slice(1, { state: "ON_HOLD", ...over }, null);
    expect(isHeldForStoppedShop(held())).toBe(true);
    expect(isHeldForStoppedShop(slice(1))).toBe(false);
    expect(isHeldForStoppedShop(held({ sellerType: "FIRST_PARTY" }))).toBe(false); // BeautyBOX's own goods follow their order
    for (const sellerStatus of ["APPROVED", "CLOSED", "SUSPENDED"] as const) expect(canCancelSuspendedSlice(order(), held({ sellerStatus }))).toBe(true);
    expect(canCancelSuspendedSlice(order(), held({ sellerType: "FIRST_PARTY" }))).toBe(false);
    expect(canCancelSuspendedSlice(order({ state: "CANCELLED" }), held())).toBe(false);
    expect(canCancelSuspendedSlice(order({ state: "DELIVERED" }), held())).toBe(false);
    // An open slice of a shop in good standing is still not offered.
    expect(canCancelSuspendedSlice(order(), slice(1, { state: "PAID_PENDING_ACCEPT" }))).toBe(false);
  });
});

describe("splitting an order into a separate trip", () => {
  const three = order({ vendorSlices: [slice(1), slice(2), slice(3)] });

  it("lists only the shops whose goods can still move", () => {
    const o = order({
      vendorSlices: [
        slice(1),
        slice(2, { state: "PICKED_UP" }, { state: "COLLECTED" }),
        slice(3, { state: "CANCELLED_BEFORE_PICKUP" }, { state: "CANCELLED" }),
        slice(0, {}, null),
      ],
    });
    expect(splitCandidates(o).map((s) => s.sellerName)).toEqual(["Kigali Glow"]);
    // A trip that has left cannot lose a stop.
    expect(splitCandidates(order({ fulfillments: [trip({ state: "COLLECTED" })] }))).toEqual([]);
    expect(splitCandidates(order({ state: "CANCELLED" }))).toEqual([]);
  });

  it("is offered only when a trip would keep a shop after the move", () => {
    expect(canOfferSplit(three)).toBe(true);
    expect(canOfferSplit(order())).toBe(true);
    expect(canOfferSplit(order({ vendorSlices: [slice(1)] }))).toBe(false);
    // One shop already on its own trip each: nothing left to split.
    expect(canOfferSplit(order({ vendorSlices: [slice(1), slice(2, {}, { fulfillmentId: TRIP_2, fulfillmentSequence: 2 })], fulfillments: [trip(), trip({ id: TRIP_2, sequence: 2 })] }))).toBe(false);
    // A collected stop still keeps its trip going, so the other shop can move.
    expect(canOfferSplit(order({ vendorSlices: [slice(1), slice(2, { state: "PICKED_UP" }, { state: "COLLECTED" })] }))).toBe(true);
  });

  it("refuses an empty choice and a choice that would empty a trip", () => {
    const ids = three.vendorSlices.map((s) => s.id);
    expect(splitSelectionError(three, [])).toBe("Choose at least one shop to move.");
    expect(splitSelectionError(three, ids)).toBe("Leave at least one shop on Trip 1.");
    expect(splitSelectionError(three, [ids[0]!, ids[1]!])).toBeNull();
    expect(splitSelectionError(three, ["not-on-this-order"])).toBe("One of these shops can no longer be moved. Reload the order.");
  });

  it("names the exact shops and the order before confirming", () => {
    const ids = three.vendorSlices.map((s) => s.id);
    expect(splitConfirmation(three, [ids[1]!])).toBe(
      "Move Nyamirambo Naturals (BB-7K2M-R1-2) to a new rider trip on order BB-7K2M? The new trip is assigned, handed over and delivered on its own. This cannot be undone.",
    );
    expect(splitConfirmation(three, [ids[2]!, ids[0]!])).toBe(
      "Move Kigali Glow (BB-7K2M-R1-1) and Kimironko Curls (BB-7K2M-R1-3) to a new rider trip on order BB-7K2M? The new trip is assigned, handed over and delivered on its own. This cannot be undone.",
    );
  });
});

describe("rider trip actions", () => {
  it("a trip in preparation can be given a rider, then handed over once every shop is collected", () => {
    const waiting = order();
    expect(tripActions(waiting, waiting.fulfillments[0]!)).toMatchObject({ assign: true, handOver: false, confirmDelivery: false, failedAttempt: false, hold: true, release: false });
    const assigned = order({ fulfillments: [trip({ state: "ASSIGNED", riderReference: "Moto 12" })] });
    expect(tripActions(assigned, assigned.fulfillments[0]!)).toMatchObject({ assign: true, handOver: false, handOverBlocked: "Confirm every shop pickup on this trip before the handover." });
    const collected = order({
      fulfillments: [trip({ state: "ASSIGNED", riderReference: "Moto 12" })],
      vendorSlices: [slice(1, { state: "PICKED_UP" }, { state: "COLLECTED" }), slice(2, { state: "PICKED_UP" }, { state: "COLLECTED" })],
    });
    expect(tripActions(collected, collected.fulfillments[0]!)).toMatchObject({ handOver: true, handOverBlocked: null });
  });

  it("nothing leaves while the shopper is choosing", () => {
    const o = order({
      shopperChoiceState: "PENDING",
      fulfillments: [trip({ state: "ASSIGNED", riderReference: "Moto 12" })],
      vendorSlices: [slice(1, { state: "PICKED_UP" }, { state: "COLLECTED" })],
    });
    expect(tripActions(o, o.fulfillments[0]!)).toMatchObject({ handOver: false, handOverBlocked: "Wait for the shopper's choice before the handover." });
  });

  it("a trip out with the rider can be delivered or fail, and each trip is judged on its own", () => {
    const o = order({
      state: "DISPATCHED",
      vendorSlices: [slice(1, { state: "IN_TRANSIT" }, { state: "COLLECTED" }), slice(2, {}, { fulfillmentId: TRIP_2, fulfillmentSequence: 2 })],
      fulfillments: [trip({ state: "COLLECTED", riderReference: "Moto 12", collectedAt: "2026-12-23T09:00:00.000Z" }), trip({ id: TRIP_2, sequence: 2, heldAtHub: true })],
    });
    expect(tripActions(o, o.fulfillments[0]!)).toMatchObject({ assign: false, handOver: false, confirmDelivery: true, failedAttempt: true });
    expect(tripActions(o, o.fulfillments[1]!)).toMatchObject({ assign: true, confirmDelivery: false, failedAttempt: false, hold: false, release: true });
  });

  it("a delivered trip, an emptied trip and a cancelled order offer nothing to do", () => {
    const delivered = order({ state: "DELIVERED", fulfillments: [trip({ state: "DELIVERED" })] });
    expect(tripActions(delivered, delivered.fulfillments[0]!)).toEqual({ assign: false, handOver: false, handOverBlocked: null, confirmDelivery: false, failedAttempt: false, hold: false, release: false });
    const emptied = order({ fulfillments: [trip(), trip({ id: TRIP_2, sequence: 2 })] });
    expect(tripActions(emptied, emptied.fulfillments[1]!)).toMatchObject({ assign: false, handOver: false, confirmDelivery: false, failedAttempt: false });
    const cancelled = order({ state: "CANCELLED" });
    expect(tripActions(cancelled, cancelled.fulfillments[0]!)).toMatchObject({ assign: false, hold: false, release: false });
  });

  it("a rider step leaves the order's Next steps only when a trip offers it", () => {
    expect(tripStepsShownPerTrip(order())).toEqual(["ASSIGN_RIDER"]);
    // A blocked handover is explained under its trip, so the order-level button goes too.
    const assigned = order({ fulfillments: [trip({ state: "ASSIGNED", riderReference: "Moto 12" })] });
    expect(tripStepsShownPerTrip(assigned)).toEqual(["ASSIGN_RIDER", "HAND_OVER"]);
    const out = order({
      state: "DISPATCHED",
      vendorSlices: [slice(1, { state: "IN_TRANSIT" }, { state: "COLLECTED" })],
      fulfillments: [trip({ state: "COLLECTED", riderReference: "Moto 12" })],
    });
    expect(tripStepsShownPerTrip(out)).toEqual(["CONFIRM_DELIVERY", "RECORD_FAILED_ATTEMPT"]);
    // A Phase 1 order, and an order with no trip yet, keep every step where it always was.
    expect(tripStepsShownPerTrip(order({ hasThirdParty: false, vendorSlices: [slice(1)] }))).toEqual([]);
    expect(tripStepsShownPerTrip(order({ fulfillments: [] }))).toEqual([]);
  });

  it("suppresses all four order-level trip commands on marketplace orders with trips and never offers hold on delivered orders", () => {
    const splitDispatched = order({
      state: "DISPATCHED",
      vendorSlices: [slice(1, { state: "DELIVERED" }, { state: "COLLECTED" }), slice(2, {}, { fulfillmentId: TRIP_2, fulfillmentSequence: 2 })],
      fulfillments: [trip({ state: "DELIVERED" }), trip({ id: TRIP_2, sequence: 2, state: "UNASSIGNED" })],
    });
    expect(orderLevelRiderStepsSuppressed(splitDispatched)).toEqual(TRIP_SCOPED_COMMANDS);

    const redeliveryDispatched = order({
      state: "DISPATCHED",
      fulfillments: [trip({ state: "ASSIGNED", riderReference: "Moto 12", collectedAt: "2026-12-23T09:00:00.000Z" })],
    });
    expect(orderLevelRiderStepsSuppressed(redeliveryDispatched)).toEqual(TRIP_SCOPED_COMMANDS);

    expect(orderLevelRiderStepsSuppressed(order({ hasThirdParty: false, vendorSlices: [slice(1)] }))).toEqual([]);
    expect(orderLevelRiderStepsSuppressed(order({ fulfillments: [] }))).toEqual([]);

    const deliveredWithEmptiedTrip = order({
      state: "DELIVERED",
      vendorSlices: [slice(1, { state: "DELIVERED" }, { state: "COLLECTED" })],
      fulfillments: [trip({ state: "DELIVERED" }), trip({ id: TRIP_2, sequence: 2, state: "UNASSIGNED" })],
    });
    expect(tripActions(deliveredWithEmptiedTrip, deliveredWithEmptiedTrip.fulfillments[1]!)).toMatchObject({ hold: false });
  });
});

describe("refund mismatch resolution", () => {
  const refund = { state: "SUCCEEDED", verificationFlag: "MISMATCH", amountRwf: 20_000, providerAmountRwf: 18_000 as number | null };

  it("is offered to Finance for a succeeded refund flagged as a mismatch, on any order", () => {
    expect(isMismatchResolvable(refund, true)).toBe(true);
    expect(isMismatchResolvable(refund, false)).toBe(false);
    expect(isMismatchResolvable({ ...refund, state: "PENDING" }, true)).toBe(false);
    expect(isMismatchResolvable({ ...refund, verificationFlag: "NEEDS_REVIEW" }, true)).toBe(false);
    expect(isMismatchResolvable({ ...refund, verificationFlag: null }, true)).toBe(false);
  });

  it("offers the shortfall only for an underpayment", () => {
    const values = (r: typeof refund) => mismatchOptions(r).map((o) => o.value);
    expect(values(refund)).toEqual(["ACCEPT_PROVIDER_AMOUNT", "RECORD_EXTRA_SHORTFALL", "MARK_UNDER_REVIEW_COMPLETE"]);
    expect(values({ ...refund, providerAmountRwf: 22_000 })).toEqual(["ACCEPT_PROVIDER_AMOUNT", "MARK_UNDER_REVIEW_COMPLETE"]);
    // The provider gave no amount: Finance confirms one, which may be an underpayment.
    expect(values({ ...refund, providerAmountRwf: null })).toEqual(["ACCEPT_PROVIDER_AMOUNT", "RECORD_EXTRA_SHORTFALL", "MARK_UNDER_REVIEW_COMPLETE"]);
    for (const option of mismatchOptions(refund)) expect(option.label).not.toMatch(/[A-Z]{2,}_[A-Z]/);
  });

  it("needs the confirmed amount only when the provider reported none", () => {
    expect(mismatchAmountRequired(refund)).toBe(false);
    expect(mismatchAmountRequired({ ...refund, providerAmountRwf: null })).toBe(true);
  });

  it("checks the typed amount the way the server does, before anything is sent", () => {
    const unknown = { ...refund, providerAmountRwf: null };
    const overpaid = { ...refund, providerAmountRwf: 22_000 };
    // The provider's amount is known: a blank amount uses it, and another amount is refused.
    expect(mismatchAmountError(refund, "ACCEPT_PROVIDER_AMOUNT", undefined)).toBeNull();
    expect(mismatchAmountError(refund, "ACCEPT_PROVIDER_AMOUNT", 18_000)).toBeNull();
    expect(mismatchAmountError(refund, "ACCEPT_PROVIDER_AMOUNT", 17_000)).toMatch(/provider reported RWF 18,000/);
    expect(mismatchAmountError(refund, "RECORD_EXTRA_SHORTFALL", 19_000)).toMatch(/provider reported RWF 18,000/);
    // The provider gave no amount: Finance must type it.
    expect(mismatchAmountError(unknown, "ACCEPT_PROVIDER_AMOUNT", undefined)).toMatch(/Enter the amount/);
    expect(mismatchAmountError(unknown, "ACCEPT_PROVIDER_AMOUNT", 18_000)).toBeNull();
    expect(mismatchAmountError(unknown, "MARK_UNDER_REVIEW_COMPLETE", undefined)).toMatch(/Enter the amount/);
    // BeautyBOX pays a difference only when the provider paid less than approved.
    expect(mismatchAmountError(unknown, "RECORD_EXTRA_SHORTFALL", 20_000)).toMatch(/less than the RWF 20,000 approved/);
    expect(mismatchAmountError(unknown, "RECORD_EXTRA_SHORTFALL", 15_000)).toBeNull();
    // A finished review: at most what the provider reported, and typed when the provider paid too much.
    expect(mismatchAmountError(refund, "MARK_UNDER_REVIEW_COMPLETE", undefined)).toBeNull();
    expect(mismatchAmountError(refund, "MARK_UNDER_REVIEW_COMPLETE", 19_000)).toMatch(/at most RWF 18,000/);
    expect(mismatchAmountError(overpaid, "MARK_UNDER_REVIEW_COMPLETE", undefined)).toMatch(/Enter the amount/);
    expect(mismatchAmountError(overpaid, "MARK_UNDER_REVIEW_COMPLETE", 20_000)).toBeNull();
    // A succeeded refund is never recorded as nothing paid.
    expect(mismatchAmountError(unknown, "ACCEPT_PROVIDER_AMOUNT", 0)).toMatch(/above 0/);
    expect(mismatchAmountError(unknown, "RECORD_EXTRA_SHORTFALL", 0)).toBeNull();
  });
});

describe("shop visibility", () => {
  const shop = { shopName: "Kigali Glow", status: "APPROVED", visibleToShoppers: false };

  it("offers the opposite of the current state, for an approved shop only", () => {
    expect(visibilityAction(shop, true)).toMatchObject({ visible: true, triggerLabel: "Show shop to shoppers", title: "Show Kigali Glow to shoppers" });
    expect(visibilityAction({ ...shop, visibleToShoppers: true }, true)).toMatchObject({ visible: false, triggerLabel: "Hide shop from shoppers", title: "Hide Kigali Glow from shoppers" });
    for (const status of ["DRAFT", "PENDING_APPROVAL", "REJECTED", "SUSPENDED", "CLOSED"]) expect(visibilityAction({ ...shop, status }, true)).toBeNull();
  });

  it("warns that nothing shows while Marketplace is off in Settings", () => {
    expect(visibilityAction(shop, false)?.warning).toBe("Shoppers cannot see any marketplace shop while Marketplace is off in Settings.");
    expect(visibilityAction(shop, true)?.warning).toBeUndefined();
    // Hiding needs no such warning.
    expect(visibilityAction({ ...shop, visibleToShoppers: true }, false)?.warning).toBeUndefined();
  });
});

describe("payout approval and outcomes", () => {
  const me = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const other = "ffffffff-ffff-4fff-8fff-ffffffffffff";

  it("a payout someone else reserved is approved without a note", () => {
    expect(payoutApprovalMode({ createdByStaffId: other, currentStaffId: me, isAdmin: false })).toBe("REVIEWER");
    expect(payoutApprovalMode({ createdByStaffId: other, currentStaffId: me, isAdmin: true })).toBe("REVIEWER");
  });

  it("an administrator approving their own payout must write a note; anyone else needs a second reviewer", () => {
    expect(payoutApprovalMode({ createdByStaffId: me, currentStaffId: me, isAdmin: true })).toBe("SOLO_ADMIN_NOTE");
    expect(payoutApprovalMode({ createdByStaffId: me, currentStaffId: me, isAdmin: false })).toBe("SECOND_REVIEWER_NEEDED");
  });

  it("offers only the outcomes the payout's state allows", () => {
    const values = (state: string) => payoutOutcomeOptions(state).map((o) => o.value);
    expect(values("PROCESSING")).toEqual(["PAID", "FAILED", "NEEDS_REVIEW"]);
    expect(values("NEEDS_REVIEW")).toEqual(["PAID", "FAILED"]);
    for (const state of ["DRAFT", "PAID", "FAILED", "CANCELLED"]) expect(values(state)).toEqual([]);
  });

  it("says calmly why a shop cannot be paid yet", () => {
    const seller = { maturedRwf: 40_000, payoutHoldActive: false, payoutDestinationMasked: "07******12", payoutDestinationVerifiedAt: "2026-12-20T08:00:00.000Z", hasOutstandingPayout: false };
    expect(reserveBlocker(seller)).toBeNull();
    expect(reserveBlocker({ ...seller, hasOutstandingPayout: true })).toBe("A payout is already in progress.");
    expect(reserveBlocker({ ...seller, payoutHoldActive: true })).toBe("Payouts are on hold.");
    expect(reserveBlocker({ ...seller, payoutDestinationMasked: null })).toBe("No payout account yet.");
    expect(reserveBlocker({ ...seller, payoutDestinationVerifiedAt: null })).toBe("Verify the payout account first.");
    expect(reserveBlocker({ ...seller, maturedRwf: 0 })).toBe("Nothing is ready to pay yet.");
    expect(reserveBlocker({ ...seller, maturedRwf: -2_000 })).toBe("The shop owes BeautyBOX money.");
  });
});

describe("Kigali dates", () => {
  it("shows the date in Kigali, whatever time zone the server runs in", () => {
    // 22:30 UTC on 19 December is already 20 December in Kigali (UTC+2).
    expect(formatKigaliDate("2026-12-19T22:30:00.000Z")).toBe("20 Dec 2026");
    expect(formatKigaliDate("2026-12-20T08:00:00.000Z")).toBe("20 Dec 2026");
  });
});
