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
/** Clock times and unlabelled date boundaries are separated without discarding date digits. */
const ISO_DATE_SRC = "(?:19|20)\\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])";
const DMY_DOT_SRC = "(?:0[1-9]|[12]\\d|3[01])\\.(?:0[1-9]|1[0-2])\\.(?:19|20)\\d{2}";
const DMY_SLASH_SRC = "(?:0[1-9]|[12]\\d|3[01])/(?:0[1-9]|1[0-2])/(?:19|20)\\d{2}";
const DMY_DASH_SRC = "(?:0[1-9]|[12]\\d|3[01])-(?:0[1-9]|1[0-2])-(?:19|20)\\d{2}";
const DATE_BODY = `(?:${ISO_DATE_SRC}|${DMY_DOT_SRC}|${DMY_SLASH_SRC}|${DMY_DASH_SRC})`;
const CLOCK_TIME_SRC = "(?:[01]?\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?";
const CLOCK_RANGE_OR_TIME_SRC = `${CLOCK_TIME_SRC}(?:\\s*[\\p{Pd}]\\s*${CLOCK_TIME_SRC})?`;
/** Restrict trailing periods to genuine abbreviations unless followed by an explicit : or # marker. */
const IDENTIFIER_LABEL =
  /\b(?:(?:tin|tax|nid|national\s+id|id|passport|account|iban|phone|mobile|wallet|momo)\b|(?:acct|tel)\b\.?)(?:\s+(?:(?:id|number)\b|no\b\.?))?(?:\s+(?:is|was)\b)?[\s:#\p{Pd}]*$|\b(?:tin|tax|nid|national\s+id|id|passport|account|acct|iban|phone|mobile|tel|wallet|momo)\b\.?(?:\s+(?:id|no|number)\b\.?)?\s*[:#][\s\p{Pd}]*$/iu;
/** Split only the range dash between two complete standalone dates (e.g. "2026-12-17 – 2026-12-19"). */
const DATE_RANGE = new RegExp(
  `(?<![\\d.\\p{Pd}])(${DATE_BODY})(?:\\s+[\\p{Pd}]\\s+|\\s*[\\u2013\\u2014]\\s*)(?=${DATE_BODY}(?![\\d\\p{Pd}])(?!\\.\\d))`,
  "gu",
);
/** Separate unlabelled date -> time/count and time -> date boundaries without removing any digits. */
const DATE_THEN_TIME_OR_COUNT = new RegExp(
  `(?<![\\d.\\p{Pd}])(${DATE_BODY})\\s+(?=(?:${CLOCK_TIME_SRC}(?![\\d%])|\\d{1,2}(?:\\s+\\p{L}+|[xX\\u00D7](?=\\s|$|[.,;!?]))))`,
  "gu",
);
/** A colon right after a label ("Interview:09:30") starts a time; a colon after a digit is inside one. */
const TIME_THEN_DATE = new RegExp(
  `(?<![\\d.\\p{Pd}])(?<!\\d:)(${CLOCK_RANGE_OR_TIME_SRC})\\s+(?=${DATE_BODY}(?![\\d\\p{Pd}])(?!\\.\\d))`,
  "gu",
);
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

function splitUnlabelledBoundary(text: string, pattern: RegExp): string {
  return text.replace(pattern, (match: string, head: string, offset: number, full: string) => {
    const prefix = full.slice(0, offset);
    if (/(?:\d[\s()\[\]./\p{Pd}]*|#[\s\p{Pd}]*)$/u.test(prefix) || IDENTIFIER_LABEL.test(prefix)) return match;
    return `${head} | `;
  });
}

function containsRwandaMobile(text: string, normalized: string, phoneTarget: string): boolean {
  const finderTexts = normalized === text ? [text] : [text, normalized];
  for (const candidate of finderTexts) {
    if (findPhoneNumbersInText(candidate, "RW").some((match) => normalizeRwandaMobile(match.number.number).ok)) {
      return true;
    }
  }
  // Scan unmasked normalized spans (with unlabelled date ranges split) using overlapping windows per span.
  for (const [span] of phoneTarget.matchAll(PHONE_SPAN)) {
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
  const phoneTarget = splitUnlabelledBoundary(normalized, DATE_RANGE);
  if (containsRwandaMobile(text, normalized, phoneTarget)) return true;
  // Zero digits are deleted: only whitespace between unlabelled dates, clock times and small counts is separated.
  const words = splitUnlabelledBoundary(
    splitUnlabelledBoundary(phoneTarget, DATE_THEN_TIME_OR_COUNT),
    TIME_THEN_DATE,
  );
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
