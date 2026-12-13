/**
 * Server checks on a reply Neza's model wrote (DR-114, from the DR-113 checks). The model's
 * text is untrusted: it is shown only when every check passes, otherwise Neza answers with
 * fixed wording that points to support.
 *
 * - No link, web address or markup: links are only ever buttons the server adds.
 * - No number (a price, fee, time, phone number or quantity) and no e-mail address that is
 *   not in the shop's published information or in this turn's shelf search results, so a
 *   price or fee can never be invented.
 * - Plain text of bounded length. Simple "- " bullet lines and line breaks are kept.
 */

export const MAX_REPLY = 1200;

/** Digits as written, with thousands separators ("1,500", "1 500", "1.500") joined. */
export function numbers(text: string): string[] {
  const joined = text.normalize("NFKC").replace(/(\d)[,.   ](?=\d{3}(?!\d))/g, "$1");
  return joined.match(/\d+/g) ?? [];
}

function emails(text: string): string[] {
  return (text.match(/[^\s@()<>]+@[^\s@()<>]+\.[a-z]{2,}/gi) ?? []).map((e) => e.toLowerCase().replace(/[.,;:]+$/, ""));
}

const LINK = /https?:\/\/|www\.|\]\(|<\/?[a-z]|\b[a-z0-9-]+\.(?:com|rw|org|net|io)\/\S/i;

/** Tidies the model's text into plain chat text; returns null when it is not usable. */
export function tidy(raw: string): string | null {
  const text = raw
    .replace(/\r\n?/g, "\n")
    .replace(/\*\*|__|`/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[*•]\s+/gm, "- ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!text || text.length > MAX_REPLY || LINK.test(text)) return null;
  return text;
}

/**
 * The reply to show, or null when it fails a check. `allowed` is the published shop
 * information plus this turn's search results.
 */
export function checkReply(raw: string, allowed: string): string | null {
  const text = tidy(raw);
  if (!text) return null;
  const known = new Set([...numbers(allowed), ...(allowed.match(/\d+/g) ?? [])]);
  if (numbers(text).some((n) => !known.has(n))) return null;
  const knownEmails = new Set(emails(allowed));
  if (emails(text).some((e) => !knownEmails.has(e))) return null;
  return text;
}
