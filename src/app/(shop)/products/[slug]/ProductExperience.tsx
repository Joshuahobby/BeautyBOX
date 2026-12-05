"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  LocateFixed,
  MapPin,
} from "lucide-react";
import { ProductGallery } from "@/components/commerce/ProductGallery";
import { ProductGrid } from "@/components/commerce/ProductCard";
import { Notice } from "@/components/ui/Notice";
import { ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { useDeliveryPicker } from "@/components/delivery/DeliveryPicker";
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
import { formatRwf } from "@/modules/shared/money";
import {
  ProductPurchase,
  swatchToneFor,
  variantLabel,
} from "./ProductPurchase";
import styles from "./product.module.css";

export function ProductExperience({
  product,
  related = [],
  deliveryPromise = null,
}: {
  product: PublicProduct;
  related?: PublicProduct[];
  /** Staff → Settings `deliveryPromise`; no speed promise is shown without it. */
  deliveryPromise?: string | null;
}) {
  const promise = promiseSentence(deliveryPromise);
  const single = product.variants.length === 1;
  const [variantId, setVariantId] = useState<string | null>(
    single ? product.variants[0]!.id : null,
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
  const [openAccordion, setOpenAccordion] = useState<number | null>(0);
  const [stickyVisible, setStickyVisible] = useState(false);
  const accBaseId = useId();

  const available = product.variants.some((v) => v.isAvailable);
  const selectedVariant =
    product.variants.find((v) => v.id === variantId) ?? null;
  const isShade = product.optionLabel?.toLowerCase() === "shade";
  const selectedLabel =
    !single && selectedVariant
      ? variantLabel(selectedVariant.attributes)
      : null;
  const swatchTone =
    isShade && selectedLabel ? swatchToneFor(selectedLabel) : null;

  const exampleZone = zoneById("kimihurura") ?? KIGALI_ZONES[0]!;
  const zoneName = location ? location.label : exampleZone.name;
  const zoneFee = location
    ? feeText(location)
    : formatRwf(exampleZone.bandFeeRwf);
  const zoneBand = location ? location.bandLabel : exampleZone.bandLabel;
  const activePriceRwf =
    selectedVariant?.priceRwf ??
    Math.min(...product.variants.map((v) => v.priceRwf));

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
        <ProductGallery
          product={product}
          variantId={variantId}
          selectedLabel={selectedLabel}
          swatchTone={swatchTone}
        />

        <div className={styles.productInfo}>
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
          </div>

          {available ? (
            <ProductPurchase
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

          <section
            aria-labelledby={`${accBaseId}-zone-heading`}
            className={styles.zoneCard}
          >
            <div className={styles.zoneCardHead}>
              <div className={styles.zoneHeadline}>
                <MapPin size={18} aria-hidden="true" />
                <h2 id={`${accBaseId}-zone-heading`}>
                  {location ? "Kigali delivery" : "Delivery example"}:{" "}
                  {zoneName} · {zoneFee}
                </h2>
              </div>
              {zoneBand ? (
                <span className={styles.zoneBandTag}>Band {zoneBand}</span>
              ) : null}
            </div>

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
                      styles.zoneChip + (on ? " " + styles.zoneChipActive : "")
                    }
                    onClick={() => pickZone(z.id)}
                  >
                    <span>{z.name}</span>{" "}
                    <span>· {formatRwf(z.bandFeeRwf)}</span>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className={styles.zoneMore}
              aria-haspopup="dialog"
              aria-expanded={openedBy === pickerId}
              onClick={(event) => openPicker(event.currentTarget, pickerId)}
            >
              <LocateFixed size={16} aria-hidden="true" />
              <span>Choose another location</span>
            </button>

            <p className={styles.zoneNote}>
              {promise ? `${promise} ` : ""}Sent from our shop at Silverback
              Mall, Kicukiro. Exact delivery fee is confirmed at checkout before
              you pay · No account needed.
            </p>
            <div className={styles.zoneLinks}>
              <Link href="/help/delivery-returns">
                <span>Delivery zones &amp; returns</span>
                <ChevronRight size={15} aria-hidden="true" />
              </Link>
              <Link href="/help">
                <span>Questions &amp; support</span>
                <ChevronRight size={15} aria-hidden="true" />
              </Link>
            </div>
            <p className="visually-hidden" role="status" aria-live="polite">
              {zoneAnnouncement}
            </p>
          </section>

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

          {product.isDemo ? (
            <p className={styles.demoNote} role="note">
              {messages.demo.productNotice}
            </p>
          ) : null}
        </div>
      </div>

      {related.length > 0 ? (
        <section
          aria-labelledby={`${accBaseId}-related`}
          className={styles.relatedSection}
        >
          <div className={styles.relatedHead}>
            <div>
              <h2 id={`${accBaseId}-related`} className={styles.relatedTitle}>
                More from {product.categoryTitle}
              </h2>
              <p className="muted">Available in our Kigali shop right now.</p>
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
          <ProductGrid
            products={related}
            label={"More from " + product.categoryTitle}
          />
        </section>
      ) : null}

      {stickyVisible && available ? (
        <div
          className={styles.stickyBar}
          role="region"
          aria-label="Quick purchase bar"
        >
          <div className={styles.stickyMeta}>
            <span className={styles.stickyTitle}>{product.title}</span>
            <span className={styles.stickyPrice}>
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
              box
                ?.querySelector<HTMLElement>("button:not([disabled])")
                ?.focus();
            }}
          >
            {!single && !selectedVariant ? "Select option" : "Buy options"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
