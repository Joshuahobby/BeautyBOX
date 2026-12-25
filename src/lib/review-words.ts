import type { ReviewRefusal, ReviewView } from "@/modules/reviews/reviews";

// A review in words (Phase 2 M4b, DR-204). Safe in the browser and on the server.

export const STARS = [1, 2, 3, 4, 5] as const;
export type StarCount = (typeof STARS)[number];
const STAR_WORDS = ["very bad", "bad", "okay", "good", "very good"];

export const starLabel = (stars: number) => `${stars} ${stars === 1 ? "star" : "stars"}, ${STAR_WORDS[stars - 1]}`;

export const customers = (count: number) => `from ${count.toLocaleString("en-US")} ${count === 1 ? "customer" : "customers"}`;

/** "2026-12" as "December 2026". The server has already put it in Kigali time. */
export const monthInWords = (month: string) =>
  new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`));

/** As the server counts them: an emoji is one. */
export const characters = (text: string) => [...text].length;

/** What became of a review, for the shopper who wrote it. */
export function reviewState({ ratingState, textState }: Pick<ReviewView, "ratingState" | "textState">): string {
  if (ratingState === "HIDDEN") return "This review is not shown.";
  if (ratingState === "HELD") return "We are checking this review.";
  if (textState === "PENDING") return "Your stars count now. Your words show after we check them.";
  if (textState === "HIDDEN") return "Your stars count. Your words are not shown.";
  return "Your review is public.";
}

/** How long after a delivery a review can be written or changed. The server counts them. */
export const REVIEW_DAYS = 90;

/** Why something on an order cannot be reviewed. */
export const REFUSED: Record<ReviewRefusal, string> = {
  NOT_DELIVERED: "You can review this once it is delivered.",
  TOO_LATE: `Reviews are open for ${REVIEW_DAYS} days after delivery.`,
  RETURNED: "You returned this because you changed your mind, so it cannot be reviewed.",
  OWN_SHOP: "You cannot review your own shop.",
  ALREADY_REVIEWED: "This already has a review.",
};
