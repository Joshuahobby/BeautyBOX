import { cleanText } from "@/modules/customers/text";
import { screen } from "@/modules/neza/chat";
import { DomainError, type FieldError } from "@/modules/shared/errors";
import { hasSensitiveIdentifier } from "@/modules/shared/sensitive-text";

// What a shopper may type into a review (Phase 2 M4b, DR-204). Staff read the words before anyone else
// does; this keeps contact details out of the queue too. Neza's screen() and the check on staff reasons do
// most of it. They were made for other texts, so what they miss or wrongly catch in a review is here.

export const MAX_BODY = 1000;
export const MAX_NAME = 40;

/** Eight letters or digits after BB. An order number has no I, L, O or U, and "BB lipstick" is no order number. */
const LIKE_AN_ORDER_NUMBER = /\bBB[- ]?([A-Z0-9]{4}[- ]?[A-Z0-9]{4})\b/gi;
const withoutBbWords = (text: string) =>
  text.replace(LIKE_AN_ORDER_NUMBER, (match, code: string) => (/\d/.test(code) || !/[ILOU]/i.test(code) ? match : ` ${code}`));

/** A Rwandan mobile number, once whatever stood between its digits (commas, slashes, emoji) is gone. */
const RWANDA_MOBILE = /(?<!\d)(?:(?:00)?250|0)?7[2389]\d{7}(?!\d)/;
const joinedDigits = (text: string) => text.replace(/(?<=\d)[^\p{L}\p{N}]{1,3}(?=\d)/gu, "");

// Only endings that are not also a word people start a sentence with: "Good.Shop again" is no link.
const DOMAIN = /[a-z0-9-]{2,}\s?\.(?:com|org|net|rw|biz|xyz|io|ly|ke|ug|tz|africa)\b(?!\.?[a-z])/i;
const PATH = /[a-z0-9-]+\.[a-z]{2,}\/\S/i;
const SPELLED_DOMAIN = /\b[a-z0-9-]{2,}\s*[([]?\s*(?:dot|point)\s*[)\]]?\s*(?:com|org|rw)\b/i;

export function hasContactDetails(text: string): boolean {
  const seen = text.normalize("NFKC").replace(/[\p{Cf}\p{Zl}\p{Zp}\uFE0F\u20E3]/gu, "");
  return screen(withoutBbWords(seen)) !== null || hasSensitiveIdentifier(seen) || RWANDA_MOBILE.test(joinedDigits(seen))
    || DOMAIN.test(seen) || PATH.test(seen) || SPELLED_DOMAIN.test(seen);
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
