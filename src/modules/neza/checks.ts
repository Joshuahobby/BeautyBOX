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
 * - No amount of money ("RWF 7", "1 RWF") that is not published as money or a typed money field
 *   of this turn's tool results: a count, a date or a distance never becomes a price.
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

// A Rwandan franc amount is a number written next to the currency: "RWF 1,500", "1 500 RWF",
// "FRW 24", "7 Rwandan francs". Only spaces and one small sign may stand between the two, never a
// line break, so a price at the end of one line does not turn the next line's number into money.
const CURRENCY = "(?<![a-z])(?:rwf|frw|francs?)(?![a-z])";
const AFTER_CURRENCY = "[ \\t]*[:=~-]?[ \\t]*";
const BEFORE_CURRENCY = "[ \\t]*-?[ \\t]*(?:rwandan[ \\t]+)?";
/** What joins the two ends of a range of amounts: "1,500 to 4,500", "1 500 à 4 500", "1,500-2,000". */
const RANGE = "[ \\t]*(?:to|and|or|à|a|et|ou|[-\\u2010-\\u2015\\u2212/&])[ \\t]*";
const MONEY = new RegExp(
  [
    // The currency first, then the amount and whatever a range adds to it.
    `${CURRENCY}${AFTER_CURRENCY}\\d+(?:${RANGE}(?:${CURRENCY}${AFTER_CURRENCY})?\\d+)*`,
    // The amount first, alone or as a range, then the currency.
    `\\d+(?:${RANGE}\\d+)*${BEFORE_CURRENCY}${CURRENCY}`,
  ].join("|"),
  "gi",
);

/**
 * The amounts said as money, as whole numbers with thousands separators joined: "RWF 1,500" and
 * "1 500 RWF" give 1500, and "RWF 1,500 to 4,500" gives both ends. A number with no currency next
 * to it ("7 days", "0–2 km", "Phase 1") is not money.
 */
export function currencyNumbers(text: string): string[] {
  return (joinThousands(text).match(MONEY) ?? []).flatMap((amount) => amount.match(/\d+/g) ?? []);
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
    // A bare address with any number of labels ("evil-shop.com", "shop.evil.com"), but not the
    // part of an e-mail address after its @ ("care@mail.beautyboxmarket.com").
    `(?<![@\\w.-])(?:[a-z0-9-]+\\.)+(?:${BARE_ENDINGS})\\b`,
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
 *
 * An amount said as money is checked a second time, against money only: the amounts `allowed`
 * itself states as money, plus `extraMoney`, the typed money fields of this turn's tool results
 * (a price, a fee, a budget the search used). A count, a percentage, a date or a distance never
 * makes an amount: "7 days" or 7 products found do not allow "RWF 7".
 */
export function checkReply(raw: string, allowed: string, extraMoney: readonly (string | number)[] = []): string | null {
  const text = tidy(raw);
  if (!text) return null;
  const known = new Set(numbers(allowed));
  if (numbers(text).some((n) => !known.has(n))) return null;
  const knownMoney = new Set([...currencyNumbers(allowed), ...extraMoney.flatMap((amount) => numbers(String(amount)))]);
  if (currencyNumbers(text).some((n) => !knownMoney.has(n))) return null;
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
 *
 * BeautyBOX's own shop is also read under the plain name "BeautyBOX", whatever its shop page is
 * called ("BeautyBOX Official"). Where one shop's name is part of another's ("Glow" and "Glow
 * Corner", or "Corner" and "Glow Corner"), the words are read as the longest name they spell, so
 * "Glow Corner" is never also taken for "Glow" or "Corner".
 */
export function checkCrossShopAttribution(
  text: string,
  products: readonly AttributedProduct[],
  budgetNumbers: readonly string[] = [],
): boolean {
  const sellers = new Map<string, { names: string[][]; prices: Set<string> }>();
  for (const product of products) {
    const written = product.seller?.name.trim() || FIRST_PARTY;
    // BeautyBOX's own shop is one seller, with or without a shop page of its own.
    const own = !product.seller || product.seller.isFirstParty === true;
    const key = own ? FIRST_PARTY : (product.seller?.slug ?? written);
    const seller = sellers.get(key) ?? { names: own ? [words(FIRST_PARTY)] : [], prices: new Set<string>() };
    const name = words(written);
    if (name.length && !seller.names.some((known) => known.join(" ") === name.join(" "))) seller.names.push(name);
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

  // Each name a reply could write, with the prices it may stand next to. Shops that share a name
  // share its entry: either one's price is right next to it.
  const names = new Map<string, { name: string[]; prices: Set<string> }>();
  for (const seller of all) {
    for (const name of seller.names) {
      const entry = names.get(name.join(" ")) ?? { name, prices: new Set<string>() };
      for (const price of seller.prices) entry.prices.add(price);
      names.set(name.join(" "), entry);
    }
  }
  // Longest name first, so its words are taken before a shorter name that is part of it.
  const longestFirst = [...names.values()].sort((x, y) => y.name.length - x.name.length);
  const charges = (prices: Set<string>) => [...prices].sort().join(" ");

  for (const sentence of text.split(/\n+|(?<=[.!?;])\s+/)) {
    const line = words(sentence);
    const named: { at: number; end: number; prices: Set<string> }[] = [];
    for (const { name, prices } of longestFirst) {
      for (const at of mentions(line, name)) {
        const end = at + name.length;
        // Words already read as a longer name are not read again as a shorter one.
        if (!named.some((taken) => at < taken.end && taken.at < end)) named.push({ at, end, prices });
      }
    }
    if (!named.length) continue;
    const said = line.flatMap((word, at) =>
      (word.match(/\d+/g) ?? []).filter((n) => everyPrice.has(n) && !budget.has(n)).map((value) => ({ at, value })),
    );
    if (!said.length) continue;
    const owner = (at: number, direction: "before" | "after") =>
      direction === "before"
        ? named.filter((m) => m.at < at).sort((x, y) => y.at - x.at)[0]
        : named.filter((m) => m.at > at).sort((x, y) => x.at - y.at)[0];
    const reads = (direction: "before" | "after") =>
      said.every((price) => owner(price.at, direction)?.prices.has(price.value) === true);
    const oneShop = new Set(named.map((m) => charges(m.prices))).size === 1;
    const fits = oneShop ? said.every((price) => named[0]!.prices.has(price.value)) : reads("before") || reads("after");
    if (!fits) return false;
  }
  return true;
}
