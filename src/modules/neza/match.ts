import "server-only";
import {
  readShelfSnapshot,
  searchTermsForQuery,
  type PublicVariant,
  type ShelfPageReader,
  type ShelfRecord,
} from "@/modules/catalog/catalog";
import {
  CLAIM_EVIDENCE,
  NEZA_CLAIM_CODES,
  NEZA_EXCLUSION_CLAIMS,
  type ClaimEvidence,
  type NezaClaimCode,
} from "@/content/neza/claims";
import type { Criteria, MatchResult, OptionCard } from "./turn";

// Neza shelf matching (pilot task 2). Every hard condition (type, brand, size, shade,
// budget, availability and reviewed claims) is checked on one purchasable option, against
// the public catalog's visibility, active options, live availability and effective offer
// price. The whole eligible shelf is walked inside one snapshot before any result is
// reported, so "no match" is a verified statement and never a page-one artefact.

export const MAX_CARDS = 3;
const PAGE_SIZE = 24;
/** Bound on one scan; a larger shelf reports INCOMPLETE instead of guessing. */
const MAX_PAGES = 50;

export type ScanOptions = {
  pageSize?: number;
  maxPages?: number;
  /** Reviewed claim evidence; defaults to `src/content/neza/claims.ts`. */
  evidence?: readonly ClaimEvidence[];
  /** Test seam: wrap the snapshot page reader (e.g. to fail a later page). */
  wrapReader?: (read: ShelfPageReader) => ShelfPageReader;
};

class IncompleteScan extends Error {}

function norm(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Spacing- and case-insensitive comparison for sizes ("100 ml" = "100ML"). */
const compact = (text: string) => norm(text).replace(/\s/g, "").replace(/(\d),(?=\d)/g, "$1.");

const STOPWORDS = new Set([
  "a", "an", "and", "for", "of", "the", "with",
  "au", "aux", "d", "de", "des", "du", "en", "et", "l", "la", "le", "les", "pour", "un", "une",
]);

// French product-type words to the catalog's English wording. Hard type checks accept the
// shopper's word or this canonical form; retrieval also widens through the catalog synonyms.
const PHRASES: [string, string][] = [
  ["rouge a levres", "lipstick"],
  ["apres-shampooing", "conditioner"],
  ["apres shampooing", "conditioner"],
];
const FR_TO_EN: Record<string, string> = {
  huile: "oil",
  huiles: "oil",
  cheveux: "hair",
  visage: "face",
  levres: "lip",
  savon: "soap",
  nettoyant: "cleanser",
  creme: "cream",
  lait: "lotion",
  serum: "serum",
  shampooing: "shampoo",
  parfum: "perfume",
  deodorant: "deodorant",
  brosse: "brush",
  pinceau: "brush",
  mascara: "mascara",
  beurre: "butter",
  karite: "shea",
  corps: "body",
};

// Printed product names keep the manufacturer's French ("Eau de Parfum"), so an English
// type word also accepts its French title form. Only exact words, never a looser category.
const TITLE_ALIASES: Record<string, readonly string[]> = {
  perfume: ["parfum"],
};

function typeTokens(type: string): { word: string; canonical: string }[] {
  let text = norm(type);
  for (const [phrase, canonical] of PHRASES) text = text.replaceAll(phrase, canonical);
  return text
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w))
    .map((word) => ({ word, canonical: FR_TO_EN[word] ?? word }));
}

function retrievalTerms(criteria: Criteria): string[] {
  if (!criteria.type?.trim()) return [];
  const terms = new Set(searchTermsForQuery(criteria.type));
  for (const t of typeTokens(criteria.type)) {
    terms.add(t.word);
    terms.add(t.canonical);
    for (const alias of TITLE_ALIASES[t.canonical] ?? []) terms.add(alias);
    for (const s of searchTermsForQuery(t.word)) terms.add(s);
  }
  return [...terms].filter(Boolean);
}

