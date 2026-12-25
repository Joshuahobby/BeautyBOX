import "server-only";
import { chatModelFor } from "@/adapters/neza/hosted";
import { KIGALI_ZONES, type KigaliZoneId } from "@/lib/kigali-zones";
import type { WeeklyHours } from "@/lib/kigali-cutoff";
import { liveBundles } from "@/modules/catalog/bundles";
import { listCategories, listProducts, stockScope, type PublicProduct } from "@/modules/catalog/catalog";
import { bandForDistanceKm, DISPATCH_POINT, haversineMetres } from "@/modules/delivery/bands";
import { estimateDeliveryWindow } from "@/modules/delivery/window";
import { isSellerSellable } from "@/modules/inventory/eligibility";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { listPublicShops } from "@/modules/shops/shops";
import { nezaFixedWording } from "@/content/neza/messages";
import { messages } from "@/messages";
import { db } from "@/server/db";
import { serverEnv } from "@/server/env";
import { logEvent } from "@/server/log";
import { nezaProfile, reserve, settle } from "./budget";
import {
  MAX_BUNDLES,
  MAX_PRODUCTS,
  MAX_SHOPS,
  runChat,
  type BundleCard,
  type BundleQuery,
  type ChatInput,
  type ChatResult,
  type DeliveryEstimateCard,
  type DeliveryQuery,
  type Locale,
  type ProductCard,
  type ShelfQuery,
  type ShopCard,
  type ShopQuery,
} from "./chat";
import { conciergeCopy } from "./concierge-copy";
import { buildKnowledge, chatKnowledgeText, type KnowledgeFacts } from "./knowledge";
import { listPublishedKnowledgeEntries } from "./knowledge-admin";
import { metricTopicSchema, recordMetric, type Metric } from "./metrics";
import { systemPrompt } from "./prompt";

// Wires Neza's chat engine (chat.ts) to the live shop: the AI model of the profile staff
// selected, the public shelf, the shop's published information and the spending ledger.
// Neza 2.0 (Phase 2 M3c) adds the entries staff published for the shopper's language and,
// while staff have the marketplace concierge switched on, the shops, bundles, delivery
// estimate and counters. Which shops and products a shopper may see is always decided by
// the storefront's own rule (isSellerSellable), never here.

const MAX_FACT = 240;

function oneLine(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text && text.length <= MAX_FACT ? text : null;
}

/**
 * What the storefront publishes right now, read from the same places it reads them. Each
 * read fails soft: a missing fact is left out, never guessed.
 */
export async function liveKnowledgeFacts(locale?: Locale): Promise<KnowledgeFacts> {
  const settings = await currentSettings().catch(() => null);
  const contact = settings?.supportContact;
  const support =
    contact && typeof contact === "object" && !Array.isArray(contact)
      ? (contact as { phone?: string; email?: string; hours?: string })
      : null;
  const [methods, location, categories, staffEntries] = await Promise.all([
    import("@/modules/payments/methods").then((m) => m.enabledPaymentMethods()).catch(() => null),
    settings
      ? db().dispatchLocation.findUnique({ where: { id: settings.activeLocationId }, select: { hours: true } }).catch(() => null)
      : null,
    listCategories().catch(() => []),
    // Only PUBLISHED entries in this language: a draft, an archived entry or the other
    // language's wording never reaches the model.
    locale ? listPublishedKnowledgeEntries(locale).catch(() => []) : [],
  ]);
  const paymentMethods =
    methods && !methods.temporarilyUnavailable
      ? methods.methods
          .map((code) => (messages.methods as Record<string, string | undefined>)[code])
          .filter((name): name is string => typeof name === "string")
      : null;
  const hours = location?.hours;
  const dispatchHours =
    hours && typeof hours === "object" && !Array.isArray(hours) ? oneLine((hours as { text?: unknown }).text) : null;
  // Same rule as the policy pages: unapproved policies are not published in production.
  const production = serverEnv().APP_ENV === "production";
  return {
    deliveryPromise: oneLine(settings?.deliveryPromise),
    support,
    paymentMethods,
    dispatchHours,
    policiesPublished: settings?.policiesApproved === true || !production,
    shopperAccounts: settings?.shopperAccountsEnabled === true,
    returnRequests: settings?.returnRequestsEnabled === true,
    reviews: settings?.reviewsEnabled === true,
    categories: categories.map((c) => ({ title: c.title, slug: c.slug })),
    staffEntries: staffEntries
      .filter((entry) => entry.locale === locale)
      .map((e) => ({ slug: e.slug, topic: e.topic, title: e.title, body: e.body, ctaHref: e.ctaHref, ctaLabel: e.ctaLabel })),
  };
}

