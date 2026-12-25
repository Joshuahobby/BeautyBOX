import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Rating, Stars } from "@/components/market/Stars";
import { characters, monthInWords, reviewState, starLabel } from "@/lib/review-words";
import type { ReviewView } from "@/modules/reviews/reviews";

// Phase 2 M4b Task 8A, DR-204: a review in words.

const textOf = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("the stars in words", () => {
  it("has a label for each choice", () => {
    expect([1, 2, 3, 4, 5].map(starLabel)).toEqual(["1 star, very bad", "2 stars, bad", "3 stars, okay", "4 stars, good", "5 stars, very good"]);
  });

  it("draws five stars and says how many are given, never by colour alone", () => {
    const three = renderToStaticMarkup(createElement(Stars, { stars: 3 }));
    expect(textOf(three)).toBe("3 out of 5 stars");
    expect(three.match(/<svg/g)).toHaveLength(5);
    // A star that is given is filled in; the others are an outline.
    expect(three.match(/fill="currentColor"/g)).toHaveLength(3);
    expect(three.match(/fill="none"/g)).toHaveLength(2);
  });

  it("counts customers, not reviews, and shows nothing without a rating", () => {
    const rating = (ratingCount?: number, ratingAverage?: number | null) => textOf(renderToStaticMarkup(createElement(Rating, { ratingCount, ratingAverage })));
    expect(rating(12, 4.6)).toBe("4.6 out of 5 stars from 12 customers");
    expect(rating(1, 5)).toBe("5.0 out of 5 stars from 1 customer");
    for (const none of [rating(0, null), rating(3, null), rating()]) expect(none).toBe("");
  });
});

describe("the month of a review", () => {
  it("is written in words", () => {
    expect(monthInWords("2026-12")).toBe("December 2026");
    expect(monthInWords("2027-01")).toBe("January 2027");
  });
});

describe("the length of a text", () => {
  it("counts an emoji as one character, as the server does", () => {
    expect(characters("Good 👍🏾")).toBe(7);
    expect(characters("")).toBe(0);
  });
});

describe("what became of a review, for the shopper who wrote it", () => {
  const state = (ratingState: ReviewView["ratingState"], textState: ReviewView["textState"]) => reviewState({ ratingState, textState });
  it("is said in plain words", () => {
    expect(state("COUNTED", "PENDING")).toBe("Your stars count now. Your words show after we check them.");
    expect(state("COUNTED", "PUBLISHED")).toBe("Your review is public.");
    expect(state("COUNTED", "NONE")).toBe("Your review is public.");
    expect(state("COUNTED", "HIDDEN")).toBe("Your stars count. Your words are not shown.");
    for (const words of ["NONE", "PENDING", "PUBLISHED", "HIDDEN"] as const) {
      expect(state("HELD", words)).toBe("We are checking this review.");
      expect(state("HIDDEN", words)).toBe("This review is not shown.");
    }
  });
});
