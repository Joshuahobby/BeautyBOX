import { describe, expect, it } from "vitest";
import { afterDecision, decisionsFor, REVIEW_DECISIONS } from "@/modules/reviews/decisions";

// Phase 2 M4b Task 7, DR-204: what staff can do with a review in every state it can be in.

const STATES = (["COUNTED", "HELD", "HIDDEN"] as const).flatMap((ratingState) =>
  (["NONE", "PENDING", "PUBLISHED", "HIDDEN"] as const).map((textState) => ({ ratingState, textState, removedAt: null })));
type State = (typeof STATES)[number];
const same = (state: State, decision: (typeof REVIEW_DECISIONS)[number]) => {
  const after = afterDecision(state, decision);
  return after.ratingState === state.ratingState && after.textState === state.textState;
};

describe("staff decisions on a review", () => {
  it.each(STATES)("closes a report without a change: $ratingState, words $textState", (state) => {
    expect(decisionsFor(state, 1).filter((decision) => same(state, decision))).not.toEqual([]);
  });

  it.each(STATES)("offers only real changes without a report: $ratingState, words $textState", (state) => {
    const offered = decisionsFor(state, 0);
    expect(offered.filter((decision) => same(state, decision))).toEqual([]);
    // A report only adds ways to keep the review; it takes no decision away.
    expect(decisionsFor(state, 1).filter((decision) => !same(state, decision))).toEqual(offered);
  });

  it("never publishes or hides words that are not there", () => {
    for (const state of STATES.filter((s) => s.textState === "NONE")) {
      for (const open of [0, 1]) expect(decisionsFor(state, open)).not.toEqual(expect.arrayContaining([expect.stringMatching(/_TEXT$/)]));
    }
  });

  it("takes no decision on a removed review", () => {
    for (const state of STATES) expect(decisionsFor({ ...state, removedAt: new Date() }, 1)).toEqual([]);
  });
});
