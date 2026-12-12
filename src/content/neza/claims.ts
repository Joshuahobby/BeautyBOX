// Neza product claims (DR-106..108, pilot design "Product claims").
//
// A small, reviewer-maintained vocabulary. A claim is verified only from explicit wording
// on the product's reviewed catalog content, recorded below as evidence. Unknown stays
// unknown: no evidence means Neza reports the gap, never a match.
//
// Each evidence row binds to:
// - the product ID, its record `version` and `contentVersion` at review time. Any staff
//   save bumps both (a price-only save included), which conservatively withdraws the
//   claim until a reviewer confirms it again;
// - optionally one option (variant) ID and its `version`, for option-specific wording;
// - otherwise `coversVariantIds`: a product-wide claim applies only while it covers every
//   active option of the product;
// - the exact label wording the reviewer confirmed, which must still appear in the
//   product's current description.
//
// The labels below are drafts until the founder's nominated bilingual reviewer signs them
// off (task 7). Customer-facing rendering must check `reviewStatus`.

export const NEZA_CLAIM_CODES = [
  "fragrance-free",
  "alcohol-free",
  "sulfate-free",
  "paraben-free",
] as const;
export type NezaClaimCode = (typeof NEZA_CLAIM_CODES)[number];

/** An exclusion ("without X") is proved by the matching free-from claim. */
export const NEZA_EXCLUSION_CLAIMS = {
  fragrance: "fragrance-free",
  alcohol: "alcohol-free",
  sulfates: "sulfate-free",
  parabens: "paraben-free",
} as const satisfies Record<string, NezaClaimCode>;
export type NezaExclusionCode = keyof typeof NEZA_EXCLUSION_CLAIMS;
export const NEZA_EXCLUSION_CODES = Object.keys(
  NEZA_EXCLUSION_CLAIMS,
) as NezaExclusionCode[];

export type ReviewStatus = "DRAFT" | "REVIEWED";

export const NEZA_CLAIM_LABELS: Record<
  NezaClaimCode,
  { en: string; fr: string; reviewStatus: ReviewStatus }
> = {
  "fragrance-free": { en: "Fragrance-free", fr: "Sans parfum", reviewStatus: "DRAFT" },
  "alcohol-free": { en: "Alcohol-free", fr: "Sans alcool", reviewStatus: "DRAFT" },
  "sulfate-free": { en: "Sulfate-free", fr: "Sans sulfates", reviewStatus: "DRAFT" },
  "paraben-free": { en: "Paraben-free", fr: "Sans parabènes", reviewStatus: "DRAFT" },
};

export type ClaimEvidence = {
  claim: NezaClaimCode;
  productId: string;
  /** `commerce.products.version` when reviewed. */
  productVersion: number;
  /** `commerce.products.content_version` when reviewed. */
  contentVersion: number;
  /** Product-wide evidence: the active options it was reviewed for (all of them). */
  coversVariantIds?: readonly string[];
  /** Option-specific evidence. */
  variantId?: string;
  variantVersion?: number;
  /** Exact label wording confirmed by the reviewer, as it appears in the description. */
  sourceText: string;
  reviewedBy: string;
  /** ISO date, e.g. "2026-12-11". */
  reviewedOn: string;
};

/**
 * Reviewed evidence. Empty until a reviewer confirms label wording on verified catalog
 * content: the pilot ships with every claim unknown rather than guessed.
 */
export const CLAIM_EVIDENCE: readonly ClaimEvidence[] = [];