/** 0: every type word in the title, 1: covered by title and category, null: not this type. */
function typeRank(record: ShelfRecord, criteria: Criteria): number | null {
  if (!criteria.type?.trim()) return 0;
  const tokens = typeTokens(criteria.type);
  if (tokens.length === 0) return null; // nothing checkable: never a verified match
  const words = (text: string) => norm(text).split(/[^a-z0-9]+/).filter(Boolean);
  const titleWords = words(record.product.title);
  const allWords = [...titleWords, ...words(record.product.categoryTitle)];
  const hit = (pool: string[], t: { word: string; canonical: string }) =>
    pool.some((w) => w === t.word || w === t.canonical || w === t.canonical + "s" || (TITLE_ALIASES[t.canonical] ?? []).includes(w));
  if (tokens.every((t) => hit(titleWords, t))) return 0;
  if (tokens.every((t) => hit(allWords, t))) return 1;
  return null;
}

function attribute(variant: PublicVariant, names: readonly string[]): string | null {
  for (const [key, value] of Object.entries(variant.attributes ?? {})) {
    if (names.includes(key.toLowerCase()) && typeof value === "string") return value;
  }
  return null;
}

function withinBudget(priceRwf: number, criteria: Criteria): boolean {
  const { minPrice, maxPrice } = criteria;
  if (minPrice && (minPrice.inclusive ? priceRwf < minPrice.rwf : priceRwf <= minPrice.rwf)) return false;
  if (maxPrice && (maxPrice.inclusive ? priceRwf > maxPrice.rwf : priceRwf >= maxPrice.rwf)) return false;
  return true;
}

/** Commercial and descriptive conditions, all on this one option. */
function meetsHardConditions(record: ShelfRecord, variant: PublicVariant, criteria: Criteria): boolean {
  const p = record.product;
  if (!variant.isAvailable) return false;
  if (criteria.brand?.trim() && norm(p.brand) !== norm(criteria.brand)) return false;
  if (criteria.shade?.trim()) {
    const shade = attribute(variant, ["shade", "colour", "color", "teinte"]);
    if (!shade || norm(shade) !== norm(criteria.shade)) return false;
  }
  if (criteria.size?.trim()) {
    const size = attribute(variant, ["size", "volume", "taille"]) ?? p.packSize;
    if (!size || compact(size) !== compact(criteria.size)) return false;
  }
  return withinBudget(variant.priceRwf, criteria);
}

function requiredClaims(criteria: Criteria): string[] {
  const codes = new Set<string>(criteria.claims ?? []);
  for (const exclusion of criteria.exclusions ?? []) {
    // An exclusion outside the vocabulary cannot be verified: keep it as an unknown claim.
    const claim = (NEZA_EXCLUSION_CLAIMS as Record<string, string>)[exclusion];
    codes.add(claim ?? `exclusion:${exclusion}`);
  }
  return [...codes];
}

function isEvidenced(
  code: string,
  record: ShelfRecord,
  variant: PublicVariant,
  evidence: readonly ClaimEvidence[],
): boolean {
  if (!(NEZA_CLAIM_CODES as readonly string[]).includes(code)) return false;
  const description = norm(record.product.description);
  const activeIds = record.product.variants.map((v) => v.id);
  return evidence.some((e) => {
    if (e.claim !== (code as NezaClaimCode) || e.productId !== record.product.id) return false;
    if (e.productVersion !== record.version || e.contentVersion !== record.contentVersion) return false;
    if (!e.sourceText.trim() || !description.includes(norm(e.sourceText))) return false;
    if (!e.reviewedBy.trim() || !e.reviewedOn.trim()) return false;
    if (e.variantId) {
      return e.variantId === variant.id && e.variantVersion === record.variantVersions[variant.id];
    }
    // Product-wide wording counts only while it covers every active option.
    const covered = new Set(e.coversVariantIds ?? []);
    return activeIds.length > 0 && activeIds.every((id) => covered.has(id));
  });
}

