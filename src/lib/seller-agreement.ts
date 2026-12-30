// What a seller reads about the Seller Agreement. Shared by the application screen and the server.

export type SellerAgreement = { version: string; title: string; sections: { heading: string; paragraphs: string[] }[] };

/**
 * The agreement as a Markdown page, for the founder and for counsel to read and mark up. Written from the
 * same text the application screen shows (src/content/seller-agreement.ts); scripts/legal/export-seller-agreement.ts
 * writes it to docs/legal/ and a unit test fails when the file is out of date.
 */
export function agreementToMarkdown(agreement: SellerAgreement): string {
  const sections = agreement.sections.map((section) => [`## ${section.heading}`, ...section.paragraphs].join("\n\n"));
  return [`# ${agreement.title}`, `Version ${agreement.version}.`, ...sections].join("\n\n") + "\n";
}

/** Said by the screen and by the server while the reviewed text does not exist yet. */
export const AGREEMENT_NOT_PUBLISHED = "The Seller Agreement is being finalised. Applications open once it is published.";

/**
 * The agreement version this summary was written for. The founder and counsel approve the summary together
 * with the full text, so a new AGREEMENT_VERSION needs this summary re-checked and this value updated;
 * tests/unit/seller-agreement-version.test.ts fails until it is.
 */
export const AGREEMENT_SUMMARY_VERSION = "2026-12-v1";

/**
 * The main points, from the founder-approved Phase 2 design (DR-147 to DR-149, DR-171). A summary only: it is
 * not the agreement, and it cannot be accepted on its own. Every figure in it is in the full text, in
 * src/content/seller-agreement.ts, and tests/unit/seller-agreement.test.ts keeps the two equal.
 */
export const AGREEMENT_SUMMARY = [
  "Signing up and listing products are free. The standard BeautyBOX fee is 10% of each sale.",
  "Your money is held for 7 days after delivery (48 hours for shops with faster payout), then paid out on Tuesdays and Fridays once it reaches RWF 5,000.",
  "Sell only genuine, safe products. Hydroquinone, mercury, unregistered steroids and medical claims are not allowed.",
  "BeautyBOX checks who you are and what you sell, can pause a shop that breaks the rules, and takes refunds for returned items out of your payouts.",
] as const;