/** A product as a chat card: its lowest available price, and its option when it has only one. */
export function productCard(product: PublicProduct): ProductCard | null {
  const available = product.variants.filter((v) => v.isAvailable);
  if (!available.length) return null;
  const cheapest = available.reduce((a, b) => (b.priceRwf < a.priceRwf ? b : a));
  return {
    productId: product.id,
    variantId: product.variants.length === 1 ? product.variants[0]!.id : null,
    title: product.title,
    brand: product.brand,
    href: `/products/${encodeURIComponent(product.slug)}`,
    imageUrl: cheapest.imageUrl ?? product.images[0]?.url ?? null,
    priceRwf: cheapest.priceRwf,
    regularPriceRwf: cheapest.regularPriceRwf,
    priceFrom: new Set(available.map((v) => v.priceRwf)).size > 1,
    // The engine keeps this only while the marketplace concierge is on.
    ...(product.seller?.name.trim()
      ? { seller: { name: product.seller.name.trim().slice(0, 120), slug: product.seller.slug?.trim() || null, isFirstParty: product.seller.isFirstParty === true } }
      : {}),
  };
}

export async function searchShelf(query: ShelfQuery): Promise<ProductCard[]> {
  const { items } = await listProducts({
    q: query.query,
    category: query.category,
    minPriceRwf: query.minPriceRwf,
    maxPriceRwf: query.maxPriceRwf,
    availableOnly: true,
    sort: query.query ? "RELEVANCE" : "PRICE_ASC",
    limit: MAX_PRODUCTS * 2,
    // A shop shoppers cannot see has no products here, exactly like a slug nobody has.
    ...(query.shop ? { shop: query.shop } : {}),
  });
  return items.map(productCard).filter((c): c is ProductCard => c !== null).slice(0, MAX_PRODUCTS);
}

// ---------------------------------------------------------------------------------------
// Neza 2.0 concierge reads. Each is called only while the concierge is switched on.

