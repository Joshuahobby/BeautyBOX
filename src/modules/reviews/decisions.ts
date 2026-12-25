import type { RatingState, TextState } from "./rows";

// What staff can decide about a review in each state (Phase 2 M4b, DR-204).

export const REVIEW_DECISIONS = ["PUBLISH_TEXT", "HIDE_TEXT", "HIDE_REVIEW", "RESTORE", "KEEP"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];
type State = { ratingState: RatingState; textState: TextState };

/** The review after a decision. */
export function afterDecision({ ratingState, textState }: State, decision: ReviewDecision): State {
  return {
    ratingState: decision === "HIDE_REVIEW" ? "HIDDEN" : decision === "RESTORE" ? "COUNTED" : ratingState,
    textState: decision === "PUBLISH_TEXT" ? "PUBLISHED" : decision === "HIDE_TEXT" ? "HIDDEN" : textState,
  };
}

export const changesReview = (state: State, decision: ReviewDecision): boolean => {
  const after = afterDecision(state, decision);
  return after.ratingState !== state.ratingState || after.textState !== state.textState;
};

/**
 * The decisions staff can take now. With an open report, saying again what is already so (hide words that are
 * hidden, restore a review that counts) keeps the review as it is and closes the report. KEEP is for the one case
 * in which nothing is decided yet: a held review whose words, if any, wait too. A removed review takes no decision.
 */
export function decisionsFor(review: State & { removedAt: Date | null }, openReports: number): ReviewDecision[] {
  if (review.removedAt) return [];
  const reported = openReports > 0;
  const undecided = review.ratingState === "HELD" && (review.textState === "NONE" || review.textState === "PENDING");
  return REVIEW_DECISIONS.filter((decision) => {
    if (decision === "KEEP") return reported && undecided;
    if (decision.endsWith("_TEXT") && review.textState === "NONE") return false;
    return reported || changesReview(review, decision);
  });
}
