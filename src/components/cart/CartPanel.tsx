"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { Trash2 } from "lucide-react";
import { PaymentNote } from "@/components/account/PaymentNote";
import { useMobile } from "@/components/pwa/context";
import { checkConnection } from "@/pwa/payment";
import { useCart } from "@/components/cart/CartProvider";
import { ClearCartButton } from "@/components/cart/ClearCartButton";
import { SavedItems } from "@/components/shop/MarketplaceContext";
import { bagBlocksCheckout, cutoffBanner, groupLinesByShop, marketplaceBag, shopStatusText } from "@/components/shop/marketplace";
import { CartProductImage } from "@/components/cart/CartProductImage";
import { stockLimitMessage } from "@/components/cart/stock-limit";
import { trapFocus } from "@/components/layout/HeaderClient";
import { api, ApiError } from "@/lib/api-client";
import type { Cart, CartLine, Checkout } from "@/lib/types";
import { formatRwf } from "@/modules/shared/money";
import { messages } from "@/messages";
import styles from "./CartPanel.module.css";

function detailOf(line: CartLine) {
  const variant = Object.entries(line.attributes)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => (k === "shade" ? "Shade: " + v : v))
    .join(", ");
  // On offer (DR-073): say so, with the regular price.
  const offer = line.regularUnitPriceRwf
    ? ` (offer, was ${formatRwf(line.regularUnitPriceRwf)})`
    : "";
  // In a bundle (DR-075): the saving already taken off this line's total.
  const bundle =
    line.bundleSavingRwf > 0
      ? ` · bundle saving ${formatRwf(line.bundleSavingRwf)}`
      : "";
  return (
    (variant ? variant + " · " : "") +
    formatRwf(line.unitPriceRwf) +
    offer +
    bundle
  );
}

/** Side cart in the marketplace design (DR-067, DR-070): the server cart with quantity
 * steppers, totals before delivery and "Go to checkout". Anything that needs attention
 * (unavailable lines, stock, special delivery, a pending payment) sends the shopper to the
 * full /cart page, which keeps every recovery path. Promo codes are not available yet.
 *
 * M3b-2 (DR-190): a bag with a marketplace shop's goods lists its lines under each shop and
 * shows the Kigali cutoff; saving a shop for later and the bag limits are on /cart. Every other
 * bag, including every bag while the marketplace is off, is the Phase 1 panel as before. */
