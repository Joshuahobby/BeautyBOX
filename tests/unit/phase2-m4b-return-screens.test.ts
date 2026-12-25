import { describe, expect, it } from "vitest";
import {
  askNotice, detailsLabel, estimateFor, estimateText, reasonText, requestPill, requestText, RETURN_COPY,
} from "@/app/(shop)/orders/[orderId]/return-copy";
import { heldLine, reserveBlocker } from "@/components/staff/marketplace-labels";
import { recordGroups } from "@/components/staff/return-requests";
import { maturedHelp, waitsForReturn } from "@/components/vendor/money-labels";

// Phase 2 M4b Task 8B: the words and the sums of the return screens. The browser tests show them in place
// (tests/e2e/phase2-m4b-returns.spec.ts).

const line = (orderLineId: string, valueRwf: number[]) => ({ orderLineId, valueRwf });

describe("what a return would give back", () => {
  const options = { lines: [line("a", [1_000, 2_000, 2_999]), line("b", [5_000])], deliveryRefundRwf: 1_500, maxCollectionFeeRwf: 2_000 };

  it("adds up the units chosen, never a price times a number", () => {
    expect(estimateFor(options, { a: 3 }, "FAULTY")).toMatchObject({ itemsRwf: 2_999 });
    expect(estimateFor(options, { a: 1, b: 1 }, "FAULTY")).toMatchObject({ itemsRwf: 6_000 });
  });

  it("takes the collection off a change of mind only, and never below zero", () => {
    expect(estimateFor(options, { b: 1 }, "CHANGE_OF_MIND")).toEqual({ itemsRwf: 5_000, deliveryRefundRwf: 0, maxCollectionFeeRwf: 2_000, minRefundRwf: 3_000, maxRefundRwf: 5_000 });
    expect(estimateFor(options, { a: 1 }, "CHANGE_OF_MIND")).toMatchObject({ minRefundRwf: 0, maxRefundRwf: 1_000 });
  });

  it("adds the delivery fee when it was our fault", () => {
    expect(estimateFor(options, { b: 1 }, "DAMAGED")).toEqual({ itemsRwf: 5_000, deliveryRefundRwf: 1_500, maxCollectionFeeRwf: 0, minRefundRwf: 6_500, maxRefundRwf: 6_500 });
  });

  it("is written as one amount, or as a range", () => {
    expect(estimateText({ minRefundRwf: 5_000, maxRefundRwf: 5_000 })).toBe("Estimated refund RWF 5,000");
    expect(estimateText({ minRefundRwf: 3_000, maxRefundRwf: 5_000 })).toBe("Estimated refund RWF 3,000 to RWF 5,000");
    expect(estimateText({ minRefundRwf: 0, maxRefundRwf: 5_000 })).toBe("Estimated refund RWF 0 to RWF 5,000");
  });

  it("is not told when there would be nothing to give back", () => {
    expect(estimateText({ minRefundRwf: 0, maxRefundRwf: 0 })).toBeNull();
  });
});

describe("whether a shopper can ask", () => {
  const at = new Date("2026-12-24T10:00:00Z");
  const options = { canAsk: false, askBy: "2026-12-26T10:00:00.000Z", requests: [] as unknown[] };
  it("says what applies, and nothing while return requests are off", () => {
    expect(askNotice({ ...options, canAsk: true }, { enabled: true, at, maxRequests: 5 })).toBe("ASK");
    expect(askNotice(options, { enabled: false, at, maxRequests: 5 })).toBe("NONE");
    expect(askNotice({ ...options, askBy: "2026-12-23T10:00:00.000Z" }, { enabled: true, at, maxRequests: 5 })).toBe("LATE");
    expect(askNotice({ ...options, requests: [1, 2, 3, 4, 5] }, { enabled: true, at, maxRequests: 5 })).toBe("LIMIT");
    expect(askNotice(options, { enabled: true, at, maxRequests: 5 })).toBe("NOTHING_LEFT");
    expect(askNotice({ ...options, askBy: null }, { enabled: true, at, maxRequests: 5 })).toBe("NONE");
  });
});

