"use client";

import { useState } from "react";
import { ProductMedia } from "./ProductMedia";
import { productImage } from "@/lib/product-imagery";
import type { PublicProduct } from "@/modules/catalog/catalog";
import { responsiveImage } from "@/lib/responsive-image";
import { runViewTransition } from "@/lib/view-transition";
import styles from "./ProductGallery.module.css";

export function ProductGallery({
  product,
  variantId,
  selectedLabel,
  swatchTone,
}: {
  product: PublicProduct;
  variantId: string | null;
  selectedLabel?: string | null;
  swatchTone?: string | null;
}) {
  const [index, setIndex] = useState(0);
  const variant = product.variants.find((v) => v.id === variantId);
  const fallback = productImage(product);
  const images = variant?.imageUrl
    ? [{ url: variant.imageUrl, alt: product.title }]
    : product.images.length
      ? product.images
      : fallback
        ? [fallback]
        : [];
  const activeIndex = images.length ? Math.min(index, images.length - 1) : 0;
  const selected = images[activeIndex];

  function pickImage(nextIndex: number) {
    runViewTransition(() => {
      setIndex(nextIndex);
    });
  }

  return (
    <div className={styles.gallery}>
      <div className={styles.stageRow}>
        {images.length > 1 ? (
          <div className={styles.thumbnails} aria-label="Product photographs">
            {images.map((image, i) => (
              <button
                key={image.url}
                type="button"
                aria-label={"View product image " + (i + 1)}
                aria-pressed={activeIndex === i}
                onClick={() => pickImage(i)}
              >
                <img
                  src={image.url}
                  alt=""
                  width={72}
                  height={72}
                  {...responsiveImage(image.url, "72px")}
                  loading="lazy"
                />
              </button>
            ))}
          </div>
        ) : null}

        <div className={styles.frame}>
          <ProductMedia
            url={selected?.url ?? null}
            alt={selected?.alt}
            title={product.title}
            large
          />
          {product.offer ? (
            <span className={styles.offerBadge}>
              −{product.offer.percentOff}%
            </span>
          ) : null}
          {selectedLabel ? (
            <div className={styles.variantOverlay}>
              <div className={styles.variantMeta}>
                {swatchTone ? (
                  <span
                    className={styles.swatchDot}
                    data-swatch={swatchTone}
                    aria-hidden="true"
                  />
                ) : null}
                <span className={styles.variantTitle}>{selectedLabel}</span>
              </div>
              <span className={styles.variantSelectedTag}>Selected</span>
            </div>
          ) : null}
          {images.length > 1 ? (
            <div className={styles.dotsBar} role="group" aria-label="Slide navigation">
              {images.map((image, i) => (
                <button
                  key={image.url}
                  type="button"
                  className={styles.dotButton}
                  aria-label={"Show photo " + (i + 1) + " of " + images.length}
                  aria-pressed={activeIndex === i}
                  onClick={() => pickImage(i)}
                >
                  <span
                    className={
                      styles.dot + (activeIndex === i ? " " + styles.dotActive : "")
                    }
                    aria-hidden="true"
                  />
                </button>
              ))}
              <span className={styles.counter}>
                {activeIndex + 1} / {images.length}
              </span>
            </div>
          ) : null}
        </div>
      </div>

      {selected ? (
        <p className={styles.caption}>
          {variant?.imageUrl
            ? "Image for your selected option"
            : "Shared product image"}
          {fallback?.illustrative && !variant?.imageUrl
            ? " · Illustrative photography"
            : ""}
        </p>
      ) : null}
    </div>
  );
}
