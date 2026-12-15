import { DomainError } from "./errors";

// Free-text staff reasons reach the audit trail, the seller note and staff screens that support and
// finance roles can open. They must never carry raw personal identifiers or storage paths. No
// "server-only" import here: the request schemas share this check with the domain functions.

/** Rwandan mobile numbers, with or without the +250 prefix. */
const PHONE = /(?:\+?250[\s-]*7\d|\b07\d)(?:[\s-]?\d){7}\b/;
/** Nine or more digits, allowing single spaces or dashes: TINs, national IDs, account numbers. Eight-digit dates pass. */
const DIGIT_RUN = /(?<!\d)(?:\d[\s-]?){8,}\d(?!\d)/;
/** Field-encryption ciphertext. */
const CIPHERTEXT = /\bv1\.[A-Za-z0-9_-]{10,}/;
/** Storage keys of identity documents, branding and product media. */
const STORAGE_KEY = /\b(?:quarantine|reviewed|branding|products|evidence|staging)\/[0-9a-f-]{8,}/i;

export const SENSITIVE_REASON_MESSAGE =
  "Do not include phone numbers, ID or tax numbers, account numbers or file paths. Describe the problem in words.";

export function hasSensitiveIdentifier(text: string): boolean {
  return PHONE.test(text) || DIGIT_RUN.test(text) || CIPHERTEXT.test(text) || STORAGE_KEY.test(text);
}

/** Domain-level twin of the schema check, for callers that do not go through the request schemas. */
export function assertSafeStaffReason(reason: string): void {
  if (hasSensitiveIdentifier(reason)) {
    throw new DomainError("VALIDATION_ERROR", SENSITIVE_REASON_MESSAGE, {
      fieldErrors: [{ field: "reason", message: SENSITIVE_REASON_MESSAGE }],
    });
  }
}
