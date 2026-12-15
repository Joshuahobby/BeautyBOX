import { findPhoneNumbersInText } from "libphonenumber-js/max";
import { DomainError } from "./errors";
import { normalizeRwandaMobile } from "./phone";

// Free-text staff reasons reach the audit trail, the seller note and staff screens that support and
// finance roles can open. They must never carry raw personal identifiers or storage paths. No
// "server-only" import here: the request schemas share this check with the domain functions.

/** Contiguous spans across ASCII/Unicode separators the phone normalizer strips. */
const PHONE_SPAN = /\+?[\d\s()\[\].+\/~\p{Pd}\u00AD\u200B\u2053\u2060\u2212\u223C\u30FC\uFEFF]+/gu;
/** Arabic-Indic and Eastern Arabic digits accepted by libphonenumber-js; NFKC folds full-width digits and punctuation. */
const NON_ASCII_DIGIT = /[\u0660-\u0669\u06F0-\u06F9]/g;
/** Lengths of Rwanda mobile numbers: local 9 (7XXXXXXXX), national 10 (07XXXXXXXX), 2507XXXXXXXX (12), 002507XXXXXXXX (14). */
const RWANDA_PHONE_LENGTHS = [9, 10, 12, 14] as const;
/** Nine or more digits, allowing single spaces, dots or Unicode dashes: TINs, national IDs, account numbers. */
const DIGIT_RUN = /(?<!\d)(?:\d[\s.\p{Pd}]?){8,}\d(?!\d)/u;
/** Calendar dates and clock times are ordinary words in a reason: they are masked before DIGIT_RUN only. */
const ISO_DATE = /(?<![\d.-])(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d-])(?!\.\d)/g;
const DMY_DATE = /(?<![\d.-])(?:0[1-9]|[12]\d|3[01])([./-])(?:0[1-9]|1[0-2])\1(?:19|20)\d{2}(?![\d-])(?!\.\d)/g;
const CLOCK_TIME = /\b(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/g;
/** Field-encryption ciphertext. */
const CIPHERTEXT = /\bv1\.[A-Za-z0-9_-]{10,}/;
/** Storage keys of identity documents, branding and product media. */
const STORAGE_KEY = /\b(?:quarantine|reviewed|branding|products|evidence|staging)\/[0-9a-f-]{8,}/i;

export const SENSITIVE_REASON_MESSAGE =
  "Do not include phone numbers, ID or tax numbers, account numbers or file paths. Describe the problem in words.";

function normalizeForScan(text: string): string {
  return text.normalize("NFKC").replace(NON_ASCII_DIGIT, (ch) => {
    const code = ch.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

function containsRwandaMobile(text: string, normalized: string): boolean {
  const finderTexts = normalized === text ? [text] : [text, normalized];
  for (const candidate of finderTexts) {
    if (findPhoneNumbersInText(candidate, "RW").some((match) => normalizeRwandaMobile(match.number.number).ok)) {
      return true;
    }
  }
  // Scan unmasked normalized spans so a date tail cannot mask away phone digits, using overlapping windows per span.
  for (const [span] of normalized.matchAll(PHONE_SPAN)) {
    const digits = span.replace(/\D/g, "");
    if (digits.length < 9) continue;
    for (let start = 0; start <= digits.length - 9; start++) {
      for (const len of RWANDA_PHONE_LENGTHS) {
        if (start + len > digits.length) break;
        const slice = digits.slice(start, start + len);
        if (normalizeRwandaMobile(slice).ok || normalizeRwandaMobile("+" + slice).ok) return true;
      }
    }
  }
  return false;
}

export function hasSensitiveIdentifier(text: string): boolean {
  const normalized = normalizeForScan(text);
  if (CIPHERTEXT.test(text) || STORAGE_KEY.test(text) || CIPHERTEXT.test(normalized) || STORAGE_KEY.test(normalized)) {
    return true;
  }
  if (containsRwandaMobile(text, normalized)) return true;
  // Replaced by a separator, so a standalone date or time cannot merge with a nearby number into DIGIT_RUN.
  const words = normalized
    .replace(ISO_DATE, " | ")
    .replace(DMY_DATE, " | ")
    .replace(CLOCK_TIME, " | ");
  return DIGIT_RUN.test(words);
}

/** Domain-level twin of the schema check, for callers that do not go through the request schemas. */
export function assertSafeStaffReason(reason: string): void {
  if (hasSensitiveIdentifier(reason)) {
    throw new DomainError("VALIDATION_ERROR", SENSITIVE_REASON_MESSAGE, {
      fieldErrors: [{ field: "reason", message: SENSITIVE_REASON_MESSAGE }],
    });
  }
}
