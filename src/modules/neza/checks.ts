/**
 * Server checks on a reply Neza's model wrote (DR-114, from the DR-113 checks). The model's
 * text is untrusted: it is shown only when every check passes, otherwise Neza answers with
 * fixed wording that points to support.
 *
 * - No link, web address or markup: links are only ever buttons the server adds. The delimiter
 *   put around shop text (`<catalog_item>`) is refused in any spelling.
 * - No number (a price, fee, time, phone number or quantity) and no e-mail address that is
 *   not in the shop's published information or in the typed facts of this turn's tool results,
 *   so a price or fee can never be invented. Words a shop wrote (a product, brand, shop or
 *   bundle name) are never part of what is allowed.
 * - No price said next to the wrong shop (checkCrossShopAttribution).
 * - Plain text of bounded length. Simple "- " bullet lines and line breaks are kept.
 */

export const MAX_REPLY = 1200;

/** Invisible format characters (zero-width spaces, joiners, soft hyphens, direction marks). */
const HIDDEN = /\p{Cf}/gu;
/** The Unicode line and paragraph separators, which break a line without being a "\n". */
const LINE_SEPARATORS = /[\p{Zl}\p{Zp}]/gu;

/** NFKC-folded text with thousands separators ("1,500", "1 500", "1.500") joined. */
function joinThousands(text: string): string {
  return text.normalize("NFKC").replace(/(\d)[,.   ](?=\d{3}(?!\d))/g, "$1");
}

/** Digits as written, with thousands separators ("1,500", "1 500", "1.500") joined. */
export function numbers(text: string): string[] {
  return joinThousands(text).match(/\d+/g) ?? [];
}

function emails(text: string): string[] {
  return (text.normalize("NFKC").match(/[^\s@()<>]+@[^\s@()<>]+\.[a-z]{2,}/gi) ?? []).map((e) => e.toLowerCase().replace(/[.,;:]+$/, ""));
}

const BARE_ENDINGS = "com|rw|org|net|io|africa|shop|app|info|biz|store|online|site|xyz";
const LINK = new RegExp(
  [
    "https?:\\/\\/",
    "www\\.",
    // A Markdown link, and any markup tag.
    "\\]\\(",
    "<\\/?[a-z]",
    // An address with a path, whatever its ending ("evil.test/deal").
    "\\b[a-z0-9-]+\\.[a-z]{2,24}\\/\\S",
    // A bare address ("evil-shop.com"), but not the part of an e-mail address after its @.
    `(?<![@\\w.-])[a-z0-9-]+\\.(?:${BARE_ENDINGS})\\b`,
  ].join("|"),
  "i",
);
/** The delimiter's name, with or without brackets, once spaces are taken out. */
const DELIMITER = /catalog[_-]*item/i;