export function CartPanel({ onClose }: { onClose: () => void }) {
  const { cart, status, pending, setLine, removeLine, refresh, announce } = useCart();
  const router = useRouter();
  const { config, lang, t } = useMobile();
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [busyLine, setBusyLine] = useState<string | null>(null);
  const [continuing, setContinuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codeMsg, setCodeMsg] = useState<string | null>(null);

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
      if (
        event.key === "Escape" &&
        !document.querySelector('[role="alertdialog"]')
      )
        closeRef.current();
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
      const next = quantity === 0
        ? await removeLine(line.variantId)
        : await setLine(line.variantId, quantity);
      announce(`Subtotal: ${formatRwf(next.subtotalRwf)}`);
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
      await checkConnection(config, lang, current.id);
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
  // M3b-2: null for every bag without a marketplace shop's goods.
  const bag = marketplaceBag(cart);
  const cutoff = cutoffBanner(bag);
  const needsAttention =
    !!cart &&
    (cart.paymentPending ||
      !cart.canCheckout ||
      bagBlocksCheckout(bag) ||
      cart.lines.some((l) => l.issues.length > 0));

  const renderLine = (line: CartLine) => {
    if (!cart) return null;
                const blocked =
                  cart.paymentPending || line.issues.includes("UNAVAILABLE");
                const limitMessage = !blocked && !pending ? stockLimitMessage(line.quantity, line.availableQuantity) : null;
                return (
                  <li key={line.variantId} className={styles.line}>
                    <span className={styles.thumb}>
                      <CartProductImage line={line} />
                    </span>
                    <div className={styles.lineBody}>
                      <div className={styles.lineHead}>
                        {line.productSlug ? (
                          <Link
                            href={`/products/${line.productSlug}`}
                            onClick={onClose}
                            className={styles.lineTitle}
                          >
                            {line.title}
                          </Link>
                        ) : (
                          <span className={styles.lineTitle}>{line.title}</span>
                        )}
                        <span className={styles.lineTotal + " tabular"}>
                          {formatRwf(line.lineTotalRwf)}
                        </span>
                      </div>
                      <span className={styles.lineDetail}>
                        {detailOf(line)}
                      </span>
                      {line.issues.length ? (
                        <span className={styles.lineIssue}>
                          {messages.store.cartAttention}
                        </span>
                      ) : null}
                      <div className={styles.lineFoot}>
                        <div
                          className={styles.qty}
                          role="group"
                          aria-label={`Quantity of ${line.title}`}
                        >
                          <button
                            type="button"
                            aria-label={
                              line.quantity <= 1
                                ? `Decrease quantity of ${line.title}`
                                : `Remove one ${line.title}`
                            }
                            disabled={busyLine !== null || blocked}
                            onClick={() => void change(line, line.quantity - 1)}
                          >
                            −
                          </button>
                          <span aria-live="polite" className="tabular">
                            {line.quantity}
                          </span>
                          <button
                            type="button"
                            aria-label={`Add one more ${line.title}`}
                            disabled={
                              busyLine !== null ||
                              blocked ||
                              line.quantity >=
                                Math.min(99, line.availableQuantity)
                            }
                            onClick={() => void change(line, line.quantity + 1)}
                          >
                            +
                          </button>
                        </div>
                        <button
                          type="button"
                          className={styles.remove}
                          aria-label={`Remove ${line.title} from cart`}
                          disabled={busyLine !== null || cart.paymentPending}
                          onClick={() => void change(line, 0)}
                        >
                          <Trash2 size={15} aria-hidden="true" />
                          <span>Remove</span>
                        </button>
                      </div>
                      {limitMessage ? <p className={styles.lineIssue} role="status">{limitMessage}</p> : null}
                    </div>
                  </li>
                );
  };

  const content = (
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
          <h2 id={titleId}>{count ? `Your cart (${count})` : "Your cart"}</h2>
          <button
            type="button"
            className={styles.close}
            onClick={onClose}
            aria-label="Close cart"
          >
            ✕
          </button>
        </div>
        {status === "loading" ? (
          <div className={styles.empty}>
            <p>{messages.catalog.loading}</p>
          </div>
        ) : status === "error" ? (
          <div className={styles.empty} role="alert">
            <p className={styles.emptyTitle}>We couldn’t load your cart</p>
            <p>Check your connection and try again.</p>
            <button
              type="button"
              className={styles.primary}
              onClick={() => void refresh()}
            >
              Try again
            </button>
          </div>
        ) : !cart || cart.lines.length === 0 ? (
          <div className={styles.empty}>
            <p className={styles.emptyTitle}>Your cart is empty</p>
            <p>Everything on the shelf is in our Kigali shop, ready to pack.</p>
            <Link
              href="/#mk-shelf"
              onClick={onClose}
              className={styles.primary}
            >
              Start shopping
            </Link>
            <SavedItems />
          </div>
        ) : (
          <>
            <div className={styles.saved}>
              {pending ? (
                <p role="status" lang={lang}>
                  {t(
                    "Estimated prices. Reconnect to check stock and totals.",
                    "Prix estimés. Reconnectez-vous pour vérifier les stocks et le total.",
                  )}
                </p>
              ) : null}
              {cutoff ? <p role="status">{cutoff}</p> : null}
              <SavedItems />
            </div>
            {bag ? (
              <div className={styles.shops}>
                {groupLinesByShop(cart.lines).map((group) => (
                  <section key={group.key} className={styles.shop} aria-label={group.name}>
                    <p className={styles.shopHead}>
                      <strong>{group.name}</strong>
                      {group.status ? <span>{shopStatusText(group.status)}</span> : null}
                    </p>
                    <ul className={styles.lines + " " + styles.shopLines} aria-label={`Items from ${group.name}`}>
                      {group.lines.map(renderLine)}
                    </ul>
                  </section>
                ))}
              </div>
            ) : (
              <ul className={styles.lines} aria-label="Your cart">
                {cart.lines.map(renderLine)}
              </ul>
            )}
            <div className={styles.summary}>
              <form
                className={styles.code}
                onSubmit={(event) => {
                  event.preventDefault();
                  setCodeMsg("Promo codes are not available yet.");
                }}
              >
                <label htmlFor={titleId + "-code"} className="visually-hidden">
                  Promo code
                </label>
                <input
                  id={titleId + "-code"}
                  type="text"
                  autoComplete="off"
                  placeholder="Promo code"
                />
                <button type="submit">Apply</button>
              </form>
              <p role="status" className={styles.codeMsg}>
                {codeMsg ??
                  "One code per order. Codes don’t apply to items already on offer."}
              </p>
              <div className={styles.row}>
                <span>Subtotal</span>
                <span className="tabular">{formatRwf(cart.subtotalRwf)}</span>
              </div>
              <div className={styles.rowTotal}>
                <span>Total before delivery</span>
                <strong className="tabular">
                  {formatRwf(cart.subtotalRwf)}
                </strong>
              </div>
              <div className={styles.delivery}>
                <span>Delivery</span>
                <span>Shown before you pay, once you drop your pin</span>
              </div>
              {error ? (
                <p role="alert" className={styles.error}>
                  {error}
                </p>
              ) : null}
              <div className={styles.clearCartWrapper}>
                <ClearCartButton
                  disabled={
                    cart.paymentPending || busyLine !== null || continuing
                  }
                />
              </div>

              {needsAttention ? (
                <>
                  <p className={styles.lineIssue}>
                    {messages.store.cartAttention}
                  </p>
                  <Link
                    href="/cart"
                    onClick={onClose}
                    className={styles.primary}
                  >
                    Review your cart
                  </Link>
                </>
              ) : (
                <button
                  type="button"
                  className={styles.primary}
                  aria-busy={continuing || undefined}
                  disabled={continuing || busyLine !== null}
                  onClick={() => void checkout(cart)}
                >
                  Go to checkout
                </button>
              )}
              <p className={styles.payNote}>
                <PaymentNote />
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(content, document.body)
    : content;
}
