"use client";

import { forwardRef } from "react";
import { Money } from "@/components/ui/Money";
import { CartProductImage } from "@/components/cart/CartProductImage";
import { BundleNote } from "@/components/commerce/BundleNote";
import type { Cart } from "@/lib/types";
import { messages } from "@/messages";
import styles from "./checkout.module.css";

export type StepKey = "details" | "delivery" | "payment";
const ORDER: StepKey[] = ["details", "delivery", "payment"];

export function StepProgress({ current }: { current: StepKey }) {
  const index = ORDER.indexOf(current);
  return (
    <nav aria-label={messages.checkout.steps.label}>
      <ol className={styles.steps}>
        {ORDER.map((step, i) => {
          const state = i < index ? "done" : i === index ? "current" : "next";
          return (
            <li
              key={step}
              className={`${styles.step} ${state === "done" ? styles.stepDone : ""} ${state === "current" ? styles.stepCurrent : ""}`}
              aria-current={state === "current" ? "step" : undefined}
            >
              <span>
                {i + 1}. {messages.checkout.steps[step]}
                {state === "done" ? (
                  <span className="visually-hidden">
                    {" "}
                    ({messages.checkout.steps.done})
                  </span>
                ) : null}
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export type FieldIssue = { fieldId: string; message: string };

/** Focusable summary after an invalid submit, linking to each field (UX-CONTRACT). */
export const ErrorSummary = forwardRef<
  HTMLDivElement,
  { issues: FieldIssue[] }
>(function ErrorSummary({ issues }, ref) {
  if (issues.length === 0) return null;
  return (
    <div
      ref={ref}
      className={styles.errorSummary}
      tabIndex={-1}
      role="alert"
      aria-labelledby="error-summary-title"
    >
      <p id="error-summary-title" className="u-w-600">
        {messages.checkout.errorSummary}
      </p>
      <ul>
        {issues.map((issue) => (
          <li key={issue.fieldId}>
            <a href={`#${issue.fieldId}`}>{issue.message}</a>
          </li>
        ))}
      </ul>
    </div>
  );
});

export function CheckoutSummary({
  cart,
  deliveryRwf,
}: {
  cart: Cart | null;
  deliveryRwf: number | null;
}) {
  if (!cart) return null;
  const total = deliveryRwf === null ? null : cart.subtotalRwf + deliveryRwf;
  const itemCount = cart.lines.reduce((n, l) => n + l.quantity, 0);
  return (
    <aside className={styles.summary} aria-labelledby="summary-title">
      <div className={styles.summaryHead}>
        <h2 id="summary-title" tabIndex={-1} className="u-body-size u-w-700">
          {messages.checkout.summaryHeading}
        </h2>
        <span className="label-text muted tabular">
          {itemCount} {itemCount === 1 ? "item" : "items"}
        </span>
      </div>

      <ul className={styles.summaryLines}>
        {cart.lines.map((l) => (
          <li key={l.variantId} className={styles.summaryItem}>
            <span className={styles.summaryThumb}>
              <CartProductImage line={l} />
            </span>
            <div className={styles.summaryItemBody}>
              <span className={styles.summaryItemName}>{l.title}</span>
              <span className={styles.summaryItemMeta}>
                {Object.entries(l.attributes)
                  .map(([key, value]) => `${key}: ${value}`)
                  .join(" · ")}
                {Object.keys(l.attributes).length ? " · " : ""}Qty {l.quantity}
              </span>
              {l.bundleSavingRwf > 0 ? (
                <BundleNote amount={l.bundleSavingRwf} names={l.bundleNames} />
              ) : null}
            </div>
            <strong className="tabular">
              <Money amount={l.lineTotalRwf} />
            </strong>
          </li>
        ))}
      </ul>

      <div className={styles.summaryTotals}>
        <div className={styles.row}>
          <span>{messages.checkout.products}</span>
          <span className="tabular">
            <Money amount={cart.subtotalRwf} />
          </span>
        </div>
        <div className={styles.row}>
          <span>{messages.checkout.delivery}</span>
          {deliveryRwf === null ? (
            <span className="muted label-text">
              {messages.cart.deliveryNote}
            </span>
          ) : (
            <span className="tabular">
              <Money amount={deliveryRwf} />
            </span>
          )}
        </div>
        {total !== null ? (
          <div className={`${styles.row} ${styles.totalRow}`}>
            <span>{messages.checkout.total}</span>
            <span className="tabular">
              <Money amount={total} />
            </span>
          </div>
        ) : null}
      </div>

      <p className={styles.summaryPayNote}>
        MTN MoMo or Airtel Money · No account needed
      </p>
    </aside>
  );
}