/** Tidies the model's text into plain chat text; returns null when it is not usable. */
export function tidy(raw: string): string | null {
  const text = raw
    .replace(/\r\n?/g, "\n")
    // Invisible characters could split a number or an address in two: they never reach the shopper.
    .replace(LINE_SEPARATORS, "\n")
    .replace(HIDDEN, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[*•]\s+/gm, "- ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!text || text.length > MAX_REPLY) return null;
  // Full-width and other compatibility forms ("＜b＞") are read as what they look like.
  const folded = text.normalize("NFKC");
  if (LINK.test(text) || LINK.test(folded) || DELIMITER.test(folded.replace(/\s+/g, ""))) return null;
  return text;
}

/**
 * The reply to show, or null when it fails a check. `allowed` is the published shop
 * information plus the typed facts (prices, fees, counts, times) of this turn's tool results.
 * Only whole numbers as written count: "1,500" allows 1500, never 500.
 */
export function checkReply(raw: string, allowed: string): string | null {
  const text = tidy(raw);
  if (!text) return null;
  const known = new Set(numbers(allowed));
  if (numbers(text).some((n) => !known.has(n))) return null;
  const knownEmails = new Set(emails(allowed));
  if (emails(text).some((e) => !knownEmails.has(e))) return null;
  return text;
}

// ---------------------------------------------------------------------------------------
// Whose price it is

/** What the attribution check reads of a product card. */
export type AttributedProduct = {
  priceRwf: number;
  regularPriceRwf: number | null;
  seller?: { name: string; slug: string | null; isFirstParty: boolean };
};

/** The seller of a product whose card names none: BeautyBOX itself. */
const FIRST_PARTY = "BeautyBOX";

/** Lower-case words and numbers, accents removed, thousands separators joined. */
function words(text: string): string[] {
  return joinThousands(text)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Where a name's words appear in a row among a line's words. */
function mentions(line: readonly string[], name: readonly string[]): number[] {
  const at: number[] = [];
  if (!name.length) return at;
  for (let i = 0; i + name.length <= line.length; i++) {
    if (name.every((word, j) => line[i + j] === word)) at.push(i);
  }
  return at;
}

/**
 * False when the reply says a price next to a shop that does not charge it. Deterministic, and
 * only about the products this turn's searches returned.
 *
 * It applies when those products come from two or more sellers whose prices differ. The reply is
 * read one line and one sentence at a time. A number counts as a price when it is the price or
 * regular price of a returned product; a budget the search really used (`budgetNumbers`) does
 * not. In a sentence that names one shop, every price must be one of that shop's. In a sentence
 * that names several, each price must belong to the shop named last before it, or, for wording
 * that puts the price first ("RWF 12,000 at Glow Corner"), to the shop named next after it; a
 * sentence that fits neither reading is refused.
 */
export function checkCrossShopAttribution(
  text: string,
  products: readonly AttributedProduct[],
  budgetNumbers: readonly string[] = [],
): boolean {
  const sellers = new Map<string, { name: string[]; prices: Set<string> }>();
  for (const product of products) {
    const name = product.seller?.name.trim() || FIRST_PARTY;
    const key = product.seller ? (product.seller.slug ?? name) : FIRST_PARTY;
    const seller = sellers.get(key) ?? { name: words(name), prices: new Set<string>() };
    seller.prices.add(String(product.priceRwf));
    if (product.regularPriceRwf !== null) seller.prices.add(String(product.regularPriceRwf));
    sellers.set(key, seller);
  }
  const all = [...sellers.values()];
  if (all.length < 2) return true;
  const everyPrice = new Set(all.flatMap((seller) => [...seller.prices]));
  // Nothing can be said next to the wrong shop when every shop charges the same.
  if (all.every((seller) => seller.prices.size === everyPrice.size)) return true;
  const budget = new Set(budgetNumbers);

  for (const sentence of text.split(/\n+|(?<=[.!?;])\s+/)) {
    const line = words(sentence);
    const named = all.flatMap((seller) => mentions(line, seller.name).map((at) => ({ at, seller })));
    if (!named.length) continue;
    const prices = line.flatMap((word, at) =>
      (word.match(/\d+/g) ?? []).filter((n) => everyPrice.has(n) && !budget.has(n)).map((value) => ({ at, value })),
    );
    if (!prices.length) continue;
    const owner = (at: number, direction: "before" | "after") =>
      direction === "before"
        ? named.filter((m) => m.at < at).sort((x, y) => y.at - x.at)[0]
        : named.filter((m) => m.at > at).sort((x, y) => x.at - y.at)[0];
    const reads = (direction: "before" | "after") =>
      prices.every((price) => owner(price.at, direction)?.seller.prices.has(price.value) === true);
    const oneShop = new Set(named.map((m) => m.seller)).size === 1;
    const fits = oneShop ? prices.every((price) => named[0]!.seller.prices.has(price.value)) : reads("before") || reads("after");
    if (!fits) return false;
  }
  return true;
}
