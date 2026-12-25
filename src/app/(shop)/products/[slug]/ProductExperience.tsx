"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  LocateFixed,
  MapPin,
} from "lucide-react";
import { FavoriteButton } from "@/components/account/FavoriteButton";
import { ProductGallery } from "@/components/commerce/ProductGallery";
import { ProductGrid } from "@/components/commerce/ProductCard";
import { Notice } from "@/components/ui/Notice";
import { ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { useDeliveryPicker } from "@/components/delivery/DeliveryPicker";
import { Reviews } from "@/components/market/Reviews";
import { Rating } from "@/components/market/Stars";
import { SoldBy } from "@/components/shop/ShopBits";
import { soldBy } from "@/components/shop/marketplace";
import {
  areaLocation,
  feeText,
  writeDeliveryLocation,
} from "@/lib/delivery-location";
import { promiseSentence } from "@/lib/delivery-promise";
import { KIGALI_ZONES, zoneById, type KigaliZoneId } from "@/lib/kigali-zones";
import { useDeliveryLocation } from "@/lib/use-delivery-location";
import { prefersReducedMotion } from "@/lib/view-transition";
import { format, messages } from "@/messages";
import type { PublicProduct } from "@/modules/catalog/catalog";
import type { PublicReviews } from "@/modules/reviews/public";
import { formatRwf } from "@/modules/shared/money";
import {
  isShadeProduct,
  ProductPurchase,
  ProductPrice,
  swatchToneFor,
  variantLabel,
} from "./ProductPurchase";
import styles from "./product.module.css";

export function ProductExperience({
  product,
  related = [],
  reviews = null,
  deliveryPromise = null,
  linkedOptionId = null,
}: {
  product: PublicProduct;
  related?: PublicProduct[];
  /** The first reviews; `first` is null when they could not be read. No reviews at all while they are off. */
  reviews?: { first: PublicReviews | null } | null;
  /** Staff → Settings `deliveryPromise`; no speed promise is shown without it. */
  deliveryPromise?: string | null;
  /** `?option=` from a recommendation link: preselected only while it can be bought. */
  linkedOptionId?: string | null;
}) {
  const promise = promiseSentence(deliveryPromise);
  const linkedVariant = linkedOptionId
    ? (product.variants.find((v) => v.id === linkedOptionId) ?? null)
    : null;
  const linkedSelectable = linkedVariant?.isAvailable ? linkedVariant : null;
  const linkedUnavailable = linkedOptionId !== null && !linkedSelectable;
  const single = product.variants.length === 1 && !linkedUnavailable;
  const [variantId, setVariantId] = useState<string | null>(
    linkedSelectable?.id ?? (single ? product.variants[0]!.id : null),
  );
  // Shared with the header's "Deliver to" picker and checkout (DR-093).
  const location = useDeliveryLocation();
  const { openPicker, openedBy } = useDeliveryPicker();
  const pickerId = useId();
  const selectedZoneId: KigaliZoneId | null = location
    ? location.source === "area"
      ? (location.areaId ?? null)
      : null
    : null;
  const [zoneAnnouncement, setZoneAnnouncement] = useState("");
  const [openAccordion, setOpenAccordion] = useState<number | null>(null);
  const [stickyVisible, setStickyVisible] = useState(false);
  const accBaseId = useId();

  const available = product.variants.some((v) => v.isAvailable);
  // M3b-2: a marketplace shop's product names its shop; BeautyBOX's own products do not.
  const seller = soldBy(product.seller);
  const selectedVariant =
    product.variants.find((v) => v.id === variantId) ?? null;
  const isShade = isShadeProduct(product);
  const selectedLabel =
    !single && selectedVariant
      ? variantLabel(selectedVariant.attributes)
      : null;
  const swatchTone =
    isShade && selectedLabel ? swatchToneFor(selectedLabel) : null;

  const zoneBand = location?.bandLabel;
  const activePriceRwf =
    selectedVariant?.priceRwf ??
    Math.min(...product.variants.map((v) => v.priceRwf));
  const relatedTitle = related.every(
    (item) => item.categorySlug === product.categorySlug,
  )
    ? `More from ${product.categoryTitle}`
    : "More to explore";

  useEffect(() => {
    const onScroll = () => {
      const box = document.getElementById("pdp-buy-box");
      if (!box) return;
      const rect = box.getBoundingClientRect();
      setStickyVisible(rect.bottom < 72);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  function pickZone(id: KigaliZoneId) {
    const found = zoneById(id);
    if (found) {
      writeDeliveryLocation(areaLocation(found));
      setZoneAnnouncement(
        `Delivery area set to ${found.name}. Straight-line band ${found.bandLabel}, ${formatRwf(found.bandFeeRwf)}.`,
      );
    }
  }

  function toggleAccordion(idx: number) {
    setOpenAccordion((current) => (current === idx ? null : idx));
  }

  const accordions = [
    {
      title: "Product details & what you’ll receive",
      content: (
        <div className="stack-3">
          <p>{product.description}</p>
          <p className="label-text muted">
            <strong>What you’ll receive:</strong> 1 × {product.title}
            {product.packSize ? `, ${product.packSize}` : ""}
            {product.optionLabel
              ? `, in your chosen ${product.optionLabel.toLowerCase()}`
              : ""}
            .
          </p>
        </div>
      ),
    },
    {
      title: "Pack size & options",
      content: (
        <div className="stack-2">
          <p>
            <strong>Pack size:</strong>{" "}
            {product.packSize ?? "Standard shelf pack"}
          </p>
          {product.variants.length > 1 ? (
            <p className="label-text muted">
              {product.variants.filter((v) => v.isAvailable).length} of{" "}
              {product.variants.length}{" "}
              {(product.optionLabel ?? "option").toLowerCase()} choices
              currently in Kigali stock.
            </p>
          ) : (
            <p className="label-text muted">
              Single option · SKU {product.variants[0]?.sku}
            </p>
          )}
        </div>
      ),
    },
    {
      title: "Kigali delivery, MoMo payment & returns",
      content: (
        <div className="stack-3">
          <p>
            Dispatched from our Kigali shop at Silverback Mall, Kicukiro.
            Confirm your delivery location at checkout to review your exact
            delivery fee and total before approving MTN MoMo or Airtel Money on
            your phone. No account is needed.
          </p>
          <div className={styles.accordionLinks}>
            <Link href="/help/delivery-returns">
              <span>Delivery &amp; 7-day unopened returns</span>
              <ChevronRight size={16} aria-hidden="true" />
            </Link>
            <Link href="/help">
              <span>Need help choosing?</span>
              <ChevronRight size={16} aria-hidden="true" />
            </Link>
          </div>
        </div>
      ),
    },
  ];

  return (
    <div
      className={stickyVisible && available ? styles.withStickyPad : undefined}
    >
      <div className={styles.layout}>
        <div className={styles.headerMeta}>
          <Link
            href={"/shop?brand=" + encodeURIComponent(product.brand)}
            className={styles.brandLink}
          >
            {product.brand} · {product.categoryTitle}
          </Link>
          <h1 className={styles.title}>{product.title}</h1>
          {product.packSize ? (
            <p className={styles.subtitle}>{product.packSize}</p>
          ) : null}
          {seller ? <SoldBy seller={seller} /> : null}
          {reviews && product.ratingCount > 0 ? (
            <a href="#reviews" className={styles.ratingLink}>
              <Rating ratingCount={product.ratingCount} ratingAverage={product.ratingAverage} />
            </a>
          ) : null}
          <ProductPrice product={product} variantId={variantId} />
        </div>

        <div className={styles.galleryColumn}>
          <ProductGallery
            product={product}
            variantId={variantId}
            selectedLabel={selectedLabel}
            swatchTone={swatchTone}
          />
        </div>

        <div className={styles.productInfo}>
          {linkedUnavailable ? (
            <Notice
              tone="warning"
              role="status"
              title={messages.product.linkedOptionUnavailableTitle}
            >
              <p>
                {linkedVariant && !single
                  ? format(messages.product.linkedOptionUnavailableNamed, {
                      option: variantLabel(linkedVariant.attributes),
                    })
                  : messages.product.linkedOptionUnavailableBody}{" "}
                {available ? messages.product.linkedOptionChooseAnother : ""}
              </p>
            </Notice>
          ) : null}
          {available ? (
            <ProductPurchase
              requireOptionChoice={linkedUnavailable}
              product={product}
              variantId={variantId}
              onVariantChange={setVariantId}
            />
          ) : (
            <div className="stack-4">
              <Notice title={messages.product.outOfStock}>
                <p>{messages.product.unavailableBody}</p>
              </Notice>
              <ButtonLink
                href={"/shop?category=" + product.categorySlug}
                variant="secondary"
              >
                {format(messages.product.browseCategory, {
                  category: product.categoryTitle,
                })}
              </ButtonLink>
            </div>
          )}

          <FavoriteButton productId={product.id} title={product.title} />

          <section
            className={styles.deliverySection}
            aria-label="Delivery information"
          >
            <section
              aria-labelledby={`${accBaseId}-zone-heading`}
              className={styles.zoneCard}
            >
              <div className={styles.zoneCardHead}>
                <div className={styles.zoneHeadline}>
                  <MapPin size={18} aria-hidden="true" />
                  <h2 id={`${accBaseId}-zone-heading`}>
                    {location
                      ? `Kigali delivery: ${location.label} · ${feeText(location)}`
                      : "Delivery in Kigali"}
                  </h2>
                </div>
                {zoneBand ? (
                  <span className={styles.zoneBandTag}>Band {zoneBand}</span>
                ) : null}
              </div>

              <button
                type="button"
                className={styles.zoneMore}
                aria-haspopup="dialog"
                aria-expanded={openedBy === pickerId}
                onClick={(event) => openPicker(event.currentTarget, pickerId)}
              >
                <LocateFixed size={16} aria-hidden="true" />
                <span>
                  {location
                    ? "Change delivery location"
                    : "Choose your location"}
                </span>
              </button>

              <details className={styles.zoneAreas}>
                <summary>See example area fees</summary>
                <div
                  className={styles.zoneChips}
                  role="group"
                  aria-label="Kigali delivery area guide"
                >
                  {KIGALI_ZONES.map((z) => {
                    const on = z.id === selectedZoneId;
                    return (
                      <button
                        key={z.id}
                        type="button"
                        aria-pressed={on}
                        className={
                          styles.zoneChip +
                          (on ? " " + styles.zoneChipActive : "")
                        }
                        onClick={() => pickZone(z.id)}
                      >
                        {on ? <Check size={16} aria-hidden="true" /> : null}
                        <span>{z.name}</span>{" "}
                        <span>· {formatRwf(z.bandFeeRwf)}</span>
                      </button>
                    );
                  })}
                </div>
              </details>
              <p className={styles.zoneNote}>
                {promise ? `${promise} ` : ""}Sent from our shop at Silverback
                Mall, Kicukiro. Delivery fee confirmed at checkout.
              </p>
              <p className="visually-hidden" role="status" aria-live="polite">
                {zoneAnnouncement}
              </p>
            </section>
          </section>

          <section
            id="product-details"
            className={styles.detailsSection}
            aria-labelledby={`${accBaseId}-details-heading`}
          >
            <h2 id={`${accBaseId}-details-heading`} className="visually-hidden">
              Product details
            </h2>
            <div className={styles.accordionGroup}>
              {accordions.map((item, idx) => {
                const isOpen = openAccordion === idx;
                const panelId = `${accBaseId}-panel-${idx}`;
                const btnId = `${accBaseId}-btn-${idx}`;
                return (
                  <div key={item.title} className={styles.accordionItem}>
                    <h3 className={styles.accordionHeading}>
                      <button
                        id={btnId}
                        type="button"
                        className={styles.accordionTrigger}
                        aria-expanded={isOpen}
                        aria-controls={panelId}
                        onClick={() => toggleAccordion(idx)}
                      >
                        <span>{item.title}</span>
                        <ChevronDown
                          size={18}
                          aria-hidden="true"
                          className={
                            styles.accordionIcon +
                            (isOpen ? " " + styles.accordionIconOpen : "")
                          }
                        />
                      </button>
                    </h3>
                    <div
                      id={panelId}
                      role="region"
                      aria-labelledby={btnId}
                      hidden={!isOpen}
                      className={styles.accordionBody}
                    >
                      {item.content}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {product.isDemo ? (
            <p className={styles.demoNote} role="note">
              {messages.demo.productNotice}
            </p>
          ) : null}
        </div>
      </div>

      {reviews ? (
        <section id="reviews" aria-labelledby={`${accBaseId}-reviews`} className={styles.relatedSection}>
          <div className={styles.relatedHead}>
            <h2 id={`${accBaseId}-reviews`} className={styles.relatedTitle}>
              Reviews
            </h2>
          </div>
          <Reviews of="product" slug={product.slug} first={reviews.first} rating={product} />
        </section>
      ) : null}

      {related.length > 0 ? (
        <section
          aria-labelledby={`${accBaseId}-related`}
          className={styles.relatedSection}
        >
          <div className={styles.relatedHead}>
            <div>
              <h2 id={`${accBaseId}-related`} className={styles.relatedTitle}>
                {relatedTitle}
              </h2>
            </div>
            <Link
              href={
                "/shop?category=" + encodeURIComponent(product.categorySlug)
              }
              className={styles.seeAllLink}
            >
              <span>See all {product.categoryTitle}</span>
              <ArrowUpRight size={16} aria-hidden="true" />
            </Link>
          </div>
          <ProductGrid products={related} label={relatedTitle} />
        </section>
      ) : null}

      {stickyVisible && available ? (
        <div
          className={styles.stickyBar}
          data-sticky-bottom
          role="region"
          aria-label="Quick purchase bar"
        >
          <div className={styles.stickyMeta}>
            <span className={styles.stickyTitle}>{product.title}</span>
            <span className={styles.stickyPrice}>
              {!selectedVariant &&
              new Set(product.variants.map((v) => v.priceRwf)).size > 1
                ? "From "
                : null}
              <Money amount={activePriceRwf} />
              {selectedLabel ? ` · ${selectedLabel}` : ""}
            </span>
          </div>
          <button
            type="button"
            className={styles.stickyButton}
            onClick={() => {
              const box = document.getElementById("pdp-buy-box");
              box?.scrollIntoView({
                behavior: prefersReducedMotion() ? "auto" : "smooth",
                block: "center",
              });
              const target =
                box?.querySelector<HTMLElement>(
                  !single && !selectedVariant
                    ? "[data-purchase-choice]:not([disabled])"
                    : "[data-purchase-add]:not([disabled])",
                ) ?? box?.querySelector<HTMLElement>("input:not([disabled])");
              target?.focus({ preventScroll: true });
            }}
          >
            {!single && !selectedVariant ? "Select option" : "Buy options"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
