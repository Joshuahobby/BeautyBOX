import { beautybox, helpTopics } from "@/content/beautybox";
import { faqsWithPromise } from "@/content/help-faq";
import { POLICIES, type PolicyTopic } from "@/content/policies";

/**
 * Neza's shop knowledge (DR-113): what the public storefront shows a shopper right now,
 * and nothing else. Neza may write an answer only from these items, and every answer
 * must cite at least one of them; the server then checks the answer against them
 * (`checkWritten` in written.ts).
 *
 * Included: About, the Help page's FAQs and help topics, the support contact as Help
 * shows it, live settings the storefront displays (delivery promise, payment methods,
 * dispatch hours) and the policy pages when they are published. Never included: stock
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
  /** Published shop categories with products, as the navigation shows them. */
  categories?: readonly { title: string; slug: string }[];
};

const MAX_FACT = 240;

function clean(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text && text.length <= MAX_FACT ? text : null;
}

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
    for (const [topic, policy] of Object.entries(POLICIES) as [PolicyTopic, (typeof POLICIES)[PolicyTopic]][]) {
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
