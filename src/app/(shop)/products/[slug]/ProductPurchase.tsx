"use client";

import { useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, ChevronRight, Loader2, Minus, Plus } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { VariantDialog } from "@/components/commerce/VariantDialog";
import { Money } from "@/components/ui/Money";
import { OfferTag, WasPrice } from "@/components/commerce/WasPrice";
import { Notice } from "@/components/ui/Notice";
import { useMobile } from "@/components/pwa/context";
import { checkConnection } from "@/pwa/payment";
import { useCart } from "@/components/cart/CartProvider";
import { api, ApiError } from "@/lib/api-client";
import { rectFromElement } from "@/lib/bag-drop";
import { productImage } from "@/lib/product-imagery";
import type { Checkout } from "@/lib/types";
import { useEarlyTyping } from "@/lib/use-early-typing";
import { runViewTransition } from "@/lib/view-transition";
import { format, messages } from "@/messages";
import type { PublicProduct, PublicVariant } from "@/modules/catalog/catalog";
import { formatRwf } from "@/modules/shared/money";
import styles from "./product.module.css";

const MAX_QUANTITY = 99;

export function variantLabel(attributes: Record<string, string>): string {
  return Object.values(attributes).join(" / ") || "Standard";
}

export function isShadeProduct(product: {
  optionLabel: PublicProduct["optionLabel"];
  variants: readonly Pick<PublicVariant, "attributes">[];
}): boolean {
  if (product.optionLabel?.toLowerCase() === "shade") return true;
  if (product.optionLabel) return false;
  return product.variants.some((v) =>
    Object.keys(v.attributes).some((k) => k.toLowerCase() === "shade"),
  );
}

export function swatchToneFor(label: string): string {
  const lower = label.toLowerCase();
  if (
    /berry|cherry|vamp|plum|burgundy|wine|royal|ruby|crimson|vermillion|amethyst|mauve|99j/.test(
      lower,
    )
  )
    return "berry";
  if (/coral|peach|salmon|apricot|rust/.test(lower)) return "coral";
  if (/rose|rosy|pink|peony|strawberry|cherish|angel|sweet/.test(lower))
    return "rose";
  if (/honey|gold|blonde|banana|warm|amber|613|27/.test(lower)) return "honey";
  if (/espresso|black|jet|noir|onyx|dark|1b/.test(lower)) return "espresso";
  if (
    /mocha|brown|brownie|coco|cocoa|chocolate|truffle|toffee|marron|caramel|taupe|auburn|deep tan|sculpt/.test(
      lower,
    )
  )
    return "mocha";
  return "nude";
}

export function ProductPrice({
  product,
  variantId,
}: {
  product: PublicProduct;
  variantId: string | null;
}) {
  const variant = product.variants.find((v) => v.id === variantId) ?? null;
  const activePriceRwf =
    variant?.priceRwf ?? Math.min(...product.variants.map((v) => v.priceRwf));
  const regularPriceRwf =
    variant?.regularPriceRwf ??
    (variant
      ? null
      : product.offer
        ? Math.min(
            ...product.variants.map((v) => v.regularPriceRwf ?? v.priceRwf),
          )
        : null);
  const savingsRwf =
    regularPriceRwf && regularPriceRwf > activePriceRwf
      ? regularPriceRwf - activePriceRwf
      : 0;
  return (
    <div className={styles.priceSummary}>
      <div className={styles.priceBlock}>
        <div className={styles.priceMain}>
          {product.offer ? (
            <OfferTag percent={product.offer.percentOff} />
          ) : null}
          {!variant &&
          new Set(product.variants.map((v) => v.priceRwf)).size > 1 ? (
            <span className="label-text">From </span>
          ) : null}
          <span className={styles.price}>
            <Money amount={activePriceRwf} />
          </span>
          {regularPriceRwf ? <WasPrice amount={regularPriceRwf} /> : null}
          {savingsRwf > 0 ? (
            <span className={styles.saveBadge}>
              Save {formatRwf(savingsRwf)}
            </span>
          ) : null}
        </div>
        <span className={styles.momoMeta}>MTN MoMo · Airtel Money</span>
      </div>
      {product.offer ? (
        <p className="label-text">
          {product.offer.campaign}: {product.offer.percentOff}% off until{" "}
          {new Intl.DateTimeFormat("en-GB", {
            timeZone: "Africa/Kigali",
            day: "numeric",
            month: "long",
            hour: "2-digit",
            minute: "2-digit",
          }).format(new Date(product.offer.endsAt))}
          .
        </p>
      ) : null}
    </div>
  );
}

