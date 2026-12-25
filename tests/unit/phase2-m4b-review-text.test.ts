import { describe, expect, it } from "vitest";
import { ratingAverage } from "@/lib/rating";
import { hasContactDetails, reviewWords } from "@/modules/reviews/text";

// Phase 2 M4b Task 7, DR-204: what a shopper may write in a review.

describe("contact details in a review", () => {
  it.each([
    "Call me on 0788123456", "0788 123 456", "0788.123.456", "0788-123-456", "+250 788 123 456", "+250788123456", "(0788) 123 456",
    "07 88 12 34 56", "0788,123,456", "0788/123/456", "0788_123_456", "2 5 0 7 8 8 1 2 3 4 5 6", "250788123456", "078\u200B8123456",
    "０７８８１２３４５６", "٠٧٨٨١٢٣٤٥٦", "Hamagara 0722 345 678 mbahe igiciro cyiza", "Appelez-moi au +33 6 12 34 56 78",
    "write to amina@example.test", "amina (at) gmail.com", "amina at gmail dot com", "Instagram @amina.beauty",
    "see https://example.test/x", "www.example.test", "cheaper at beautyshop.rw", "visit cheap-shop.com today", "wa.me/abc", "t.me/amina",
    "order BB-7K3M-9QWX was late", "bb7k3m9qwx", "BB 7K3M 9QWX", "bb-abcd-efgh",
    // However it is spaced, and next to a price or a date.
    "0788 - 123 - 456", "0788, 123, 456", "0788 / 123 / 456", "788 123 456", "788,123,456", "788-123-456", "788 - 123 - 456", "78 812 34 56",
    "0 7 8 8 1 2 3 4 5 6", "07 88-12 34 56", "250 788 - 123 456", "+ 250 788 - 123 456", "250 788, 123, 456", "+250 (788) 123-456", "0788\n123\n456",
    "7 900 - 12 500 RWF, 0788 123 456", "24/12/2026 0788123456", "0788123456 24/12/2026", "0788 123 456 RWF", "2026 0788 123 456", "0788😀123😀456",
    "amina @ gmail.com", "amina @ gmail", "Simba @amina", "BB face mask, order BB-7K3M-9QWX", "BB-7K3M-9QWX 5000, 12000",
  ])("refuses %s", (text) => expect(hasContactDetails(text)).toBe(true));

  it.each([
    "I used it 30 days and my skin is softer.", "Paid 12 000 RWF, worth it.", "The 50ml bottle lasts 2 months.", "RWF 12,000 for 100 ml is fair",
    "Bought on 24/12/2026, arrived 2026-12-25.", "5/5! 10 out of 10.", "Nakoresheje iminsi 30, uruhu rwanjye rumeze neza cyane.",
    "Je l'utilise depuis 3 mois. Très bon produit, 100 % satisfaite.", "Good.Fast delivery.Will buy again.", "SPF 50, pH 5.5, 2.5% niacinamide",
    "This BB cream is light", "My BB products from here", "BB very good", "BB lipstick", "Arrived at 14:30, 2 days after ordering", "❤️ love it 👩🏽‍🦱",
    // Prices, dates and scores side by side can hold as many digits as a phone number.
    "7 900 - 12 500 RWF", "Went from 7,900 / 12,500 RWF", "I paid 7 200, 12 500 with delivery", "24/12/2026 12000 RWF", "7 900-12 500 Frw",
    "7.900 – 12.500 RWF", "7900 - 12500 RWF", "It cost 7 900. 12 500 with delivery", "7 900\n12 500", "7 900 (12 500 before)", "1 200 000 - 1 500 000 RWF",
    "Ordered 20/12/2026, here 24/12/2026", "2026-12-24 14:30", "24/12/2026: 7 900 RWF", "In 2026 12000 RWF", "10/10, 7 900 - 12 500 RWF", "Ordered 24/12/2026 7 900 RWF", "24/12/2026 2 pieces, 7 900 RWF", "On 24/12/2026 14:30 7 900 RWF",
    "5000 RWF @ Simba", "BB face mask", "My BB best ever", "BB cream 5000 RWF", "BB SPF50 best", "BB 2026 best",
  ])("lets %s pass", (text) => expect(hasContactDetails(text)).toBe(false));
});

describe("reviewWords", () => {
  it("cleans invisible and direction characters before it counts, and keeps line breaks in the words only", () => {
    expect(reviewWords({ body: " Soft\u202E skin\u0007\r\n\r\n\r\n\r\nGood ", displayName: "Ami\u200Bna\nU." }))
      .toEqual({ body: "Soft skin\n\nGood", displayName: "Amina U." });
    expect(reviewWords({ body: "\u200B \n", displayName: "\u202E" })).toEqual({ body: null, displayName: null });
    expect(reviewWords({})).toEqual({ body: null, displayName: null });
    expect(reviewWords({ body: "a".repeat(1000) + "\u200B".repeat(50), displayName: "💄".repeat(40) }).displayName).toHaveLength(80);
  });

  it("says which field is wrong and what to change, and never repeats the text", () => {
    const refused = (input: { body?: string; displayName?: string }) => {
      try { reviewWords(input); } catch (error) { return error as Error & { code: string; fieldErrors: { field: string; message: string }[] }; }
      throw new Error("not refused");
    };
    expect(refused({ body: "a".repeat(1001) }).fieldErrors[0]!.field).toBe("body");
    expect(refused({ displayName: "a".repeat(41) }).fieldErrors[0]!.field).toBe("displayName");
    const both = refused({ body: "Call 0788 123 456", displayName: "0788123456" });
    expect(both.code).toBe("VALIDATION_ERROR");
    expect(both.fieldErrors.map((e) => e.field)).toEqual(["body", "displayName"]);
    expect(both.fieldErrors[0]!.message).toMatch(/phone numbers, e-mail addresses, links and order numbers/);
    expect(JSON.stringify([both.message, both.fieldErrors])).not.toContain("0788");
  });
});

it.each([
  "2000, ", "7 900 - ", "24/12/2026 ", "24/12/2026\n", "1/10/2026, ", "2026-10-10 - ", "5/5 ", "5/5/5 ", "- ", "BB ", "7 ", "1 200 000. ", "10:10 ", "\n\n", "7 900 \n - \n",
  "2026 24/12/2026 14:30 - ", "24/12/2026 2 - ", "24/12/2026 5000 14:30 2026, ", "2026 2026 2026 - ", "a.b", "dot com ", "BB-7K3", "@ ", "+250 ",
])("checks a long text of %j at once", (part) => {
  const started = performance.now();
  for (const end of ["", "7", " 07", "x", " - 07 "]) hasContactDetails(part.repeat(1000 / part.length) + end);
  expect(performance.now() - started).toBeLessThan(2_000);
});

it("rounds an average to one decimal place, and has none without a rating", () => {
  expect(ratingAverage(0, 0)).toBeNull();
  expect(ratingAverage(9, 2)).toBe(4.5);
  expect(ratingAverage(14, 3)).toBe(4.7);
});
