"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import { ArrowLeft, Bookmark, MapPin, Minus, Plus, Trash2 } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { WasPrice } from "@/components/commerce/WasPrice";
import { BundleNote } from "@/components/commerce/BundleNote";
import { Notice } from "@/components/ui/Notice";
import { CartProductImage } from "@/components/cart/CartProductImage";
import { stockLimitMessage } from "@/components/cart/stock-limit";
import { CartVariantEditor } from "@/components/cart/CartVariantEditor";
import { useMobile } from "@/components/pwa/context";
import { checkConnection } from "@/pwa/payment";
import { useCart } from "@/components/cart/CartProvider";
import { ClearCartButton } from "@/components/cart/ClearCartButton";
import { useDeliveryPicker } from "@/components/delivery/DeliveryPicker";
import { useAccount } from "@/components/account/AccountProvider";
import { ClosedOrder } from "@/components/account/CheckoutAccount";
import { PaymentNote } from "@/components/account/PaymentNote";
import { ReorderBanner } from "@/components/account/Reorder";
import { SavedItems } from "@/components/shop/MarketplaceContext";
import { ShopStatusPill } from "@/components/shop/ShopBits";
import {
  bagBlocksCheckout,
  bagLimitNotice,
  bagShopNames,
  closedShopNote,
  countLabel,
  cutoffBanner,
  groupLinesByShop,
  isOverShopLimit,
  marketplaceBag,
  shopLimitCopy,
  type ShopGroup,
} from "@/components/shop/marketplace";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import { useDeliveryLocation } from "@/lib/use-delivery-location";
import type { Cart, CartLine, Checkout } from "@/lib/types";
import { runViewTransition } from "@/lib/view-transition";
import { formatRwf } from "@/modules/shared/money";
import { format, messages } from "@/messages";
import styles from "./cart.module.css";

function variantText(attributes: Record<string, string>) {
  const entries = Object.entries(attributes);
  if (entries.length === 0) return null;
  return entries
    .map(([k, v]) =>
      k === "shade" ? format(messages.cart.shade, { shade: v }) : `${k}: ${v}`,
    )
    .join(", ");
}

/**
 * U05 / U05C / DR-087. The server cart is the truth; the UI never truncates a quantity itself.
 *
 * M3b-2 (DR-190): a bag with a marketplace shop's goods lists its lines under each shop, with the
 * shop's opening state, "Save shop for later", the Kigali cutoff banner and the limits of one
 * delivery. Every other bag, including every bag while the marketplace is off and a bag rebuilt
 * offline, is the Phase 1 cart exactly as before.
 */
