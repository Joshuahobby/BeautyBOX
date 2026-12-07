"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { promiseSentence } from "@/lib/delivery-promise";
import { runViewTransition } from "@/lib/view-transition";
import styles from "./help.module.css";

type FaqCategory = "all" | "ordering" | "delivery" | "tracking";

type FaqItem = {
  id: string;
  category: Exclude<FaqCategory, "all">;
  question: string;
  answer: string;
  ctaHref?: string;
  ctaLabel?: string;
};

// The delivery time comes only from Staff → Settings (`deliveryPromise`, DR-058);
// without it the answer makes no speed promise.
function deliveryTimeAnswer(promise: string | null) {
  return (
    "Orders are packed and dispatched from our shop at Silverback Mall, Kicukiro, once payment is confirmed." +
    (promise ? ` ${promise}` : "") +
    " Your order page updates from Paid and Preparing to Dispatched and Delivered."
  );
}

const FAQS: FaqItem[] = [
  {
    id: "place-order",
    category: "ordering",
    question: "How do I place an order?",
    answer:
      "Browse the catalogue, pick your shade or option when a product offers choices, add items to your cart, confirm your Kigali delivery pin to see the exact fee, and approve payment on your phone with MTN MoMo or Airtel Money. No account is needed.",
    ctaHref: "/shop",
    ctaLabel: "Browse products",
  },
  {
    id: "delivery-time",
    category: "delivery",
    question: "How long does delivery take in Kigali?",
    answer: deliveryTimeAnswer(null),
  },
  {
    id: "delivery-fees",
    category: "delivery",
    question: "What are the delivery fees?",
    answer:
      "Straight-line distance bands from Silverback Mall start at RWF 1,500 (0–2 km), RWF 2,000 (2–4 km), RWF 2,500 (4–6 km), RWF 3,000 (6–8 km), RWF 3,500 (8–12 km), and RWF 4,500 (12–20 km) within Kigali. Your exact fee and total are always shown at checkout before you pay.",
    ctaHref: "/help/delivery-returns",
    ctaLabel: "Delivery & returns policy",
  },
  {
    id: "track-order",
    category: "tracking",
    question: "How do I track my order?",
    answer:
      "After payment is verified, your order page opens right away. If you gave an e-mail address at checkout, a private tracking link is also sent there. You can open Track order with your BB-XXXX-XXXX order number and phone number to view live status on this browser, or get a fresh private link by e-mail if an address is on file. Without an e-mail address, keep your order number and use the browser you ordered from, or contact us and our team will help.",
    ctaHref: "/order-access",
    ctaLabel: "Track an order",
  },
  {
    id: "payment-security",
    category: "ordering",
    question: "Is Mobile Money payment secure?",
    answer:
      "Yes. You approve the MTN MoMo or Airtel Money payment prompt directly on your handset, and BeautyBOX confirms payment only from the provider’s verified status. BeautyBOX staff and riders will never ask for your Mobile Money PIN.",
  },
  {
    id: "returns-cancellations",
    category: "tracking",
    question: "Can I cancel an order or return a product?",
    answer:
      "Before handover to a rider, you can submit a cancellation request from your private order page. Unused, unopened products in original sealed packaging can be returned within 7 days of delivery (excluding unsealed hygiene items); defective goods keep full remedies.",
    ctaHref: "/help/delivery-returns",
    ctaLabel: "Read returns details",
  },
  {
    id: "outside-kigali",
    category: "delivery",
    question: "Do you deliver outside Kigali?",
    answer:
      "Not yet. Phase 1 delivery covers the City of Kigali only. Nationwide courier delivery outside Kigali is planned for a later phase.",
  },
  {
    id: "authentic-stock",
    category: "ordering",
    question: "Are products in stock and authentic?",
    answer:
      "Yes. Published items represent counted stock held at our Kigali shop or under verified supplier arrangements, checked before packing so your basket arrives in one delivery.",
  },
];

const CATEGORIES: { id: FaqCategory; label: string }[] = [
  { id: "all", label: "All questions" },
  { id: "ordering", label: "Ordering & payment" },
  { id: "delivery", label: "Kigali delivery" },
  { id: "tracking", label: "Tracking & returns" },
];

export function FaqAccordion({
  deliveryPromise = null,
}: {
  deliveryPromise?: string | null;
}) {
  const promise = promiseSentence(deliveryPromise);
  const faqs = promise
    ? FAQS.map((item) =>
        item.id === "delivery-time"
          ? { ...item, answer: deliveryTimeAnswer(promise) }
          : item,
      )
    : FAQS;
  const baseId = useId();
  const [category, setCategory] = useState<FaqCategory>("all");
  const [openIds, setOpenIds] = useState<Record<string, boolean>>({
    "place-order": true,
  });
  const [announcement, setAnnouncement] = useState("");

  const filtered =
    category === "all"
      ? faqs
      : faqs.filter((item) => item.category === category);

  function selectCategory(next: FaqCategory, label: string) {
    const count =
      next === "all"
        ? faqs.length
        : faqs.filter((item) => item.category === next).length;
    runViewTransition(() => {
      setCategory(next);
    });
    setAnnouncement(`${label}: showing ${count} questions.`);
  }

  function toggleItem(id: string) {
    runViewTransition(() => {
      setOpenIds((prev) => ({ ...prev, [id]: !prev[id] }));
    });
  }

  return (
    <section
      className={styles.faqSheet}
      aria-labelledby={`${baseId}-faq-heading`}
    >
      <div className={styles.faqSheetHead}>
        <h2 id={`${baseId}-faq-heading`} className={styles.sheetTitle}>
          Frequently asked questions
        </h2>
        <div
          className={styles.faqFilters}
          role="group"
          aria-label="Filter questions by topic"
        >
          {CATEGORIES.map((cat) => {
            const active = category === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                aria-pressed={active}
                className={
                  styles.faqFilterChip +
                  (active ? " " + styles.faqFilterChipActive : "")
                }
                onClick={() => selectCategory(cat.id, cat.label)}
              >
                {cat.label}
              </button>
            );
          })}
        </div>
      </div>

      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>

      <div className={styles.faqList}>
        {filtered.map((faq) => {
          const isOpen = Boolean(openIds[faq.id]);
          const btnId = `${baseId}-q-${faq.id}`;
          const panelId = `${baseId}-a-${faq.id}`;
          return (
            <div key={faq.id} className={styles.faqItem}>
              <h3 className={styles.faqHeading}>
                <button
                  id={btnId}
                  type="button"
                  className={styles.faqQuestion}
                  aria-expanded={isOpen}
                  aria-controls={panelId}
                  onClick={() => toggleItem(faq.id)}
                >
                  <span>{faq.question}</span>
                  <ChevronDown
                    size={18}
                    aria-hidden="true"
                    className={
                      styles.faqChevron +
                      (isOpen ? " " + styles.faqChevronOpen : "")
                    }
                  />
                </button>
              </h3>
              <div
                id={panelId}
                role="region"
                aria-labelledby={btnId}
                hidden={!isOpen}
                className={styles.faqAnswer}
              >
                <p>{faq.answer}</p>
                {faq.ctaHref && faq.ctaLabel ? (
                  <Link href={faq.ctaHref} className={styles.faqCtaLink}>
                    <span>{faq.ctaLabel}</span>
                    <ChevronRight size={15} aria-hidden="true" />
                  </Link>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
