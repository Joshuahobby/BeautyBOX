"use client";

import { forwardRef } from "react";
import { PaymentNote } from "@/components/account/PaymentNote";
import { Money } from "@/components/ui/Money";
import { CartProductImage } from "@/components/cart/CartProductImage";
import { BundleNote } from "@/components/commerce/BundleNote";
import { Truck } from "lucide-react";
import {
  coversExtraPickups,
  EXTRA_PICKUPS_COVERED,
  marketplaceBag,
  pickupLegLabel,
  pickupLegs,
  soldBy,
} from "@/components/shop/marketplace";
import type { Cart, Checkout } from "@/lib/types";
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
  // M3b-2: only a bag with a marketplace shop's goods names who sells each line.
  const multiShop = marketplaceBag(cart) !== null;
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
              {multiShop && soldBy(l.seller) ? (
                <span className={styles.summaryItemMeta}>
                  Sold by {soldBy(l.seller)?.name}
                </span>
              ) : null}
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
        <PaymentNote />
      </p>
    </aside>
  );
}

/**
 * The pickups behind one delivery fee (M3b-2, DR-190). Shown only when the rider collects from
 * two or more shops: the shopper pays the single fee above it, never a fee per shop.
 */
export function PickupLegs({
  checkout,
}: {
  checkout: Pick<Checkout, "deliveryLegs" | "extraStopFeeAbsorbedRwf">;
}) {
  const legs = pickupLegs(checkout);
  if (legs.length === 0) return null;
  return (
    <div className={styles.legs}>
      <p className={styles.legsTitle}>
        One delivery fee, {legs.length} shop pickups
      </p>
      <ul className={styles.legList}>
        {legs.map((leg, index) => (
          <li key={`${leg.sellerName}-${index}`}>{pickupLegLabel(leg)}</li>
        ))}
      </ul>
      {coversExtraPickups(checkout) ? (
        <p className={styles.legsCovered}>
          <Truck size={16} strokeWidth={2} aria-hidden="true" />
          <span>
            {EXTRA_PICKUPS_COVERED}
            {checkout.extraStopFeeAbsorbedRwf > 0 ? (
              <>
                {" "}
                (<Money amount={checkout.extraStopFeeAbsorbedRwf} />)
              </>
            ) : null}
          </span>
        </p>
      ) : null}
    </div>
  );
}