/**
 * Variant + quantity + add + express buy-now + WhatsApp share (U03/U03V, DR-087, DR-088).
 * Add and Buy Now stay disabled with an explanation until a valid option is chosen;
 * unavailable options stay visible and disabled; the server decides availability and
 * price on every write.
 */
export function ProductPurchase({
  product,
  variantId: controlledVariantId,
  onVariantChange,
  requireOptionChoice = false,
}: {
  product: PublicProduct;
  variantId?: string | null;
  onVariantChange?: (id: string) => void;
  requireOptionChoice?: boolean;
}) {
  const router = useRouter();
  const { config, lang } = useMobile();
  const {
    cart,
    addToCart,
    buyNow,
    refresh: refreshCart,
    announce,
  } = useCart();
  const single = product.variants.length === 1 && !requireOptionChoice;
  const [internalVariantId, setInternalVariantId] = useState<string | null>(
    single ? product.variants[0]!.id : null,
  );
  const variantId =
    controlledVariantId !== undefined ? controlledVariantId : internalVariantId;

  const [quantityText, setQuantityText] = useState("1");
  const [busy, setBusy] = useState(false);
  const [expressBusy, setExpressBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<{
    variantId: string;
    quantity: number;
  } | null>(null);

  const changeQuantity = (e: React.ChangeEvent<HTMLInputElement>) => {
    setQuantityText(e.target.value.trim());
    setError(null);
  };
  const quantityField = useEarlyTyping<HTMLInputElement>(quantityText, changeQuantity);
  const [expressRecovery, setExpressRecovery] = useState(false);
  const submittingRef = useRef(false);
  const groupId = useId();
  const [choosing, setChoosing] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const isShade = isShadeProduct(product);

  const variant = useMemo(
    () => product.variants.find((v) => v.id === variantId) ?? null,
    [product.variants, variantId],
  );
  const quantity = /^\d+$/.test(quantityText) ? Number(quantityText) : NaN;
  const quantityValid =
    Number.isInteger(quantity) && quantity >= 1 && quantity <= MAX_QUANTITY;
  const inCart =
    cart?.lines.find((l) => l.variantId === variantId)?.quantity ?? 0;
  // Once Undo or another edit changes the line, the old success notice is stale.
  if (added && (added.variantId !== variantId || added.quantity !== inCart)) {
    setAdded(null);
  }
  const missingChoice = !variant;

  const activePriceRwf =
    variant?.priceRwf ?? Math.min(...product.variants.map((v) => v.priceRwf));
  function selectVariant(id: string) {
    const chosen = product.variants.find((v) => v.id === id);
    runViewTransition(() => {
      setInternalVariantId(id);
      onVariantChange?.(id);
      setAdded(null);
      setExpressRecovery(false);
      setError(null);
    });
    if (chosen) {
      const label = variantLabel(chosen.attributes);
      announce(
        format(
          isShade
            ? messages.product.selectedShade
            : messages.product.selectedOption,
          { shade: label, option: label },
        ),
      );
    }
  }

  function stepQuantity(next: number) {
    setQuantityText(String(next));
    setError(null);
    announce(`${messages.product.quantity}: ${next}`);
  }

  async function add(triggerEl: Element) {
    if (!variant || !quantityValid || submittingRef.current) return;
    setAdded(null);
    if (inCart + quantity > MAX_QUANTITY) {
      setError(
        `You can have up to ${MAX_QUANTITY} of this item in your cart (${inCart} already added).`,
      );
      return;
    }
    const originEl = document.querySelector('[data-pdp-photo="true"]');
    const originRect = rectFromElement(originEl);
    const photoUrl = variant.imageUrl ?? productImage(product)?.url ?? null;
    submittingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const detail = variantLabel(variant.attributes);
      const tones: Record<string,string> = {rose:"#b9475a",berry:"#6b2238",coral:"#cb5444",nude:"#9f6b58",honey:"#9e6b24",mocha:"#6e4129",espresso:"#3d2218"};
      const result = await addToCart({ triggerEl, lines:[{ variantId:variant.id,item:{title:product.title,imageUrl:photoUrl,quantity,originEl,originRect,detail,swatchHex:isShade ? tones[swatchToneFor(detail)] : null}}]});
      if(result.failed.length) throw result.error;
      setAdded({ variantId: variant.id, quantity: result.added[0]!.quantity });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : messages.product.addFailed);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  }

  // DR-099: Buy Now checks out only this option at the chosen quantity. The server sets
  // the cart's other items aside and returns them after payment or on request.
  async function buyNowExpress() {
    if (!variant || !quantityValid || submittingRef.current) return;
    submittingRef.current = true;
    setExpressBusy(true);
    setAdded(null);
    setError(null);
    let itemAdded = false;
    try {
      await checkConnection(config, lang);
      const updated = await buyNow(variant.id, quantity);
      itemAdded = true;
      const needsCartReview =
        updated.paymentPending ||
        !updated.canCheckout ||
        updated.lines.some((line) => line.issues.length > 0);
      if (needsCartReview) {
        runViewTransition(() => {
          router.push("/cart");
        });
        return;
      }
      await checkConnection(config, lang, updated.id);
      await api<Checkout>("/checkouts", {
        method: "POST",
        body: { cartId: updated.id, expectedCartVersion: updated.version },
      });
      announce("Opening checkout");
      runViewTransition(() => {
        router.push("/checkout");
      });
    } catch (e) {
      if (itemAdded) {
        setExpressRecovery(true);
        setError(
          "Your item is ready in your cart, but checkout couldn’t open. Review your cart to continue.",
        );
      } else {
        setError(
          e instanceof ApiError ? e.message : messages.product.addFailed,
        );
      }
      await refreshCart();
      setExpressBusy(false);
      submittingRef.current = false;
      return;
    }
    submittingRef.current = false;
    setExpressBusy(false);
  }

  function shareOnWhatsApp() {
    const optionSuffix =
      !single && variant ? ` (${variantLabel(variant.attributes)})` : "";
    const url =
      typeof window !== "undefined"
        ? window.location.href
        : `/products/${product.slug}`;
    const text = `${product.title}${optionSuffix} — ${formatRwf(activePriceRwf)} on BeautyBOX Kigali: ${url}`;
    const shareUrl = `https://wa.me/?text=${encodeURIComponent(text)}`;
    if (typeof window !== "undefined") {
      window.open(shareUrl, "_blank", "noopener,noreferrer");
      announce(`Opened WhatsApp share for ${product.title}`);
    }
  }

  return (
    <div id="pdp-buy-box" className={styles.purchaseStack}>
      {!single ? (
        <div className={styles.optionSection}>
          <div className={styles.optionHeader}>
            <h2 className={styles.optionHeading}>
              {isShade
                ? messages.product.chooseShadeHeading
                : messages.product.chooseOptionHeading}
            </h2>
            {inCart > 0 ? (
              <span className={styles.inCartBadge}>
                <Check size={14} aria-hidden="true" />
                <span>{inCart} in cart</span>
              </span>
            ) : null}
          </div>

          <p className="label-text muted">
            {variant
              ? format(
                  isShade
                    ? messages.product.selectedShade
                    : messages.product.selectedOption,
                  {
                    shade: variantLabel(variant.attributes),
                    option: variantLabel(variant.attributes),
                  },
                )
              : isShade
                ? messages.product.noShadeSelected
                : messages.product.noOptionSelected}
          </p>

          <div
            className={styles.quickSwatches}
            role="group"
            aria-label={
              isShade ? "Quick shade choices" : "Quick option choices"
            }
          >
            {product.variants.map((v) => {
              const label = variantLabel(v.attributes);
              const checked = variantId === v.id;
              const tone = swatchToneFor(label);
              return (
                <button
                  key={v.id}
                  type="button"
                  className={
                    styles.swatchChip +
                    (checked ? " " + styles.swatchChipActive : "") +
                    (!v.isAvailable ? " " + styles.swatchChipUnavailable : "")
                  }
                  aria-pressed={checked}
                  aria-label={
                    (isShade ? "Select shade " : "Select option ") +
                    label +
                    (!v.isAvailable ? ", unavailable" : "")
                  }
                  disabled={!v.isAvailable || busy || expressBusy}
                  onClick={() => selectVariant(v.id)}
                >
                  {isShade ? (
                    <span
                      className={styles.swatchCircle}
                      data-swatch={tone}
                      aria-hidden="true"
                    >
                      {checked ? (
                        <Check
                          size={14}
                          strokeWidth={3}
                          className={styles.swatchCheck}
                        />
                      ) : null}
                    </span>
                  ) : checked ? (
                    <Check size={15} strokeWidth={2.5} aria-hidden="true" />
                  ) : null}
                  <span>{label}</span>
                  {!v.isAvailable ? (
                    <span className={styles.unavailableSuffix}>(Out)</span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <button
            ref={trigger}
            type="button"
            data-purchase-choice
            className={styles.chooseButton}
            aria-haspopup="dialog"
            aria-expanded={choosing}
            onClick={() => setChoosing(true)}
          >
            <span>
              {variant
                ? "Change " + (isShade ? "shade" : "option")
                : "Choose your " + (isShade ? "shade" : "option")}
            </span>
            <ChevronRight size={18} aria-hidden="true" />
          </button>

          {choosing ? (
            <VariantDialog
              product={product}
              currentVariantId={variantId}
              returnFocusRef={trigger}
              onClose={() => setChoosing(false)}
              onConfirm={(id) => selectVariant(id)}
            />
          ) : null}
        </div>
      ) : null}

      {variant ? (
        <p className={styles.status}>
          <Check size={16} aria-hidden="true" /> {messages.product.inStock}
        </p>
      ) : null}

      <div className={styles.primaryFastZone}>
        <div className={styles.buyRow}>
          <div className={styles.quantityBox}>
            <label htmlFor={`${groupId}-qty`} className={styles.qtyLabel}>
              {messages.product.quantity}
            </label>
            <div className={styles.quantity}>
              <button
                type="button"
                aria-label={messages.product.decrease}
                disabled={
                  !quantityValid || quantity <= 1 || busy || expressBusy
                }
                onClick={() => stepQuantity(quantity - 1)}
              >
                <Minus size={18} aria-hidden="true" />
              </button>
              <input
                ref={quantityField}
                id={`${groupId}-qty`}
                inputMode="numeric"
                pattern="[0-9]*"
                value={quantityText}
                disabled={busy || expressBusy}
                onChange={changeQuantity}
                aria-invalid={!quantityValid || undefined}
                aria-describedby={
                  !quantityValid ? `${groupId}-qty-error` : undefined
                }
              />
              <button
                type="button"
                aria-label={messages.product.increase}
                disabled={
                  !quantityValid ||
                  quantity >= MAX_QUANTITY ||
                  busy ||
                  expressBusy
                }
                onClick={() => stepQuantity(quantity + 1)}
              >
                <Plus size={18} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className={styles.addCtaWrap}>
            <Button
              full
              data-purchase-add
              onClick={(event) => void add(event.currentTarget)}
              busy={busy}
              busyLabel={messages.product.adding}
              disabled={missingChoice || !quantityValid || expressBusy}
              aria-describedby={missingChoice ? `${groupId}-why` : undefined}
            >
              {messages.product.addToCart}
            </Button>
          </div>
        </div>

        {!quantityValid ? (
          <p
            id={`${groupId}-qty-error`}
            role="alert"
            className="label-text u-danger u-w-500"
          >
            Choose a whole number between 1 and 99.
          </p>
        ) : null}

        {missingChoice ? (
          <p id={`${groupId}-why`} className="label-text muted">
            {isShade
              ? messages.product.variantMissing
              : messages.product.optionMissing}
          </p>
        ) : null}

        <div className={styles.expressRow}>
          {expressRecovery ? (
            <ButtonLink href="/cart" full>
              Review cart and continue
            </ButtonLink>
          ) : (
            <button
              type="button"
              className={styles.expressButton}
              disabled={missingChoice || !quantityValid || busy || expressBusy}
              aria-busy={expressBusy || undefined}
              aria-describedby={missingChoice ? `${groupId}-why` : undefined}
              onClick={() => void buyNowExpress()}
            >
              {expressBusy ? (
                <>
                  <Loader2
                    size={18}
                    className={styles.spinner}
                    aria-hidden="true"
                  />
                  <span>Opening checkout…</span>
                </>
              ) : (
                <span>Buy Now</span>
              )}
            </button>
          )}

          <button
            type="button"
            className={styles.whatsappButton}
            aria-label="Share on WhatsApp"
            title="Share on WhatsApp"
            onClick={shareOnWhatsApp}
          >
            <svg
              aria-hidden="true"
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
              <path d="M8.8 8.5c.2-.3.5-.4.8-.4h.5l1 2-1 .8c.5 1.1 1.3 1.9 2.4 2.4l.8-1 2 1v.5c0 .3-.1.6-.4.8-.5.4-1.2.5-1.8.3-2.5-.8-4.4-2.7-5.2-5.2-.2-.5-.1-1.2.3-1.7Z" />
            </svg>
          </button>
        </div>

        {cart && cart.lines.some((l) => l.variantId !== variantId) &&
        !expressRecovery ? (
          <p className="label-text muted">
            Buy Now checks out this item only. Your other cart items are kept
            for later.
          </p>
        ) : null}
      </div>

      {error ? <Notice tone="danger" title={error} role="alert" /> : null}
      {added ? (
        <Notice
          tone="info"
          title={messages.product.added}
          role="status"
          actions={
            <div className={styles.added}>
              <ButtonLink href="/cart">{messages.product.viewCart}</ButtonLink>
              <ButtonLink href="/shop" variant="secondary">
                {messages.product.continueShopping}
              </ButtonLink>
            </div>
          }
        />
      ) : null}
    </div>
  );
}
