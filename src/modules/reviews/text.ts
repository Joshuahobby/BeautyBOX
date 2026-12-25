import { cleanText } from "@/modules/customers/text";
import { screen } from "@/modules/neza/chat";
import { DomainError, type FieldError } from "@/modules/shared/errors";
import { hasSensitiveIdentifier } from "@/modules/shared/sensitive-text";

// What a shopper may type into a review (Phase 2 M4b, DR-204). Staff read the words before anyone else
// does; this keeps contact details out of the queue too. Neza's screen() and the check on staff reasons do
// most of it. They were made for other texts, so what they miss or wrongly catch in a review is here.

export const MAX_BODY = 1000;
export const MAX_NAME = 40;

/** What Neza's screen takes for an order number: BB and eight letters or digits, such as "BB face mask". */
const AFTER_BB = /\bBB([- ]?)([A-Z0-9]{4})([- ]?)([A-Z0-9]{4})\b/gi;
/** What one is made of (orders/reference.ts): no 0, 1, I, L, O or U. */
const CODE = /^[2-9A-HJKMNP-TV-Z]{8}$/i;
/** Letters only are words, unless they are written as an order number is: BB-ABCD-EFGH. */
const hasOrderNumber = (text: string) =>
  [...text.matchAll(AFTER_BB)].some(([, a, one, b, two]) => CODE.test(one! + two!) && (/\d/.test(one! + two!) || (a === "-" && b === "-")));

// Prices, dates and scores side by side can hold as many digits as a phone number: "7 900 - 12 500 RWF",
// "24/12/2026 12000 RWF". A row of digits is taken out only when all of it reads as such amounts, each one apart
// from the next. A phone number spaced in the usual ways never does: its parts begin with 0 or + or are too short.
// One that is spaced like two prices ("7 881 - 23 456") passes; staff read it before it shows.
//
// Every row can be read in one way only, so that a long one cannot keep the server busy: keep it so.
const DATE = "(?:(?:0?[1-9]|[12]\\d|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:19|20)\\d{2}|(?:19|20)\\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01]))";
const YEAR = "(?:19|20)\\d{2}";
const TIME = "(?:[01]?\\d|2[0-3]):[0-5]\\d";
/** 7 900, 12,500, 1.200.000 or, without a mark, a round 5000. Not 250 788, the start of a phone number. */
const AMOUNT = "(?!250[ .,]7[2389])(?:[1-9]\\d{0,2}[ .,]\\d{3}|[1-9](?:[ .,]\\d{3}){2}|(?!(?:19|20)\\d{2}(?!\\d))[1-9]\\d{1,3}[05]0)";
const SCORE = "(?:10|\\d)/(?:10|5)(?![\\d/])";
const MARK = `(?:${DATE}|${TIME}|${YEAR})`;
const VALUE = `(?:${AMOUNT}|${SCORE})(?: (?:${DATE}|${TIME})(?: ${MARK})*)?`;
/** An amount with the dates and times around it, a date and a small count ("24/12/2026 2 pieces"), or dates alone. */
const ITEM = `(?:${VALUE}|${MARK}(?: ${MARK})*(?: ${VALUE}|(?<=[./-]\\d{2,4}) \\d{1,2})?)(?!\\d)`;
/** Between two amounts: a sign or a line break, or a comma, full stop or colon with a space after it. */
const APART = "(?:[^\\S\\n]*(?:\\n|[^\\s\\d.,:+\\p{L}\\p{N}])|[.,:]\\s)[^\\d+\\p{L}\\p{N}]*";
const AMOUNTS = new RegExp(`^${ITEM}(?:${APART}${ITEM})*$`, "u");
const DIGIT_ROW = /(?:\+\s?)?\d(?:[^\p{L}\p{N}]*\d)*/gu;
const withoutAmounts = (text: string) =>
  text.replace(DIGIT_ROW, (row) => (row.replace(/\D/g, "").length >= 9 && AMOUNTS.test(row) ? "…" : row));

/** "5000 RWF @ Simba" is a place. A handle or an address has the sign next to it. */
const AT_A_PLACE = /(?<=^|\s)@(?=\s)/g;
const MAILBOX = /@\s*(?:gmail|googlemail|yahoo|hotmail|outlook|icloud)\b/i;

/** A Rwandan mobile number, once whatever stood between its digits (commas, slashes, emoji) is gone. */
const RWANDA_MOBILE = /(?<!\d)(?:(?:00)?250|0)?7[2389]\d{7}(?!\d)/;
const joinedDigits = (text: string) => text.replace(/(?<=\d)[^\p{L}\p{N}]{1,3}(?=\d)/gu, "");

// Only endings that are not also a word people start a sentence with: "Good.Shop again" is no link.
const DOMAIN = /[a-z0-9-]{2,}\s?\.(?:com|org|net|rw|biz|xyz|io|ly|ke|ug|tz|africa)\b(?!\.?[a-z])/i;
const PATH = /[a-z0-9-]+\.[a-z]{2,}\/\S/i;
const SPELLED_DOMAIN = /\b[a-z0-9-]{2,}\s*[([]?\s*(?:dot|point)\s*[)\]]?\s*(?:com|org|rw)\b/i;

export function hasContactDetails(text: string): boolean {
  const seen = text.normalize("NFKC").replace(/[\p{Cf}\p{Zl}\p{Zp}\uFE0F\u20E3]/gu, "");
  const rest = withoutAmounts(seen);
  return hasOrderNumber(seen) || screen(rest.replace(AFTER_BB, "$2$3$4").replace(AT_A_PLACE, "at")) !== null || hasSensitiveIdentifier(rest)
    || RWANDA_MOBILE.test(joinedDigits(rest)) || MAILBOX.test(seen) || DOMAIN.test(seen) || PATH.test(seen) || SPELLED_DOMAIN.test(seen);
}

export type ReviewWords = { body: string | null; displayName: string | null };

/** The words and the name as they will be kept. VALIDATION_ERROR says what to change, never what was typed. */
export function reviewWords(input: { body?: string; displayName?: string }): ReviewWords {
  const words = { body: cleanText(input.body ?? "", { lines: true }), displayName: cleanText(input.displayName ?? "") };
  const fieldErrors: FieldError[] = [];
  const check = (field: keyof typeof words, max: number) => {
    // Counted as the database counts them: an emoji is one character.
    if ([...words[field]].length > max) fieldErrors.push({ field, message: `Use ${max} characters or fewer.` });
    else if (hasContactDetails(words[field])) fieldErrors.push({ field, message: "Take out phone numbers, e-mail addresses, links and order numbers." });
  };
  check("body", MAX_BODY);
  check("displayName", MAX_NAME);
  if (fieldErrors.length > 0) throw new DomainError("VALIDATION_ERROR", "Check the highlighted details.", { fieldErrors });
  return { body: words.body || null, displayName: words.displayName || null };
}
