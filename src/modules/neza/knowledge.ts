import { beautybox, helpTopics } from "@/content/beautybox";
import { faqsWithPromise } from "@/content/help-faq";
import { POLICIES, policyFor, type PolicyTopic } from "@/content/policies";

/**
 * Neza's shop knowledge (DR-113): what the public storefront shows a shopper right now,
 * and nothing else. Neza may write an answer only from these items, and every answer
 * must cite at least one of them; the server then checks the answer against them
 * (`checkWritten` in written.ts).
 *
 * Included: About, the Help page's FAQs and help topics, the support contact as Help
 * shows it, live settings the storefront displays (delivery promise, payment methods,
 * dispatch hours), the policy pages when they are published, and the entries staff published
 * in Staff -> Neza knowledge for the conversation's language. Never included: stock
 * counts, costs, suppliers' terms, staff, orders, shoppers or anything from Staff.
 *
 * Pure and free of server imports, so the server, the unit tests and the evaluation
 * script build the same knowledge from the same facts.
 */

export type KnowledgeItem = {
  /** Stable reference the model cites, such as "faq:delivery-fees". */
  id: string;
  title: string;
  text: string;
  /** Storefront page the shopper can open for the full wording. */
  href: string;
  label: string;
};

export type KnowledgeFacts = {
  deliveryPromise: string | null;
  /** As the Help page shows it; null when no contact is configured. */
  support: { phone?: string; email?: string; hours?: string } | null;
  /** Display names of the payment methods currently offered; null when unknown. */
  paymentMethods: readonly string[] | null;
  /** Opening hours of the active dispatch location, as staff typed them. */
  dispatchHours: string | null;
  /** False in production until the policies are approved: the pages are then not published. */
  policiesPublished: boolean;
  /** True while shopper accounts are on: the privacy policy then also explains them, as its page does. */
  shopperAccounts?: boolean;
  /** The same for return requests and for reviews (Phase 2 M4b). */
  returnRequests?: boolean;
  reviews?: boolean;
  /** Published shop categories with products, as the navigation shows them. */
  categories?: readonly { title: string; slug: string }[];
  /**
   * Phase 2 M3c: the entries staff published in Staff -> Neza knowledge for the language of this
   * conversation. Only PUBLISHED entries of that language may be passed in; a draft, an archived
   * entry or one in the other language never is.
   */
  staffEntries?: readonly StaffKnowledgeEntry[];
};

export type StaffKnowledgeEntry = {
  slug: string;
  topic: string;
  title: string;
  body: string;
  ctaHref: string | null;
  ctaLabel: string | null;
};

/** Staff entries add at most this many characters to what the model reads on every message. */
export const MAX_STAFF_KNOWLEDGE_CHARS = 12_000;

const MAX_FACT = 240;

function clean(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text && text.length <= MAX_FACT ? text : null;
}

/**
 * A staff entry's text as the model reads it: its lines kept, spaces tidied. Null when it carries
 * an angle bracket or a hidden character. The staff routes already refuse both; this is the second
 * check, because the text becomes part of what a reply is checked against.
 */
function staffText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string" || /[<>]|[\p{Cf}\p{Zl}\p{Zp}]/u.test(value.normalize("NFKC"))) return null;
  const text = value
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  return text && text.length <= maxLength ? text : null;
}

/**
 * A link inside this site, as the staff routes and the database require of an entry's button. A
 * backslash is refused as well: browsers read "/\evil.com" as "//evil.com", another site.
 */
const INTERNAL_HREF = /^\/(?!\/)[^\s\\]{0,199}$/;