describe("a request in plain words", () => {
  const NO_REFUND = { checking: false, approved: false, direct: false, directPaid: false };
  const said = (state: Parameters<typeof requestText>[0], news: Partial<typeof NO_REFUND> = {}) => requestText(state, { ...NO_REFUND, ...news });

  /** How many of each line came back. */
  const received = (...counts: number[]) => counts.map((recordedQuantity) => ({ recordedQuantity }));

  it("has a label with an icon and a sentence for every state", () => {
    expect(requestPill({ state: "REQUESTED", lines: received(0) })).toMatchObject({ label: "Waiting for our answer" });
    expect(said("REQUESTED")).toBe(RETURN_COPY.asked);
    expect(requestPill({ state: "APPROVED", lines: received(0) })).toMatchObject({ label: "Approved" });
    expect(said("APPROVED")).toBe(RETURN_COPY.approved);
    // Nobody is told of a collection before we said yes.
    expect(RETURN_COPY.asked).not.toMatch(/collect/);
    expect(requestPill({ state: "COMPLETED", lines: received(1) })).toMatchObject({ label: "Finished" });
    expect(said("COMPLETED")).toBe("We have received your return. There is no refund for it.");
    expect(requestPill({ state: "DECLINED", lines: received(0) })).toMatchObject({ label: "Not accepted" });
    expect(said("DECLINED")).toBeNull();
    // We received a part of it, whatever that part gives back.
    expect(requestPill({ state: "DECLINED", lines: received(0, 1) })).toMatchObject({ label: "Closed" });
    expect(requestPill({ state: "CANCELLED", lines: received(0) })).toMatchObject({ label: "Cancelled" });
    expect(said("CANCELLED")).toBe("You cancelled this request.");
  });

  // RF-17: a recorded return only asks Finance for the refund, so no amount is told before the approval.
  it("says that a refund is still checked, and where it will show", () => {
    const checking = { checking: true };
    expect(said("COMPLETED", checking)).toBe("We have received your return. We are now checking your refund. It shows under Refunds once it is approved.");
    expect(said("APPROVED", checking)).toBe("We have received a part of this return. The refund for that part shows under Refunds once it is approved.");
    expect(said("DECLINED", checking)).toBe("We have closed this return. The refund for the part we received shows under Refunds once it is approved.");
  });
  it("points at the refund once it is approved", () => {
    const approved = { approved: true };
    expect(said("COMPLETED", approved)).toBe("We have received your return. See your refund under Refunds.");
    expect(said("APPROVED", approved)).toBe("We have received a part of this return. See the refund for that part under Refunds.");
    expect(said("DECLINED", approved)).toBe("We have closed this return. See the refund for the part we received under Refunds.");
  });
  it("says so when one of two refunds is still checked", () => {
    const both = { checking: true, approved: true };
    const rest = "We are still checking a part of your refund. It shows under Refunds once it is approved.";
    expect(said("COMPLETED", both)).toBe(`We have received your return. ${rest}`);
    expect(said("APPROVED", both)).toBe(`We have received a part of this return. ${rest}`);
    expect(said("DECLINED", both)).toBe(`We have closed this return. ${rest}`);
  });
  it("never lets the shopper wait under Refunds for what BeautyBOX pays directly", () => {
    const direct = { direct: true };
    expect(said("COMPLETED", direct)).toBe("We have received your return. We pay your refund to you directly, so it does not show under Refunds. We will contact you about it.");
    expect(said("APPROVED", direct)).toBe("We have received a part of this return. We pay the refund for that part to you directly, so it does not show under Refunds. We will contact you about it.");
    expect(said("DECLINED", direct)).toBe("We have closed this return. We pay the refund for the part we received to you directly, so it does not show under Refunds. We will contact you about it.");
    expect(said("COMPLETED", { approved: true, direct: true })).toBe(
      "We have received your return. See your refund under Refunds. We pay a part of it to you directly, and will contact you about that part.",
    );
    expect(said("COMPLETED", { checking: true, direct: true })).toBe(
      "We have received your return. We are now checking your refund. It shows under Refunds once it is approved. We pay a part of it to you directly, and will contact you about that part.",
    );
  });
  it("says that it is paid once Finance has recorded it", () => {
    const paid = { direct: true, directPaid: true };
    expect(said("COMPLETED", paid)).toBe("We have received your return. We have paid your refund to you directly, so it does not show under Refunds.");
    expect(said("DECLINED", paid)).toBe("We have closed this return. We have paid the refund for the part we received to you directly, so it does not show under Refunds.");
    expect(said("COMPLETED", { ...paid, approved: true })).toBe("We have received your return. See your refund under Refunds. We have paid a part of it to you directly.");
  });
  it("never names an amount", () => {
    for (const state of ["REQUESTED", "APPROVED", "COMPLETED", "DECLINED", "CANCELLED"] as const) {
      for (const checking of [false, true]) for (const approved of [false, true]) for (const [direct, directPaid] of [[false, false], [true, false], [true, true]] as const) {
        expect(requestText(state, { checking, approved, direct, directPaid }) ?? "").not.toMatch(/RWF|\d/);
      }
    }
  });
  it("names every reason, and asks what is wrong only when something is", () => {
    expect(["CHANGE_OF_MIND", "FAULTY", "DAMAGED", "WRONG_ITEM", "EXPIRED"].map((reason) => reasonText(reason))).toEqual([
      "I changed my mind", "It is faulty", "It is damaged", "It is the wrong item", "It has expired",
    ]);
    expect(detailsLabel("CHANGE_OF_MIND")).toBe("Anything we should know?");
    expect(detailsLabel("FAULTY")).toBe("What is wrong with it?");
  });
});