/** Lower case without accents, so "Kimihurura", "kimihurura" and "Kimihurura " are one word. */
function fold(text: string | null | undefined): string {
  return (text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** True when every word the shopper gave is in one of the fields. */
function matches(words: string | undefined, ...fields: (string | null | undefined)[]): boolean {
  const wanted = fold(words).split(" ").filter(Boolean);
  if (!wanted.length) return true;
  const text = ` ${fields.map(fold).join(" ")} `;
  return wanted.every((word) => text.includes(word));
}

function bounded(text: string | null | undefined, max: number): string | null {
  const value = (text ?? "").replace(/\s+/g, " ").trim();
  return value ? value.slice(0, max) : null;
}

/** The shops a shopper may open now (listPublicShops applies isSellerSellable), narrowed by name or area. */
export async function findShops(query: ShopQuery): Promise<ShopCard[]> {
  const shops = await listPublicShops();
  const cards: ShopCard[] = [];
  for (const shop of shops) {
    const name = bounded(shop.name, 120);
    if (!name || !shop.slug || shop.slug.length > 120) continue;
    if (!matches(query.query, shop.name)) continue;
    if (!matches(query.neighborhood, shop.neighborhood)) continue;
    cards.push({
      slug: shop.slug,
      name,
      href: `/shops/${encodeURIComponent(shop.slug)}`,
      isFirstParty: shop.isFirstParty,
      neighborhood: bounded(shop.neighborhood, 120),
      openNow: shop.openNow,
      nextOpenLabel: shop.openNow ? null : bounded(shop.nextOpenLabel, 120),
      productCount: shop.productCount,
    });
    if (cards.length === MAX_SHOPS) break;
  }
  return cards;
}

/**
 * The live bundles a shopper can buy now. liveBundles keeps only bundles whose every product
 * is public; the bundle's own shop is checked again here with isSellerSellable, so a bundle of
 * a paused, hidden, suspended or unapproved shop is never offered.
 */
export async function findBundles(query: BundleQuery): Promise<BundleCard[]> {
  const settings = await currentSettings();
  const live = await liveBundles(db(), null, now(), settings);
  if (!live.length) return [];
  const [scope, owners] = await Promise.all([
    stockScope(),
    db().bundle.findMany({
      where: { id: { in: live.map((b) => b.id) } },
      select: {
        id: true,
        seller: { select: { slug: true, name: true, type: true, status: true, isActive: true, isPaused: true, visibleToShoppers: true } },
      },
    }),
  ]);
  const sellerOf = new Map(owners.map((row) => [row.id, row.seller]));
  const cards: BundleCard[] = [];
  for (const bundle of live) {
    const seller = sellerOf.get(bundle.id);
    if (!seller || !isSellerSellable(seller, scope)) continue;
    const firstParty = seller.type === "FIRST_PARTY";
    const slug = seller.slug?.trim() || null;
    const name = bounded(bundle.name, 120);
    if (!name || bundle.productIds.length < 2 || bundle.percentOff < 1 || bundle.percentOff > 90) continue;
    if (query.shop && slug !== query.shop) continue;
    if (!matches(query.query, bundle.name, seller.name)) continue;
    cards.push({
      id: bundle.id,
      name,
      percentOff: bundle.percentOff,
      productCount: bundle.productIds.length,
      href: !firstParty && slug ? `/shops/${encodeURIComponent(slug)}` : "/shop",
      shopName: firstParty ? null : bounded(seller.name, 120),
      shopSlug: firstParty ? null : slug,
      endsAt: bundle.endsAt ? bundle.endsAt.toISOString() : null,
    });
    if (cards.length === MAX_BUNDLES) break;
  }
  return cards;
}

// Other names shoppers use for the six reviewed Kigali reference points (src/lib/kigali-zones.ts,
// DR-050). An area outside this list gets no fee: Neza never prices a place from a guessed point.
const AREA_ALIASES: Record<string, KigaliZoneId> = {
  kicukiro: "kicukiro",
  "silverback mall": "kicukiro",
  remera: "remera",
  gishushu: "remera",
  amahoro: "remera",
  kimihurura: "kimihurura",
  nyarutarama: "nyarutarama",
  kacyiru: "kacyiru",
  cbd: "cbd",
  "kigali cbd": "cbd",
  "city centre": "cbd",
  "city center": "cbd",
  "centre ville": "cbd",
  town: "cbd",
  kiyovu: "cbd",
};

function zoneFor(area: string | undefined) {
  const id = AREA_ALIASES[fold(area)];
  return id ? (KIGALI_ZONES.find((zone) => zone.id === id) ?? null) : null;
}

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const MAX_DELIVERY_SHOPS = 4;

/**
 * A delivery estimate from the published Kigali rules, or null when the cut-off setting cannot
 * be read. It never promises more than checkout would:
 *
 * - Window (DR-175): BeautyBOX's own goods follow the published promise. A bag with a marketplace
 *   shop's goods is same-day only before the cut-off and while that shop is open; when the shop is
 *   not named, or there are several, their hours are unknown and the answer is the next morning.
 * - Fee: only for a BeautyBOX-only bag, from the straight-line band between Silverback Mall and a
 *   reviewed area point or the distance the shopper gave. A marketplace bag is priced from its
 *   farthest shop, which is not known here, so its fee is left out for checkout to confirm.
 * - Extra pickups (DR-174 item 3): the shopper pays one delivery fee and BeautyBOX absorbs the
 *   further pickups, so each further shop adds 0. extraStopFeeAbsorbed false shows what the
 *   setting would charge if that decision changed; nothing in the live shop passes it.
 */
export async function estimateDelivery(
  query: DeliveryQuery,
  locale: Locale,
  options: { extraStopFeeAbsorbed?: boolean } = {},
): Promise<DeliveryEstimateCard | null> {
  const settings = await currentSettings();
  const cutoffKigali = settings.sameDayCutoffKigali;
  if (typeof cutoffKigali !== "string" || !CLOCK.test(cutoffKigali)) return null;
  const copy = conciergeCopy(locale);
  const marketplace = settings.marketplaceEnabled === true;

  // With the marketplace closed every bag is BeautyBOX's own, whatever the model sent.
  const wanted = Number.isInteger(query.shopCount) ? query.shopCount : 1;
  const shopCount = marketplace ? Math.min(Math.max(wanted, 1), MAX_DELIVERY_SHOPS) : 1;
  let hasThirdParty = marketplace && (query.hasThirdParty === true || shopCount > 1);
  let shopHours: (WeeklyHours | null)[] = [];
  if (marketplace && query.shop) {
    const shop = (await listPublicShops()).find((s) => s.slug === query.shop) ?? null;
    if (!shop?.isFirstParty) {
      hasThirdParty = true;
      // One named shop a shopper can see: its real hours decide. Several shops, or a slug that is
      // not a shop shoppers can see (answered exactly like a slug nobody has): hours unknown.
      shopHours = shop && shopCount === 1 ? [shop.hours] : [null];
    }
  }
  if (hasThirdParty && shopHours.length === 0) shopHours = [null];

  const estimate = estimateDeliveryWindow({ settings, hasThirdPartyShop: hasThirdParty, shopHours, at: now() });
  const label = estimate.window === "NEXT_MORNING" ? copy.nextMorning : bounded(estimate.label, 300);

  let bandLabel: string | null = null;
  let feeRwf: number | null = null;
  if (!hasThirdParty) {
    const zone = zoneFor(query.area);
    const distanceKm =
      typeof query.distanceKm === "number" && Number.isFinite(query.distanceKm) && query.distanceKm >= 0
        ? query.distanceKm
        : zone
          ? haversineMetres(DISPATCH_POINT, zone.point) / 1000
          : null;
    const banded = distanceKm === null ? null : bandForDistanceKm(distanceKm);
    if (banded) {
      // Beyond the last band staff set the fee by hand: the band is named, no fee is given.
      bandLabel = banded.band.staffReview ? copy.overMaxBand : banded.band.label;
      feeRwf = banded.band.staffReview ? null : banded.feeRwf;
    }
  }

  const rate = Number(settings.extraStopDeliveryRwf);
  const extraStopFeeRwf =
    shopCount > 1 ? (options.extraStopFeeAbsorbed === false && Number.isSafeInteger(rate) && rate >= 0 ? rate : 0) : null;

  return { window: estimate.window, cutoffKigali, label, bandLabel, feeRwf, extraStopFeeRwf, shopCount, href: "/help/delivery-returns" };
}

export async function handleChat(
  input: ChatInput,
  sessionHash: string,
  profileId: string | null,
  options: { marketplaceConcierge?: boolean } = {},
): Promise<ChatResult> {
  const profile = nezaProfile(profileId);
  const concierge = options.marketplaceConcierge === true;
  let facts: Promise<KnowledgeFacts> | null = null;
  const liveFacts = () => (facts ??= liveKnowledgeFacts(input.locale));
  let knowledge: Promise<{ text: string; corpus: string }> | null = null;

  // Counters are written while the turn runs and awaited before it returns, so a counter is
  // never still in flight when the reply reaches the shopper.
  const counting: Promise<void>[] = [];
  const count = (metric: Metric) => {
    counting.push(
      (async () => {
        let topic: string | undefined;
        if (metric.topic !== undefined && metricTopicSchema.safeParse(metric.topic).success) {
          // A topic is counted only when it is one of the shop's own category slugs, so nothing
          // a shopper or the model typed can become a counter row.
          const live = (await liveFacts().catch(() => null))?.categories ?? [];
          if (live.some((category) => category.slug === metric.topic)) topic = metric.topic;
        }
        await recordMetric({ locale: metric.locale, event: metric.event, ...(topic ? { topic } : {}) });
      })().catch(() => undefined),
    );
  };

  try {
    return await runChat(input, {
      model: profile ? chatModelFor(profile.id) : null,
      disclosureVersion: profile?.disclosureVersion ?? null,
      knowledge: () =>
        (knowledge ??= liveFacts().then((live) => {
          const items = buildKnowledge(live);
          return { text: chatKnowledgeText(items), corpus: items.map((i) => `${i.title}\n${i.text}`).join("\n") };
        })),
      search: (query) => searchShelf(query),
      marketplaceConcierge: concierge,
      ...(concierge
        ? {
            shops: (query: ShopQuery) => findShops(query),
            bundles: (query: BundleQuery) => findBundles(query),
            delivery: (query: DeliveryQuery) => estimateDelivery(query, input.locale),
            count,
          }
        : {}),
      reserve: async () => {
        if (!profile) return { ok: false, code: "BUDGET_UNAVAILABLE" };
        const hold = await reserve({ sessionHash, turnId: input.turnId, locale: input.locale }, profile.id);
        return hold.ok ? { ok: true, id: hold.reservationId } : { ok: false, code: hold.code };
      },
      settle: (id, usage) => settle(id, usage),
      system: (text, locale) => systemPrompt(text, locale, { concierge }),
      fixed: nezaFixedWording(input.locale),
      report: (event, fields) => logEvent(event.endsWith("failed") ? "error" : "warn", event, fields),
    });
  } finally {
    await Promise.allSettled(counting);
  }
}
