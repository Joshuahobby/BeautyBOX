import "server-only";
import { chatModelFor } from "@/adapters/neza/hosted";
import { listCategories, listProducts, type PublicProduct } from "@/modules/catalog/catalog";
import { currentSettings } from "@/modules/settings/settings";
import { nezaFixedWording } from "@/content/neza/messages";
import { messages } from "@/messages";
import { db } from "@/server/db";
import { serverEnv } from "@/server/env";
import { logEvent } from "@/server/log";
import { nezaProfile, reserve, settle } from "./budget";
import { MAX_PRODUCTS, runChat, type ChatInput, type ChatResult, type ProductCard, type ShelfQuery } from "./chat";
import { buildKnowledge, chatKnowledgeText, type KnowledgeFacts } from "./knowledge";
import { systemPrompt } from "./prompt";

// Wires Neza's chat engine (chat.ts) to the live shop: the AI model of the profile staff
// selected, the public shelf, the shop's published information and the spending ledger.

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
export async function liveKnowledgeFacts(): Promise<KnowledgeFacts> {
  const settings = await currentSettings().catch(() => null);
  const contact = settings?.supportContact;
  const support =
    contact && typeof contact === "object" && !Array.isArray(contact)
      ? (contact as { phone?: string; email?: string; hours?: string })
      : null;
  const [methods, location, categories] = await Promise.all([
    import("@/modules/payments/methods").then((m) => m.enabledPaymentMethods()).catch(() => null),
    settings
      ? db().dispatchLocation.findUnique({ where: { id: settings.activeLocationId }, select: { hours: true } }).catch(() => null)
      : null,
    listCategories().catch(() => []),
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
    categories: categories.map((c) => ({ title: c.title, slug: c.slug })),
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
  });
  return items.map(productCard).filter((c): c is ProductCard => c !== null).slice(0, MAX_PRODUCTS);
}

export async function handleChat(
  input: ChatInput,
  sessionHash: string,
  profileId: string | null,
): Promise<ChatResult> {
  const profile = nezaProfile(profileId);
  let knowledge: Promise<{ text: string; corpus: string }> | null = null;
  return runChat(input, {
    model: profile ? chatModelFor(profile.id) : null,
    disclosureVersion: profile?.disclosureVersion ?? null,
    knowledge: () =>
      (knowledge ??= liveKnowledgeFacts().then((facts) => {
        const items = buildKnowledge(facts);
        return { text: chatKnowledgeText(items), corpus: items.map((i) => `${i.title}\n${i.text}`).join("\n") };
      })),
    search: (query) => searchShelf(query),
    reserve: async () => {
      if (!profile) return { ok: false, code: "BUDGET_UNAVAILABLE" };
      const hold = await reserve({ sessionHash, turnId: input.turnId, locale: input.locale }, profile.id);
      return hold.ok ? { ok: true, id: hold.reservationId } : { ok: false, code: hold.code };
    },
    settle: (id, usage) => settle(id, usage),
    system: systemPrompt,
    fixed: nezaFixedWording(input.locale),
    report: (event, fields) => logEvent(event.endsWith("failed") ? "error" : "warn", event, fields),
  });
}