export function CartView({
  saleFlowClosedReason = null,
}: {
  saleFlowClosedReason?: string | null;
} = {}) {
  const { cart, status, pending, setLine, removeLine, refresh, announce } = useCart();
  const router = useRouter();
  const { config, lang, t } = useMobile();
  const promoInputId = useId();
  const shopHeadingId = useId();
  const locationButtonId = useId();
  const deliveryLocation = useDeliveryLocation();
  const { openPicker, openedBy } = useDeliveryPicker();
  const shopLock = useRef(false);
  const promoInputRef = useRef<HTMLInputElement>(null);
  const checkoutLockRef = useRef(false);

  const [pendingLine, setPendingLine] = useState<string | null>(null);
  const [lineError, setLineError] = useState<{
    variantId: string;
    message: string;
  } | null>(null);
  const [continuing, setContinuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The unfinished payment could not be opened: "closed" when it no longer opens in this browser (DR-200).
  const accountsOn = useAccount().status !== "off";
  const [pendingProblem, setPendingProblem] = useState<string | null>(null);
  // Save shop for later (M3b-2): the shop being saved, what was just saved, and what went wrong.
  const [savingShop, setSavingShop] = useState<string | null>(null);
  const [savedShop, setSavedShop] = useState<string | null>(null);
  const [shopError, setShopError] = useState<{ key: string; message: string } | null>(null);

  // Promo code safe fallback (DR-071): never invent sample codes; link errors to input.
  const [promoCode, setPromoCode] = useState("");
  const [promoError, setPromoError] = useState<string | null>(null);
  const [promoStatus, setPromoStatus] = useState<string | null>(null);

  async function change(line: CartLine, quantity: number) {
    setPendingLine(line.variantId);
    setLineError(null);
    try {
      const next =
        quantity === 0
          ? await removeLine(line.variantId)
          : await setLine(line.variantId, quantity);
      announce(`${messages.cart.subtotal}: ${formatRwf(next.subtotalRwf)}`);
    } catch (e) {
      setLineError({
        variantId: line.variantId,
        message: e instanceof ApiError ? e.message : messages.errors.generic,
      });
    } finally {
      setPendingLine(null);
    }
  }

  async function acceptPrice(line: CartLine, current: Cart) {
    setPendingLine(line.variantId);
    setError(null);
    try {
      const result = await api<{ review?: unknown }>("/cart/sync", {
        method: "POST",
        body: {
          cartId: current.id,
          expectedVersion: current.version,
          variantId: line.variantId,
          quantity: line.quantity,
          seenPrice: line.unitPriceRwf,
        },
      });
      if (result.review)
        setError(
          t(
            "Availability or price changed again. Review this item.",
            "Le prix ou le stock a encore changé. Vérifiez cet article.",
          ),
        );
    } catch (error) {
      setError(
        error instanceof ApiError ? error.message : messages.errors.generic,
      );
    } finally {
      await refresh();
      setPendingLine(null);
    }
  }

  // CC-55: move every line of one shop into this session's saved cart. The server checks the
  // cart version and the shop again; "Move back to cart" in the saved-items notice undoes it.
  async function saveShopForLater(group: ShopGroup, current: Cart) {
    if (!group.saveSlug || shopLock.current) return;
    shopLock.current = true;
    setSavingShop(group.key);
    setShopError(null);
    setSavedShop(null);
    const items = countLabel(group.lines.reduce((sum, line) => sum + line.quantity, 0), "item", "items");
    try {
      await api<Cart>("/cart/save-shop", {
        method: "POST",
        idempotencyKey: newIdempotencyKey(),
        body: { expectedVersion: current.version, sellerSlug: group.saveSlug },
      });
      await refresh();
      const saved = `${group.name} saved for later (${items}).`;
      setSavedShop(saved);
      announce(saved);
    } catch (e) {
      // The cart on screen may be out of date either way: show what the server holds now.
      await refresh();
      setShopError({
        key: group.key,
        message: !(e instanceof ApiError)
          ? messages.errors.generic
          : e.code === "VERSION_CONFLICT" || e.code === "NOT_FOUND"
            ? "Your cart changed, so this shop was not saved. Check your cart and try again."
            : e.message,
      });
    } finally {
      shopLock.current = false;
      setSavingShop(null);
    }
  }

  async function continueToCheckout(current: Cart) {
    if (checkoutLockRef.current) return;
    checkoutLockRef.current = true;
    setContinuing(true);
    setError(null);
    try {
      await checkConnection(config, lang, current.id);
      await api<Checkout>("/checkouts", {
        method: "POST",
        body: { cartId: current.id, expectedCartVersion: current.version },
      });
      runViewTransition(() => {
        router.push("/checkout");
      });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : messages.errors.generic);
      await refresh();
      setContinuing(false);
      checkoutLockRef.current = false;
      return;
    }
    checkoutLockRef.current = false;
  }

  async function openPendingPayment(current: Cart) {
    if (!current.checkoutId) return;
    setPendingProblem(null);
    try {
      const checkout = await api<Checkout>(`/checkouts/${current.checkoutId}`);
      if (checkout.activeAttemptId) {
        runViewTransition(() => {
          router.push(`/payment/${checkout.activeAttemptId}`);
        });
      }
    } catch (e) {
      setPendingProblem(
        accountsOn && e instanceof ApiError && e.status === 404
          ? "closed"
          : e instanceof ApiError
            ? e.message
            : messages.errors.generic,
      );
    }
  }

  function handlePromoSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = promoCode.trim();
    if (!trimmed) {
      setPromoStatus(null);
      setPromoError("Enter a promo code before applying.");
      promoInputRef.current?.focus();
      return;
    }
    setPromoError(null);
    const note =
      "Promo codes are not available yet. Live offers and bundle savings apply automatically.";
    setPromoStatus(note);
    announce(note);
  }

  if (status === "loading" || (!cart && status !== "error")) {
    return (
      <p role="status" className="muted">
        {messages.a11y.loading}
      </p>
    );
  }
  if (status === "error" || !cart) {
    return (
      <Notice
        tone="danger"
        title={messages.errors.generic}
        actions={
          <Button variant="secondary" onClick={() => void refresh()}>
            {messages.catalog.retry}
          </Button>
        }
      />
    );
  }
  if (cart.lines.length === 0) {
    return (
      <div className={styles.emptyState}>
        <h1 id="cart-heading" tabIndex={-1} className={styles.emptyTitle}>{messages.cart.heading}</h1>
        <ReorderBanner />
        <p className={styles.emptyPrimary}>{messages.cart.empty}</p>
        <p className={styles.emptySub}>
          Everything on the shelf is in our Kigali shop, ready to pack.
        </p>
        <ButtonLink href="/shop">{messages.cart.shopProducts}</ButtonLink>
        <SavedItems lead={savedShop} onRestored={() => setSavedShop(null)} />
      </div>
    );
  }

  const itemCount = cart.lines.reduce((sum, line) => sum + line.quantity, 0);
  const totalBundleSavingRwf = cart.lines.reduce(
    (sum, line) => sum + line.bundleSavingRwf,
    0,
  );
  const needsAttention = cart.lines.some((l) =>
    l.issues.some((i) => i !== "PRICE_CHANGED"),
  );

  // M3b-2: null for every bag without a marketplace shop's goods, so nothing below changes then.
  const bag = marketplaceBag(cart);
  const cutoff = cutoffBanner(bag);
  const overShopLimit = isOverShopLimit(bag);
  const shopLimit = bag ? shopLimitCopy(bag) : { title: "", body: "" };
  const bagNotice = bagLimitNotice(bag);
  const bagBlocked = bagBlocksCheckout(bag);
  const shopGroups = bag ? groupLinesByShop(cart.lines) : [];
  // A shop that could not be saved may have left the bag by now: then its message moves up here.
  const orphanShopError =
    shopError && !shopGroups.some((group) => group.key === shopError.key) ? shopError.message : null;

  const renderLine = (line: CartLine) => {
            const busy = pendingLine === line.variantId;
            const variant = variantText(line.attributes);
            const unavailable = line.issues.includes("UNAVAILABLE");
            const insufficient = line.issues.includes("INSUFFICIENT_STOCK");
            const limitMessage = !pending && !cart.paymentPending && !unavailable
              ? stockLimitMessage(line.quantity, line.availableQuantity)
              : null;
            return (
              <li
                key={line.variantId}
                className={styles.line}
                aria-busy={busy || undefined}
              >
                <div className={styles.thumbWrap}>
                  <CartProductImage line={line} />
                </div>
                <div className={styles.lineBody}>
                  <div className={styles.lineTop}>
                    {line.productSlug ? (
                      <Link
                        href={`/products/${line.productSlug}`}
                        className={styles.lineTitle}
                      >
                        {line.title}
                      </Link>
                    ) : (
                      <span className={styles.lineTitle}>{line.title}</span>
                    )}
                    <strong className={styles.lineTotal + " tabular"}>
                      <Money amount={line.lineTotalRwf} />
                    </strong>
                  </div>

                  {variant ? (
                    <div className={styles.variantRow}>
                      <p className="label-text">{variant}</p>
                      <CartVariantEditor
                        line={line}
                        disabled={pendingLine !== null || cart.paymentPending || unavailable}
                      />
                    </div>
                  ) : null}

                  <p className="label-text muted">
                    <Money amount={line.unitPriceRwf} /> each
                    {line.regularUnitPriceRwf ? (
                      <>
                        {" "}
                        <WasPrice amount={line.regularUnitPriceRwf} />
                        {line.offerPercentOff
                          ? ` · ${line.offerPercentOff}% off`
                          : null}
                      </>
                    ) : null}
                  </p>

                  {line.bundleSavingRwf > 0 ? (
                    <p className="label-text">
                      <BundleNote
                        amount={line.bundleSavingRwf}
                        names={line.bundleNames}
                      />
                    </p>
                  ) : null}

                  {line.previousUnitPriceRwf !== null && config.pwaCart ? (
                    <div className="stack-2" lang={lang}>
                      <p className="label-text u-warning">
                        <s>{formatRwf(line.previousUnitPriceRwf)}</s> → {formatRwf(line.unitPriceRwf)}
                      </p>
                      <Button
                        variant="secondary"
                        disabled={pendingLine !== null || cart.paymentPending}
                        onClick={() => void acceptPrice(line, cart)}
                      >
                        {t("Accept new price", "Accepter le nouveau prix")}
                      </Button>
                    </div>
                  ) : line.previousUnitPriceRwf !== null ? (
                    <p className="label-text u-warning">
                      {format(messages.cart.priceChanged, {
                        price: formatRwf(line.unitPriceRwf),
                      })}
                    </p>
                  ) : null}

                  {unavailable ? (
                    <Notice
                      tone="warning"
                      title={format(messages.cart.unavailableLine, {
                        title: variant
                          ? `${line.title} (${variant})`
                          : line.title,
                      })}
                    />
                  ) : null}

                  {insufficient ? (
                    <Notice
                      tone="warning"
                      title={format(messages.cart.insufficientLine, {
                        available: line.availableQuantity,
                      })}
                      actions={
                        <Button
                          variant="secondary"
                          busy={busy}
                          onClick={() =>
                            void change(line, line.availableQuantity)
                          }
                          disabled={pendingLine !== null || cart.paymentPending}
                        >
                          {format(messages.cart.useAvailable, {
                            available: line.availableQuantity,
                          })}
                        </Button>
                      }
                    />
                  ) : null}

                  {line.issues.includes("SPECIAL_PARCEL") ? (
                    <Notice
                      tone="warning"
                      title={messages.cart.specialParcelLine}
                    />
                  ) : null}

                  <div className={styles.lineControls}>
                    {!unavailable ? (
                      <div
                        className={styles.qty}
                        role="group"
                        aria-label={`${messages.product.quantity}: ${line.title}`}
                      >
                        <button
                          type="button"
                          aria-label={messages.product.decrease}
                          disabled={
                            pendingLine !== null || cart.paymentPending || line.quantity <= 1
                          }
                          onClick={() => void change(line, line.quantity - 1)}
                        >
                          <Minus size={16} aria-hidden="true" />
                        </button>
                        <span className={styles.qtyValue} aria-live="polite">
                          {line.quantity}
                        </span>
                        <button
                          type="button"
                          aria-label={messages.product.increase}
                          disabled={
                            pendingLine !== null ||
                            cart.paymentPending ||
                            line.quantity >=
                              Math.min(99, line.availableQuantity)
                          }
                          onClick={() => void change(line, line.quantity + 1)}
                        >
                          <Plus size={16} aria-hidden="true" />
                        </button>
                      </div>
                    ) : null}

                    <Button
                      variant="quiet"
                      onClick={() => void change(line, 0)}
                      disabled={pendingLine !== null || cart.paymentPending}
                      aria-label={format(messages.cart.removeLabel, {
                        title: line.title,
                      })}
                    >
                      <Trash2 size={16} aria-hidden="true" />{" "}
                      {messages.cart.remove}
                    </Button>

                    {busy ? (
                      <span className={styles.pending}>
                        {messages.cart.updating}
                      </span>
                    ) : null}
                  </div>

                  {limitMessage ? <p role="status" className="label-text">{limitMessage}</p> : null}

                  {lineError?.variantId === line.variantId ? (
                    <p role="alert" className="label-text u-danger u-w-500">
                      {lineError.message}
                    </p>
                  ) : null}
                </div>
              </li>
            );
  };

  return (
    <div className="stack-5">
      <div className={styles.cartHeaderBanner}>
        <div className={styles.cartHeadMain}>
          <h1 id="cart-heading" tabIndex={-1} className={styles.cartHeading}>
            {needsAttention
              ? messages.cart.attentionHeading
              : messages.cart.heading}{" "}
            <span className="tabular">({itemCount})</span>
          </h1>
          <p className={styles.cartSubtitle}>
            {itemCount} {itemCount === 1 ? "item" : "items"} ·{" "}
            <span className="tabular">{formatRwf(cart.subtotalRwf)}</span>{" "}
            {pending ? (
              <span lang={lang}>
                {t("estimated before sync and delivery", "estimation avant synchronisation et livraison")}
              </span>
            ) : "subtotal before Kigali delivery"}
          </p>
        </div>
        <Link href="/shop" className={styles.continueLink}>
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Continue shopping</span>
        </Link>
      </div>

      {cart.paymentPending ? (
        <Notice
          tone="warning"
          title={messages.payment.unresolvedTitle}
          actions={
            <Button
              variant="secondary"
              onClick={() => void openPendingPayment(cart)}
            >
              {messages.payment.checkStatus}
            </Button>
          }
        >
          <p>{messages.cart.paymentPending}</p>
        </Notice>
      ) : null}
      {pendingProblem === "closed" ? (
        <ClosedOrder />
      ) : pendingProblem ? (
        <Notice tone="danger" title={pendingProblem} role="alert" />
      ) : null}

      <ReorderBanner />

      <SavedItems lead={savedShop} onRestored={() => setSavedShop(null)} />

      {orphanShopError ? <Notice tone="danger" title={orphanShopError} role="alert" /> : null}

      {bag ? (
        <div className={styles.bagNotices}>
          {cutoff ? (
            <Notice tone="info" title={cutoff}>
              <p>Shops have finished handing over orders for today. Order now and a BeautyBOX rider brings everything tomorrow morning.</p>
            </Notice>
          ) : null}
          {overShopLimit ? (
            <Notice tone="warning" title={shopLimit.title}>
              <p>{shopLimit.body}</p>
              <p>Shops in your bag now: {bagShopNames(cart.lines).join(", ")}.</p>
            </Notice>
          ) : null}
          {bagNotice ? (
            <Notice tone={bagNotice.blocking ? "warning" : "info"} title={bagNotice.title}>
              <p>{bagNotice.body}</p>
            </Notice>
          ) : null}
        </div>
      ) : null}

      {cart.canCheckout && !cart.paymentPending && itemCount > 1 ? (
        <a href="#cart-summary" className={styles.summaryJump}>Review total and check out</a>
      ) : null}
      {saleFlowClosedReason ? (
        <Notice tone="warning" title={saleFlowClosedReason} role="status" />
      ) : null}
      <div className={styles.layout}>
        {bag ? (
          <div className={styles.shopGroups}>
            {shopGroups.map((group, index) => {
              const headingId = `${shopHeadingId}-${index}`;
              const note = closedShopNote(group, bag);
              return (
                <section key={group.key} className={styles.shopGroup} aria-labelledby={headingId}>
                  <div className={styles.shopHead}>
                    <div className={styles.shopHeadMain}>
                      <h2 id={headingId} className={styles.shopName}>
                        {group.href ? <Link href={group.href}>{group.name}</Link> : group.name}
                      </h2>
                      {group.status ? <ShopStatusPill status={group.status} /> : null}
                    </div>
                    {group.saveSlug ? (
                      <Button
                        variant="secondary"
                        busy={savingShop === group.key}
                        busyLabel="Saving shop…"
                        disabled={savingShop !== null || pendingLine !== null || continuing || pending || cart.paymentPending}
                        aria-label={`Save shop for later: ${group.name}`}
                        onClick={() => void saveShopForLater(group, cart)}
                      >
                        <Bookmark size={16} aria-hidden="true" /> Save shop for later
                      </Button>
                    ) : null}
                  </div>
                  {note ? <p className={styles.shopNote}>{note}</p> : null}
                  {shopError?.key === group.key ? (
                    <p role="alert" className={styles.shopNote + " u-danger u-w-500"}>
                      {shopError.message}
                    </p>
                  ) : null}
                  <ul className={styles.lines + " " + styles.shopLines} aria-label={`Items from ${group.name}`}>
                    {group.lines.map(renderLine)}
                  </ul>
                </section>
              );
            })}
          </div>
        ) : (
          <ul className={styles.lines} aria-label={messages.cart.heading}>
            {cart.lines.map(renderLine)}
          </ul>
        )}

        <aside
          className={styles.summary}
          data-needs-attention={needsAttention || undefined}
          aria-label={messages.checkout.summaryHeading}
        >
          <h2 id="cart-summary" tabIndex={-1} className={styles.summaryTitle}>
            {messages.checkout.summaryHeading}
          </h2>

          <form
            className={styles.promoForm}
            noValidate
            onSubmit={handlePromoSubmit}
          >
            <label htmlFor={promoInputId} className="visually-hidden">
              Promo code
            </label>
            <input
              ref={promoInputRef}
              id={promoInputId}
              type="text"
              autoComplete="off"
              placeholder="Promo code"
              value={promoCode}
              onChange={(event) => {
                setPromoCode(event.target.value);
                if (promoError) setPromoError(null);
              }}
              aria-invalid={Boolean(promoError) || undefined}
              aria-describedby={
                promoError ? `${promoInputId}-err` : `${promoInputId}-note`
              }
              className={styles.promoInput}
            />
            <button type="submit" className={styles.promoBtn}>
              Apply
            </button>
          </form>

          {promoError ? (
            <p
              id={`${promoInputId}-err`}
              role="alert"
              className={styles.promoError}
            >
              {promoError}
            </p>
          ) : (
            <p
              id={`${promoInputId}-note`}
              role="status"
              className={styles.promoNote}
            >
              {promoStatus ??
                "One code per order. Live offers and bundle savings apply automatically."}
            </p>
          )}

          <div className={styles.totalsStack}>
            <div className={styles.row}>
              <span>{messages.cart.subtotal}</span>
              <span className="tabular">
                <Money amount={cart.subtotalRwf} />
              </span>
            </div>

            {totalBundleSavingRwf > 0 ? (
              <div className={styles.row + " " + styles.savingRow}>
                <span>Bundle saving (already deducted)</span>
                <strong className="tabular">
                  −{formatRwf(totalBundleSavingRwf)}
                </strong>
              </div>
            ) : null}

            <div className={styles.row}>
              <span>{messages.checkout.delivery}</span>
              <span className={styles.deliveryHint}>
                Shown before you pay at checkout
              </span>
            </div>

            <div className={`${styles.row} ${styles.total}`}>
              <span>Total before delivery</span>
              <span className="tabular">
                <Money amount={cart.subtotalRwf} />
              </span>
            </div>
          </div>

          {bag && !deliveryLocation ? (
            <div className={styles.locationPrompt}>
              <p className="label-text">Choose where in Kigali we deliver to see your delivery fee before checkout.</p>
              <Button
                variant="secondary"
                full
                aria-haspopup="dialog"
                aria-expanded={openedBy === locationButtonId}
                onClick={(event) => openPicker(event.currentTarget, locationButtonId)}
              >
                <MapPin size={16} aria-hidden="true" /> Choose Kigali location
              </Button>
            </div>
          ) : null}

          <p className="label-text muted">{messages.cart.deliveryNote}</p>
          <p className="label-text muted">{messages.cart.recheckNote}</p>

          <div className={styles.clearCartWrapper}>
            <ClearCartButton
              disabled={
                cart.paymentPending || pendingLine !== null || continuing
              }
            />
          </div>

          {error ? <Notice tone="danger" title={error} role="alert" /> : null}

          <Button
            full
            disabled={
              !cart.canCheckout || bagBlocked || continuing || pendingLine !== null || savingShop !== null ||
              (config.pwaCart && cart.lines.some((l) => l.previousUnitPriceRwf !== null))
            }
            busy={continuing}
            onClick={() => void continueToCheckout(cart)}
          >
            {cart.canCheckout && !bagBlocked
              ? messages.cart.continueToCheckout
              : messages.cart.resolveToContinue}
          </Button>

          <p className={styles.payNote}>
            <PaymentNote />
          </p>
        </aside>
      </div>
    </div>
  );
}