function optionLabel(record: ShelfRecord, variant: PublicVariant): string {
  const values = Object.values(variant.attributes ?? {}).filter((v) => typeof v === "string" && v.trim());
  if (values.length > 0) return values.join(" / ");
  return record.product.packSize ?? "Standard";
}

export function optionHref(slug: string, variantId: string): string {
  return `/products/${encodeURIComponent(slug)}?option=${encodeURIComponent(variantId)}`;
}

type Candidate = { rank: number; card: OptionCard };

const compareCandidates = (a: Candidate, b: Candidate) =>
  a.rank - b.rank ||
  (a.card.productId < b.card.productId ? -1 : a.card.productId > b.card.productId ? 1 : 0) ||
  (a.card.variantId < b.card.variantId ? -1 : a.card.variantId > b.card.variantId ? 1 : 0);

/**
 * Up to three qualifying options, one per product, ranked by relevance with product and
 * option IDs as tie-breakers.
 *
 * - MATCHES: at least one option meets every hard condition and every requested claim.
 * - MISSING_EVIDENCE: no full match, but options meet every other condition and lack
 *   reviewed evidence for a requested claim. No cards: the shopper must accept dropping
 *   the claim first (a new turn without it).
 * - EMPTY: the whole eligible shelf was read and nothing qualifies.
 * - INCOMPLETE: the scan could not finish within its bounds or snapshot.
 * - READ_FAILED: a catalog read failed.
 */
export async function findOptions(criteria: Criteria, options: ScanOptions = {}): Promise<MatchResult> {
  const pageSize = options.pageSize ?? PAGE_SIZE;
  const maxPages = options.maxPages ?? MAX_PAGES;
  const evidence = options.evidence ?? CLAIM_EVIDENCE;
  const claims = requiredClaims(criteria);
  const terms = retrievalTerms(criteria);

  let matches: Candidate[];
  let evidenceGap = false;
  try {
    matches = await readShelfSnapshot(async (baseReader) => {
      const read = options.wrapReader ? options.wrapReader(baseReader) : baseReader;
      const found: Candidate[] = [];
      let after: string | null = null;
      for (let page = 0; ; page++) {
        if (page >= maxPages) throw new IncompleteScan();
        const { records, nextAfter } = await read({ terms, after, limit: pageSize });
        for (const record of records) {
          const rank = typeRank(record, criteria);
          if (rank === null) continue;
          // Options in catalog order; the first full match represents its product.
          let best: PublicVariant | null = null;
          for (const variant of record.product.variants) {
            if (!meetsHardConditions(record, variant, criteria)) continue;
            if (claims.every((c) => isEvidenced(c, record, variant, evidence))) {
              best = variant;
              break;
            }
            evidenceGap = true;
          }
          if (best) {
            found.push({
              rank,
              card: {
                productId: record.product.id,
                variantId: best.id,
                title: record.product.title,
                brand: record.product.brand,
                optionLabel: optionLabel(record, best),
                href: optionHref(record.product.slug, best.id),
                priceRwf: best.priceRwf,
                isDemo: record.product.isDemo,
              },
            });
          }
        }
        if (!nextAfter) return found; // cursor exhausted on one consistent snapshot
        after = nextAfter;
      }
    });
  } catch (error) {
    if (error instanceof IncompleteScan || isTransactionTimeout(error)) {
      return { status: "INCOMPLETE", cards: [] };
    }
    return { status: "READ_FAILED", cards: [] };
  }

  if (matches.length > 0) {
    return { status: "MATCHES", cards: matches.sort(compareCandidates).slice(0, MAX_CARDS).map((m) => m.card) };
  }
  return { status: evidenceGap ? "MISSING_EVIDENCE" : "EMPTY", cards: [] };
}

function isTransactionTimeout(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "P2028") return true;
  const message = error instanceof Error ? error.message : "";
  return /transaction (already closed|.*expired|.*timeout)/i.test(message);
}
