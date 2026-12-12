import fs from "node:fs";
import { offerUnitPrice } from "../../../src/lib/offer-price";
import { seams } from "./offline-seams";
import type {
  ShelfPageReader,
  ShelfRecord,
} from "../../../src/modules/catalog/catalog";

// Offline stand-in for the database side of the public catalogue (plan task 7).
//
// The matcher (src/modules/neza/match.ts) is the production code under test. It reads the
// shelf only through `readShelfSnapshot` in src/modules/catalog/catalog.ts. This module
// supplies that one function from the frozen synthetic shelf in shelf.json, so the real
// matcher runs with no database, no network and no environment secrets. Everything the
// matcher does with the records (type, brand, size, shade, budget, availability, claims,
// ranking, cursor walking) is real production code.
//
// What this file does stand in for, and so does NOT prove: the SQL that selects visible
// products and applies availability and live offers. It reproduces that selection from the
// fixture with the production offer rule (offerUnitPrice, DR-073) and checks it against
// hand-computed prices (see tests/unit/neza-evaluation.test.ts).

export type FrozenVariant = {
  id: string;
  version: number;
  attributes: Record<string, string>;
  regularRwf: number;
  /** Hand-computed price at the frozen clock. Never derived from production code. */
  effectiveRwf: number;
  available: boolean;
};

export type FrozenProduct = {
  id: string;
  slug: string;
  title: string;
  brand: string;
  kind: string;
  categoryTitle: string;
  categorySlug: string;
  version: number;
  contentVersion: number;
  offer: {
    percentOff: number;
    campaign: string;
    startsAt: string;
    endsAt: string;
  } | null;
  description: string;
  variants: FrozenVariant[];
};

export type FrozenClaimEvidence = {
  claim: string;
  productId: string;
  productVersion: number;
  contentVersion: number;
  coversVariantIds?: string[];
  variantId?: string;
  variantVersion?: number;
  sourceText: string;
  reviewedBy: string;
  reviewedOn: string;
};

export type FrozenShelf = {
  frozenAt: string;
  kinds: Record<string, { en: string[]; fr: string[] }>;
  products: FrozenProduct[];
  claimEvidence: FrozenClaimEvidence[];
};

export const FIXTURE_DIRECTORY = new URL("./", import.meta.url);

export function readFixtureText(name: string): string {
  return fs.readFileSync(new URL(name, FIXTURE_DIRECTORY), "utf8");
}

export function loadShelf(): FrozenShelf {
  const raw = JSON.parse(readFixtureText("shelf.json")) as FrozenShelf & {
    kinds: Record<string, unknown>;
  };
  // "$comment" keys document the file; they are not part of the data.
  delete raw.kinds["$comment"];
  return raw as FrozenShelf;
}

export const frozenNow = (shelf: FrozenShelf) => new Date(shelf.frozenAt);

/** Price the shopper pays at `now`: the live offer rule, or the regular price. */
export function catalogPrice(
  product: FrozenProduct,
  variant: FrozenVariant,
  now: Date,
): number {
  const offer = product.offer;
  const live =
    offer && new Date(offer.startsAt) <= now && now < new Date(offer.endsAt);
  return live
    ? offerUnitPrice(variant.regularRwf, offer.percentOff)
    : variant.regularRwf;
}

export function shelfRecords(shelf: FrozenShelf): ShelfRecord[] {
  const now = frozenNow(shelf);
  return [...shelf.products]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((p) => {
      const price = (v: FrozenVariant) => catalogPrice(p, v, now);
      const live =
        p.offer &&
        new Date(p.offer.startsAt) <= now &&
        now < new Date(p.offer.endsAt);
      return {
        version: p.version,
        contentVersion: p.contentVersion,
        variantVersions: Object.fromEntries(
          p.variants.map((v) => [v.id, v.version]),
        ),
        product: {
          id: p.id,
          slug: p.slug,
          title: p.title,
          brand: p.brand,
          categorySlug: p.categorySlug,
          categoryTitle: p.categoryTitle,
          description: p.description,
          packSize: null,
          optionLabel: p.variants.some((v) => "shade" in v.attributes)
            ? "Shade"
            : "Size",
          isDemo: true,
          images: [],
          offer:
            live && p.offer
              ? {
                  percentOff: p.offer.percentOff,
                  campaign: p.offer.campaign,
                  endsAt: p.offer.endsAt,
                }
              : null,
          variants: p.variants.map((v) => ({
            id: v.id,
            sku: v.id.toUpperCase(),
            attributes: v.attributes,
            priceRwf: price(v),
            regularPriceRwf: price(v) < v.regularRwf ? v.regularRwf : null,
            isAvailable: v.available,
            imageUrl: null,
          })),
        },
      };
    });
}

/** The public catalogue's term filter: any term inside title, brand or category (case-insensitive). */
function matchesTerms(record: ShelfRecord, terms: readonly string[]): boolean {
  if (terms.length === 0) return true;
  const haystacks = [
    record.product.title,
    record.product.brand,
    record.product.categoryTitle,
  ].map((t) => t.toLowerCase());
  return terms.some((term) =>
    haystacks.some((h) => h.includes(term.toLowerCase())),
  );
}

/** A page reader over the frozen shelf, keyed by product ID like the real one. */
/** The stand-in serves at most this many products per page, so every walk crosses several pages. */
export const OFFLINE_PAGE_CAP = 4;

export function pageReaderFor(
  records: readonly ShelfRecord[],
): ShelfPageReader {
  return async ({ terms, after, limit }) => {
    const size = Math.min(Math.max(Math.trunc(limit), 1), OFFLINE_PAGE_CAP);
    const rows = records.filter(
      (r) => matchesTerms(r, terms) && (after === null || r.product.id > after),
    );
    const page = rows.slice(0, size);
    return {
      records: page,
      nextAfter: rows.length > size ? page[page.length - 1]!.product.id : null,
    };
  };
}

/**
 * Drop-in for `readShelfSnapshot`: the same shape, served from the frozen shelf. The shelf
 * is a constant, so every walk is trivially one consistent snapshot.
 */
export async function offlineReadShelfSnapshot<T>(
  fn: (readPage: ShelfPageReader) => Promise<T>,
): Promise<T> {
  seams.shelfWalks += 1; // lets the evaluator prove the matcher really read the frozen shelf
  return fn(pageReaderFor(shelfRecords(loadShelf())));
}

/** Reviewed claim evidence for the frozen shelf, standing in for src/content/neza/claims.ts CLAIM_EVIDENCE. */
export const offlineClaimEvidence = loadShelf().claimEvidence;
