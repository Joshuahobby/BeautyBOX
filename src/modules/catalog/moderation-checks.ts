// Staff → Moderation checks (Phase 2 M2c). Founder-owned: the criteria are the spec's text verbatim
// (§4.3.C) and go to the founder and legal review before an external pilot. Nothing here decides a
// listing; a reviewer ticks each check. Browser-safe: no server imports.

/** Rwanda FDA moderation criteria, spec §4.3.C verbatim. */
export const FDA_CRITERIA_TEXT =
  "Require clear ingredient/expiry/batch label photo on skincare/cosmetics; prohibit hydroquinone, mercury, unregistered steroids, and medical claims.";

/** Stored with every staff decision, so a later wording change never rewrites what a reviewer confirmed. */
export const MODERATION_CHECKS_VERSION = 1;

export type ModerationCheckId = "LABEL_PHOTO" | "NO_BANNED_INGREDIENTS" | "NO_MEDICAL_CLAIMS";

/** One check per part of FDA_CRITERIA_TEXT, in its words. Wording for the founder to confirm. */
export const MODERATION_CHECKS: readonly { id: ModerationCheckId; label: string }[] = [
  { id: "LABEL_PHOTO", label: "A photo clearly shows the ingredient, expiry and batch label." },
  { id: "NO_BANNED_INGREDIENTS", label: "No hydroquinone, mercury or unregistered steroids." },
  { id: "NO_MEDICAL_CLAIMS", label: "No medical claims." },
];

/** Founder question 1: the categories that need the label photo. Default: every category. */
export const LABEL_PHOTO_CATEGORY_SLUGS: readonly string[] | "ALL" = "ALL";

/** Founder decision, 16 December 2026 (replaces the spec's "typically < 2 hours"). */
export const MODERATION_TYPICAL_WAIT = "within 1 working day";

/** The reviewer's note to the seller: at most 500 characters (T4: its own message, not the sensitive-details one). */
export const MODERATION_NOTE_MAX = 500;
export const MODERATION_NOTE_TOO_LONG = "Keep the note to 500 characters or fewer.";

/** The checks an approval needs for a product in this category (and its parent category). */
export function requiredChecks(categorySlugs: readonly string[]): readonly { id: ModerationCheckId; label: string }[] {
  const labelPhoto = LABEL_PHOTO_CATEGORY_SLUGS === "ALL" || categorySlugs.some((slug) => LABEL_PHOTO_CATEGORY_SLUGS.includes(slug));
  return MODERATION_CHECKS.filter((check) => check.id !== "LABEL_PHOTO" || labelPhoto);
}

// Words the reviewer should look at. Ingredient names match inside a longer word (corticosteroid);
// claim words match at the start of a word (cures, treatment), never inside one (secure).
const FLAG_TERMS: readonly { term: string; inside: boolean }[] = [
  { term: "hydroquinone", inside: true },
  { term: "mercury", inside: true },
  { term: "steroid", inside: true },
  { term: "clobetasol", inside: true },
  { term: "betamethasone", inside: true },
  { term: "cure", inside: false },
  { term: "treat", inside: false },
];

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Highlights words for the reviewer, in a fixed order. Never decides anything. */
export function flagTerms(text: string): string[] {
  const value = plain(text);
  return FLAG_TERMS.filter(({ term, inside }) => (inside ? value.includes(term) : new RegExp(`(^|[^\\p{L}\\p{N}])${term}`, "u").test(value)))
    .map(({ term }) => term);
}
