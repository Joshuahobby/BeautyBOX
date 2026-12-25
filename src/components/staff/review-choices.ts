import { changesReview, type ReviewDecision } from "@/modules/reviews/decisions";
import type { StaffReview } from "@/modules/reviews/moderation";

// Staff → Reviews (Phase 2 M4b, DR-204): each decision in words that are true for the review as it is. Shoppers
// see the words of a review only while the review itself is shown (COUNTED).

type State = Pick<StaffReview, "ratingState" | "textState">;
type Tone = "ok" | "warn" | "danger" | "plain";
/** `does` is read before the decision, `done` after it. */
type Change = { label: string; does: string; done: string };

const WORDS: Record<State["textState"], [string, Tone]> = {
  NONE: ["No words", "plain"],
  PENDING: ["Words wait for a check", "warn"],
  PUBLISHED: ["Words public", "ok"],
  HIDDEN: ["Words hidden", "danger"],
};
export const reviewWordsLabel = ({ ratingState, textState }: State): [string, Tone] =>
  textState === "PUBLISHED" && ratingState !== "COUNTED" ? ["Words approved", "ok"] : WORDS[textState];

const SHOWN: Record<State["textState"], Omit<Change, "label">> = {
  NONE: { does: "The review is shown and its stars count.", done: "The review is shown." },
  PENDING: { does: "The review is shown and its stars count. The words still wait for a check.", done: "The review is shown. The words still wait for a check." },
  PUBLISHED: { does: "The review is shown with its words, and its stars count.", done: "The review and its words are shown." },
  HIDDEN: { does: "The review is shown and its stars count. The words stay hidden.", done: "The review is shown. The words stay hidden." },
};
const KEEP: Change = { label: "Keep as it is", does: "Nothing changes for shoppers. The reports are closed.", done: "The review stays as it is." };

function change({ ratingState, textState }: State, decision: ReviewDecision): Change {
  const shown = ratingState === "COUNTED";
  switch (decision) {
    case "PUBLISH_TEXT":
      return shown
        ? { label: "Publish words", does: "Shoppers can read the words and the name.", done: "The words are public." }
        : { label: "Publish words", does: "The words are approved. Shoppers see them only once the review is shown.", done: "The words are approved. The review is not shown." };
    case "HIDE_TEXT":
      return {
        label: "Hide words",
        does: `${shown ? "Shoppers cannot read the words or the name." : "The words and the name stay hidden, also once the review is shown."} The stars are not changed.`,
        done: "The words are hidden.",
      };
    case "HIDE_REVIEW":
      return { label: "Hide review", does: "The review is not shown and its stars do not count.", done: "The review is hidden." };
    case "RESTORE":
      return { label: ratingState === "HELD" ? "Show review" : "Show again", ...SHOWN[textState] };
    case "KEEP":
      return KEEP;
  }
}

/** The server offers every decision that says what is already so. For staff they are all one: keep it. */
export function reviewChoices(review: State & Pick<StaffReview, "decisions">): (Change & { decision: ReviewDecision })[] {
  const keeping = review.decisions.filter((decision) => !changesReview(review, decision));
  const keep = keeping.find((decision) => decision === "KEEP") ?? keeping[0];
  return [
    ...review.decisions.filter((decision) => changesReview(review, decision)).map((decision) => ({ ...change(review, decision), decision })),
    ...(keep ? [{ ...KEEP, decision: keep }] : []),
  ];
}

/**
 * Whether a refused decision means that the review is no longer as it was read. Not when the product or shop was
 * only busy (CONFLICT): then nothing has changed, and the same decision can be sent again.
 */
export const reviewHasChanged = ({ status, code }: { status: number; code: string }): boolean =>
  status === 409 && code !== "IDEMPOTENCY_CONFLICT" && code !== "CONFLICT";