function slug(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function buildKnowledge(facts: KnowledgeFacts): KnowledgeItem[] {
  const items: KnowledgeItem[] = [];

  items.push({
    id: "about",
    title: beautybox.aboutTitle,
    text: [
      beautybox.headline,
      beautybox.intro,
      `${beautybox.locationHeading}: ${beautybox.location}. ${beautybox.locationBody}`,
      ...beautybox.principles.map((p) => `${p.heading}: ${p.body}`),
    ].join("\n"),
    href: "/about",
    label: "About BeautyBOX",
  });

  const categories = (facts.categories ?? [])
    .map((c) => ({ title: clean(c.title), slug: /^[a-z0-9-]{1,60}$/.test(c.slug) ? c.slug : null }))
    .filter((c): c is { title: string; slug: string } => c.title !== null && c.slug !== null);
  if (categories.length) {
    items.push({
      id: "categories",
      title: "Shop categories",
      text: `Categories in the shop now (name and category slug for searching): ${categories.map((c) => `${c.title} (${c.slug})`).join(", ")}.`,
      href: "/shop",
      label: "Shop all",
    });
  }

  const phone = clean(facts.support?.phone);
  const email = clean(facts.support?.email);
  const hours = clean(facts.support?.hours);
  if (phone || email) {
    items.push({
      id: "contact",
      title: "Contact BeautyBOX support",
      text: [
        phone ? `Support by WhatsApp and phone: ${phone}${hours ? `, ${hours}` : ""}.` : null,
        email ? `Support by e-mail: ${email}.` : null,
        "Never share a wallet PIN with anyone, including BeautyBOX staff and riders.",
      ]
        .filter(Boolean)
        .join("\n"),
      href: "/help#contact",
      label: "Help: contact support",
    });
  }

  for (const faq of faqsWithPromise(facts.deliveryPromise)) {
    items.push({
      id: `faq:${faq.id}`,
      title: faq.question,
      text: faq.answer,
      href: faq.ctaHref ?? "/help",
      label: faq.ctaLabel ?? "Help & FAQ",
    });
  }

  for (const topic of helpTopics) {
    items.push({
      id: `help:${topic.id}`,
      title: topic.title,
      text: topic.paragraphs.join("\n"),
      href: `/help#${topic.id}`,
      label: `Help: ${topic.title}`,
    });
  }

  const methods = (facts.paymentMethods ?? []).map(clean).filter((m): m is string => m !== null);
  if (methods.length) {
    items.push({
      id: "live:payment-methods",
      title: "Payment methods available now",
      text: `Payment methods offered at checkout right now: ${methods.join(", ")}.`,
      href: "/help#payment-help",
      label: "Help: Payment or refund",
    });
  }

  const promise = clean(facts.deliveryPromise);
  if (promise) {
    items.push({
      id: "live:delivery-promise",
      title: "Delivery time",
      text: `The shop's current delivery promise: ${promise}`,
      href: "/help#delivery-help",
      label: "Help: Delivery or address change",
    });
  }

  const dispatch = clean(facts.dispatchHours);
  if (dispatch) {
    items.push({
      id: "live:dispatch-hours",
      title: "When orders leave the shop",
      text: `Orders are dispatched from the shop during these hours: ${dispatch}.`,
      href: "/help/delivery-returns",
      label: "Delivery & returns",
    });
  }

  if (facts.policiesPublished) {
    for (const topic of Object.keys(POLICIES) as PolicyTopic[]) {
      const policy = policyFor(topic, { accounts: facts.shopperAccounts, returnRequests: facts.returnRequests, reviews: facts.reviews })!;
      for (const section of policy.sections) {
        items.push({
          id: `policy:${topic}:${slug(section.heading)}`,
          title: `${policy.title}: ${section.heading}`,
          text: section.paragraphs.join("\n"),
          href: `/help/${topic}`,
          label: policy.title,
        });
      }
    }
  }

  let staffChars = 0;
  for (const entry of facts.staffEntries ?? []) {
    const title = staffText(entry.title, 140)?.replace(/\n/g, " ") ?? null;
    const body = staffText(entry.body, 2000);
    if (!title || !body || !/^[a-z0-9-]{1,80}$/.test(entry.slug) || !/^[A-Z_]{1,30}$/.test(entry.topic)) continue;
    staffChars += title.length + body.length;
    if (staffChars > MAX_STAFF_KNOWLEDGE_CHARS) break;
    // The button is kept only as a pair, and only to a page on this site.
    const label = staffText(entry.ctaLabel, 80);
    const cta = entry.ctaHref && INTERNAL_HREF.test(entry.ctaHref) && label ? { href: entry.ctaHref, label } : null;
    items.push({
      id: `staff:${entry.topic.toLowerCase().replace(/_/g, "-")}:${entry.slug}`,
      title,
      text: body,
      href: cta?.href ?? "/help",
      label: cta?.label ?? "Help & FAQ",
    });
  }

  return items;
}

/** The knowledge as the model reads it: one block per item, introduced by its id. */
export function knowledgeText(items: readonly KnowledgeItem[]): string {
  return items.map((item) => `[${item.id}] ${item.title}\n${item.text}`).join("\n\n");
}

/** The knowledge as Neza's chat reads it (DR-114): titled sections, no reference ids. */
export function chatKnowledgeText(items: readonly KnowledgeItem[]): string {
  return items.map((item) => `## ${item.title}\n${item.text}`).join("\n\n");
}
