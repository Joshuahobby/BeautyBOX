import { describe, expect, it } from "vitest";
import { reviewChoices, reviewHasChanged, reviewWordsLabel } from "@/components/staff/review-choices";
import { decisionsFor, REVIEW_DECISIONS } from "@/modules/reviews/decisions";

// Phase 2 M4b Task 8A, DR-204: what staff are told before and after a decision is true in every state.

const RATINGS = ["COUNTED", "HELD", "HIDDEN"] as const;
const WORDS = ["NONE", "PENDING", "PUBLISHED", "HIDDEN"] as const;
type State = { ratingState: (typeof RATINGS)[number]; textState: (typeof WORDS)[number] };
const STATES: State[] = RATINGS.flatMap((ratingState) => WORDS.map((textState) => ({ ratingState, textState })));
const choicesOf = (state: State, openReports = 0) =>
  reviewChoices({ ...state, decisions: decisionsFor({ ...state, removedAt: null }, openReports) });
const choice = (state: State, decision: (typeof REVIEW_DECISIONS)[number], openReports = 0) =>
  choicesOf(state, openReports).find((one) => one.decision === decision)!;

describe("a decision that is refused", () => {
  it("says that the review changed only when it did, not when its product or shop was busy", () => {
    const changed = (code: string, status = 409) => reviewHasChanged({ status, code });
    expect([changed("VERSION_CONFLICT"), changed("ACTION_NOT_ALLOWED")]).toEqual([true, true]);
    expect(changed("CONFLICT")).toBe(false);
    expect([changed("IDEMPOTENCY_CONFLICT"), changed("VALIDATION_ERROR", 422)]).toEqual([false, false]);
  });
});

describe("what staff read about a decision on a review", () => {
  it("says that words are public only for a review that is shown", () => {
    for (const textState of ["PENDING", "HIDDEN"] as const) {
      expect(choice({ ratingState: "COUNTED", textState }, "PUBLISH_TEXT")).toMatchObject({
        does: "Shoppers can read the words and the name.",
        done: "The words are public.",
      });
      for (const ratingState of ["HELD", "HIDDEN"] as const)
        expect(choice({ ratingState, textState }, "PUBLISH_TEXT")).toMatchObject({
          label: "Publish words",
          does: "The words are approved. Shoppers see them only once the review is shown.",
          done: "The words are approved. The review is not shown.",
        });
    }
  });

  it.each(STATES)("never calls something public that is not: $ratingState, words $textState", (state) => {
    for (const reports of [0, 1])
      for (const { does, done } of choicesOf(state, reports))
        if (state.ratingState !== "COUNTED") expect(`${does} ${done}`).not.toMatch(/public|Shoppers can read/);
  });

  it("says what becomes of the words when a review is shown", () => {
    const shown = (textState: State["textState"], ratingState: "HELD" | "HIDDEN" = "HIDDEN") => choice({ ratingState, textState }, "RESTORE");
    expect(shown("PENDING")).toMatchObject({ does: "The review is shown and its stars count. The words still wait for a check.", done: "The review is shown. The words still wait for a check." });
    expect(shown("HIDDEN")).toMatchObject({ does: "The review is shown and its stars count. The words stay hidden.", done: "The review is shown. The words stay hidden." });
    expect(shown("PUBLISHED")).toMatchObject({ does: "The review is shown with its words, and its stars count.", done: "The review and its words are shown." });
    expect(shown("NONE")).toMatchObject({ does: "The review is shown and its stars count.", done: "The review is shown." });
    // A held review was never shown, so it is not shown "again".
    expect(shown("NONE", "HIDDEN").label).toBe("Show again");
    expect(shown("NONE", "HELD").label).toBe("Show review");
  });

  it("hides words also for the day a review is shown", () => {
    expect(choice({ ratingState: "COUNTED", textState: "PUBLISHED" }, "HIDE_TEXT").does).toBe("Shoppers cannot read the words or the name. The stars are not changed.");
    for (const ratingState of ["HELD", "HIDDEN"] as const)
      expect(choice({ ratingState, textState: "PENDING" }, "HIDE_TEXT")).toMatchObject({
        does: "The words and the name stay hidden, also once the review is shown. The stars are not changed.",
        done: "The words are hidden.",
      });
  });

  it("offers what is already so as one choice, and only while a report is open", () => {
    for (const state of STATES) {
      expect(choicesOf(state).filter(({ label }) => label === "Keep as it is")).toEqual([]);
      expect(choicesOf(state, 1).filter(({ label }) => label === "Keep as it is")).toHaveLength(1);
    }
  });
});

describe("the badge about the words", () => {
  it("says public only while shoppers can read them", () => {
    expect(reviewWordsLabel({ ratingState: "COUNTED", textState: "PUBLISHED" })).toEqual(["Words public", "ok"]);
    for (const ratingState of ["HELD", "HIDDEN"] as const) expect(reviewWordsLabel({ ratingState, textState: "PUBLISHED" })).toEqual(["Words approved", "ok"]);
    for (const ratingState of RATINGS) {
      expect(reviewWordsLabel({ ratingState, textState: "NONE" })[0]).toBe("No words");
      expect(reviewWordsLabel({ ratingState, textState: "PENDING" })[0]).toBe("Words wait for a check");
      expect(reviewWordsLabel({ ratingState, textState: "HIDDEN" })[0]).toBe("Words hidden");
    }
  });
});