describe("the returns one request takes", () => {
  const unit = (id: string, sellerType: "FIRST_PARTY" | "THIRD_PARTY") => ({ orderLineId: id, sellerType });
  it("is one for the items of one kind", () => {
    expect(recordGroups([unit("a", "FIRST_PARTY"), unit("b", "FIRST_PARTY")])).toEqual([{ label: "Record this return", lineIds: ["a", "b"] }]);
    expect(recordGroups([unit("a", "THIRD_PARTY")])).toEqual([{ label: "Record this return", lineIds: ["a"] }]);
    expect(recordGroups([])).toEqual([]);
  });
  it("is two for BeautyBOX and shop items, each named", () => {
    expect(recordGroups([unit("a", "THIRD_PARTY"), unit("b", "FIRST_PARTY")])).toEqual([
      { label: "Record this return: BeautyBOX items", lineIds: ["b"] },
      { label: "Record this return: shop items", lineIds: ["a"] },
    ]);
  });
});

describe("money that waits for a return request", () => {
  it("is named to the seller without who or why", () => {
    expect(waitsForReturn(5_000)).toBe("RWF 5,000 waits for a return request.");
    expect(waitsForReturn(0)).toBeNull();
    expect(maturedHelp(12_000, false, 5_000)).toBe("BeautyBOX pays the rest to your payout account on the next payout day.");
    expect(maturedHelp(5_000, false, 5_000)).toBe("BeautyBOX pays it when the return is finished.");
    expect(maturedHelp(12_000, true, 5_000)).toBe("Kept in your balance while payouts are paused.");
    expect(maturedHelp(12_000, false, 0)).toBe("BeautyBOX pays this to your payout account on the next payout day.");
  });
  it("tells Finance what can be paid now, and stops a payout of nothing", () => {
    const seller = { maturedRwf: 12_000, heldForReturnsRwf: 5_000, payoutHoldActive: false, payoutDestinationMasked: "•••", payoutDestinationVerifiedAt: "2026-12-20T10:00:00.000Z", hasOutstandingPayout: false };
    expect(heldLine(seller)).toBe("RWF 5,000 is held back for open return requests, so at most RWF 7,000 can be paid now.");
    expect(heldLine({ maturedRwf: 12_000, heldForReturnsRwf: 0 })).toBeNull();
    expect(reserveBlocker(seller)).toBeNull();
    expect(reserveBlocker({ ...seller, heldForReturnsRwf: 12_000 })).toBe("All of it is held back for open return requests.");
  });
});
