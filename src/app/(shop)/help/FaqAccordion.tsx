"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { currentFaqs, type FaqCategory as FaqTopic } from "@/content/help-faq";

type FaqCategory = FaqTopic | "all";
import { runViewTransition } from "@/lib/view-transition";
import styles from "./help.module.css";


const CATEGORIES: { id: FaqCategory; label: string }[] = [
  { id: "all", label: "All questions" },
  { id: "ordering", label: "Ordering & payment" },
  { id: "delivery", label: "Kigali delivery" },
  { id: "tracking", label: "Tracking & returns" },
];

export function FaqAccordion({
  deliveryPromise = null,
  accounts = false,
}: {
  deliveryPromise?: string | null;
  /** While shopper accounts are on, one question explains them. */
  accounts?: boolean;
}) {
  const faqs = currentFaqs(deliveryPromise, accounts);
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
