import { findPhoneNumbersInText } from "libphonenumber-js/max";
import { DomainError } from "./errors";
import { normalizeRwandaMobile } from "./phone";

// Free-text staff reasons reach the audit trail, the seller note and staff screens that support and
// finance roles can open. They must never carry raw personal identifiers or storage paths. No
// "server-only" import here: the request schemas share this check with the domain functions.

/** Rwandan mobile numbers, with or without the +250 prefix, across slashes, Unicode dashes and spaces. */
const PHONE = /(?:\+?\s*250[\s().\/\p{Pd}]*7\d|\(?\s*07\d\)?)(?:[\s().\/\p{Pd}]*\d){7}(?!\d)/u;
/** Any run of 8 to 16 digits with phone-style separators; each is tried with the application's own phone parser. */
const PHONE_CANDIDATE = /\+?(?:\(\d+\)|\d)(?:[\s().\/\p{Pd}]*\d){7,15}(?!\d)/gu;
/** Nine or more digits, allowing single spaces, dots or dashes: TINs, national IDs, account numbers. Eight-digit dates pass. */
const DIGIT_RUN = /(?<!\d)(?:\d[\s.\p{Pd}]?){8,}\d(?!\d)/u;
/** Calendar dates and clock times are ordinary words in a reason: they are set aside before the digit checks. */
const CALENDAR_DATE = /\b(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/g;
const CLOCK_TIME = /\b(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/g;
/** Field-encryption ciphertext. */
const CIPHERTEXT = /\bv1\.[A-Za-z0-9_-]{10,}/;
/** Storage keys of identity documents, branding and product media. */
const STORAGE_KEY = /\b(?:quarantine|reviewed|branding|products|evidence|staging)\/[0-9a-f-]{8,}/i;

export const SENSITIVE_REASON_MESSAGE =
  "Do not include phone numbers, ID or tax numbers, account numbers or file paths. Describe the problem in words.";

export function hasSensitiveIdentifier(text: string): boolean {
  if (PHONE.test(text) || CIPHERTEXT.test(text) || STORAGE_KEY.test(text)) return true;
  if (findPhoneNumbersInText(text, "RW").some((match) => normalizeRwandaMobile(match.number.number).ok)) return true;
  // Replaced by a separator, so a date or time cannot merge with a nearby number into one identifier.
  const words = text.replace(CALENDAR_DATE, " | ").replace(CLOCK_TIME, " | ");
  if (DIGIT_RUN.test(words)) return true;
  for (const [candidate] of words.matchAll(PHONE_CANDIDATE)) {
    if (normalizeRwandaMobile(candidate).ok) return true;
  }
  return false;
}

/** Domain-level twin of the schema check, for callers that do not go through the request schemas. */
export function assertSafeStaffReason(reason: string): void {
  if (hasSensitiveIdentifier(reason)) {
    throw new DomainError("VALIDATION_ERROR", SENSITIVE_REASON_MESSAGE, {
      fieldErrors: [{ field: "reason", message: SENSITIVE_REASON_MESSAGE }],
    });
  }
}
