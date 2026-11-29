"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Minus, Plus, X } from "lucide-react";
import { useCart } from "@/components/cart/CartProvider";
import { CartProductImage } from "@/components/cart/CartProductImage";
import { trapFocus } from "@/components/layout/HeaderClient";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { api, ApiError } from "@/lib/api-client";
import type { Cart, CartLine, Checkout } from "@/lib/types";
import { format, messages } from "@/messages";
import styles from "./CartPanel.module.css";

function variantText(attributes: Record<string, string>) {
  return Object.values(attributes).filter(Boolean).join(" · ");
}

/** Side cart (DR-067). A quick view of the server cart with quantity steppers. Anything
 * that needs attention (unavailable lines, stock, special delivery, a pending payment)
 * sends the shopper to the full /cart page, which keeps every recovery path. */
export function CartPanel({ onClose }: { onClose: () => void }) {
  const { cart, status, setLine, refresh } = useCart();
  const router = useRouter();
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [busyLine, setBusyLine] = useState<string | null>(null);
  const [continuing, setContinuing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    panel.current?.querySelector<HTMLElement>("button")?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // Escape closes the panel even when focus has left it (a stepper button is
    // disabled while its change is saved).
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  async function change(line: CartLine, quantity: number) {
    setBusyLine(line.variantId);
    setError(null);
    try {
      await setLine(line.variantId, quantity);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : messages.errors.generic);
    } finally {
      setBusyLine(null);
    }
  }

  async function checkout(current: Cart) {
    setContinuing(true);
    setError(null);
    try {
      await api<Checkout>("/checkouts", {
        method: "POST",
        body: { cartId: current.id, expectedCartVersion: current.version },
      });
      onClose();
      router.push("/checkout");
    } catch (e) {
      setError(e instanceof ApiError ? e.message : messages.errors.generic);
      await refresh();
      setContinuing(false);
    }
  }

  const count = cart?.lines.reduce((n, l) => n + l.quantity, 0) ?? 0;
  const needsAttention =
    !!cart &&
    (cart.paymentPending ||
      !cart.canCheckout ||
      cart.lines.some((l) => l.issues.length > 0));

  return (
    <div className={styles.root}>
      <div className={styles.scrim} aria-hidden="true" onClick={onClose} />
      <div
        ref={panel}
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => {
          if (event.key !== "Escape") trapFocus(event, panel.current, onClose);
        }}
      >
        <div className={styles.head}>
          <h2 id={titleId}>
            {messages.cart.heading}
            {count ? ` (${count})` : ""}
          </h2>
          <button
            type="button"
            className={styles.close}
            onClick={onClose}
            aria-label={messages.store.closeCart}
          >
            <X size={22} aria-hidden="true" />
          </button>
        </div>
        {status === "loading" ? (
          <p className={styles.empty}>{messages.catalog.loading}</p>
        ) : !cart || cart.lines.length === 0 ? (
          <div className={styles.empty}>
            <p>{messages.cart.empty}</p>
            <ButtonLink href="/shop" onClick={onClose}>
              {messages.cart.shopProducts}
            </ButtonLink>
          </div>
        ) : (
          <>
            <ul className={styles.lines} aria-label={messages.cart.heading}>
              {cart.lines.map((line) => {
                const busy = busyLine === line.variantId;
                const variant = variantText(line.attributes);
                const blocked =
                  cart.paymentPending || line.issues.includes("UNAVAILABLE");
                return (
                  <li key={line.variantId} className={styles.line}>
                    <CartProductImage line={line} />
                    <div className={styles.lineBody}>
                      <Link
                        href={`/products/${line.productSlug}`}
                        onClick={onClose}
                        className={styles.lineTitle}
                      >
                        {line.title}
                      </Link>
                      <p className={styles.lineDetail}>
                        {variant ? variant + " · " : ""}
                        <Money amount={line.unitPriceRwf} />
                      </p>
                      {line.issues.length ? (
                        <p className={styles.lineIssue}>
                          {messages.store.cartAttention}
                        </p>
                      ) : null}
                      <div className={styles.lineFoot}>
                        <div
                          className={styles.qty}
                          role="group"
                          aria-label={`${messages.product.quantity}: ${line.title}`}
                        >
                          <button
                            type="button"
                            aria-label={
                              line.quantity <= 1
                                ? format(messages.cart.removeLabel, {
                                    title: line.title,
                                  })
                                : messages.product.decrease
                            }
                            disabled={busy || blocked}
                            onClick={() =>
                              void change(line, line.quantity - 1)
                            }
                          >
                            <Minus size={16} aria-hidden="true" />
                          </button>
                          <span aria-live="polite" className="tabular">
                            {line.quantity}
                          </span>
                          <button
                            type="button"
                            aria-label={messages.product.increase}
                            disabled={
                              busy ||
                              blocked ||
                              line.quantity >=
                                Math.min(99, line.availableQuantity)
                            }
                            onClick={() =>
                              void change(line, line.quantity + 1)
                            }
                          >
                            <Plus size={16} aria-hidden="true" />
                          </button>
                        </div>
                        <strong className="tabular">
                          <Money amount={line.lineTotalRwf} />
                        </strong>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className={styles.summary}>
              <div className={styles.row}>
                <span>{messages.cart.subtotal}</span>
                <Money amount={cart.subtotalRwf} />
              </div>
              <div className={`${styles.row} ${styles.total}`}>
                <span>{messages.store.totalBeforeDelivery}</span>
                <Money amount={cart.subtotalRwf} />
              </div>
              <div className={styles.delivery}>
                <span>{messages.store.deliveryRow}</span>
                <span>{messages.store.deliveryRowNote}</span>
              </div>
              {error ? (
                <p role="alert" className={styles.error}>
                  {error}
                </p>
              ) : null}
              {needsAttention ? (
                <>
                  <p className={styles.lineIssue}>
                    {messages.store.cartAttention}
                  </p>
                  <ButtonLink href="/cart" full onClick={onClose}>
                    {messages.store.reviewCart}
                  </ButtonLink>
                </>
              ) : (
                <>
                  <Button
                    full
                    busy={continuing}
                    busyLabel={messages.store.goToCheckout}
                    onClick={() => void checkout(cart)}
                  >
                    {messages.store.goToCheckout}
                  </Button>
                  <Link href="/cart" onClick={onClose} className={styles.viewCart}>
                    {messages.store.viewCart}
                  </Link>
                </>
              )}
              <p className={styles.payNote}>{messages.store.paymentNote}</p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
