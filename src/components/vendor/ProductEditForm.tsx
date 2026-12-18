"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { keepAmount, TEXT_LIMITS, wholeNumber } from "@/lib/vendor-product-form";
import { percentFromBasisPoints, PHOTO_COPY, PRODUCT_COPY, STOCK_COPY, WAITING_LABEL, WAITING_REASON } from "./labels";
import { keptPhotoIds, PhotoPicker, type PhotoItem } from "./PhotoPicker";
import { ProductStatePill } from "./ProductStatePill";
import { StockStepper } from "./StockStepper";
import type { Category } from "./ProductComposer";
import styles from "./Vendor.module.css";

// A submitted product (spec 7.1). Price edits stay live. A change to the name, description, brand or
// category of an approved product sends it back for review: the notice says so before anything is
// typed, and the server decides (updateVendorProduct).

export type EditableProduct = {
  id: string;
  slug: string;
  title: string;
  brand: string;
  description: string;
  categoryId: string;
  optionLabel: string | null;
  version: number;
  moderationState: string;
  moderationNote: string | null;
  publishState: string;
  /** Approved but not in the shop yet, and why (R16); null otherwise. */
  waitingFor: string | null;
  media: { uploadId: string; url: string }[];
  variants: { id: string; name: string; sku: string; priceRwf: number; stock: number; reserved: number; committed: number; lotVersion: number | null }[];
};

type Text = { title: string; brand: string; description: string; categoryId: string };
type Errors = Partial<Record<keyof Text | string, string>>;

const textOf = (product: EditableProduct): Text => ({
  title: product.title, brand: product.brand, description: product.description, categoryId: product.categoryId,
});
const pricesOf = (product: EditableProduct) => Object.fromEntries(product.variants.map((variant) => [variant.id, String(variant.priceRwf)]));

export function ProductEditForm({
  sellerId,
  product,
  categories,
  commissionBps,
  reReviewNotice,
  photoNotice,
  resubmitNotice,
}: {
  sellerId: string;
  product: EditableProduct;
  categories: Category[];
  commissionBps: number;
  /** For edits to approved products only. Trusted shops skip this warning. */
  reReviewNotice: string | null;
  photoNotice: string;
  /** Shown on a product BeautyBOX sent back: saving any change sends it again. */
  resubmitNotice: string;
}) {
  const [photos, setPhotos] = useState<PhotoItem[]>(() =>
    product.media.map(photo => ({ ...photo, key: photo.uploadId, state: "done" })),
  );
  const photoUploadIds = keptPhotoIds(photos);
  const photosReady = photoUploadIds.length > 0 && photoUploadIds.length === photos.length;
  const failed = photos.some(photo => photo.state === "failed");
  const photoHint = photosReady ? null : failed ? PHOTO_COPY.failedToSave
    : photos.length ? PHOTO_COPY.waitingToSave : PHOTO_COPY.keepOne;
  const [saved, setSaved] = useState({
    version: product.version, moderationState: product.moderationState, publishState: product.publishState,
    text: textOf(product), prices: pricesOf(product), photoUploadIds,
  });
  const [text, setText] = useState<Text>(saved.text);
  const [prices, setPrices] = useState<Record<string, string>>(saved.prices);
  const [errors, setErrors] = useState<Errors>({});
  const [result, setResult] = useState<{ tone: "success" | "danger" | "info"; title: string; body?: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const locked = product.publishState === "ARCHIVED" || saved.moderationState === "SUSPENDED";
  const single = product.variants.length === 1 && !product.optionLabel;
  const set = (key: keyof Text, value: string) => setText((current) => ({ ...current, [key]: value }));

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving || locked || !photosReady) return;
    const found: Errors = {};
    if (!text.title.trim()) found.title = "Enter the product name.";
    if (!text.categoryId) found.categoryId = "Choose a category.";
    if (!text.brand.trim()) found.brand = "Enter the brand.";
    if (!text.description.trim()) found.description = "Describe the product.";
    for (const variant of product.variants) {
      const value = wholeNumber(prices[variant.id] ?? "");
      if (!value) found[variant.id] = "Enter the price in whole Rwandan francs, for example 15000.";
    }
    setErrors(found);
    if (Object.keys(found).length) {
      setResult({ tone: "danger", title: "Check the details marked below, then save again." });
      return;
    }
    const changedText = Object.fromEntries(
      (Object.keys(text) as (keyof Text)[]).flatMap((key) => {
        const value = key === "categoryId" ? text[key] : text[key].trim();
        return value !== saved.text[key] ? [[key, value]] : [];
      }),
    );
    const changedPrices = product.variants.flatMap((variant) =>
      prices[variant.id] !== saved.prices[variant.id] && wholeNumber(prices[variant.id]!) !== wholeNumber(saved.prices[variant.id]!)
        ? [{ id: variant.id, priceRwf: wholeNumber(prices[variant.id]!)! }]
        : [],
    );
    const changedPhotos = photoUploadIds.length !== saved.photoUploadIds.length ||
      photoUploadIds.some((id, index) => id !== saved.photoUploadIds[index]);
    if (!Object.keys(changedText).length && !changedPrices.length && !changedPhotos) {
      setResult({ tone: "info", title: "Nothing has changed yet." });
      return;
    }
    setSaving(true);
    setResult(null);
    try {
      const outcome = await api<{ moderationState: string; reReview: boolean }>(`/vendor/products/${product.id}`, {
        method: "PATCH",
        idempotencyKey: newIdempotencyKey(),
        body: {
          expectedSellerId: sellerId,
          expectedVersion: saved.version,
          ...changedText,
          ...(changedPhotos ? { photoUploadIds } : {}),
          ...(changedPrices.length ? { variants: changedPrices } : {}),
        },
      });
      const nextText = { ...saved.text, ...changedText } as Text;
      const nextPrices = { ...saved.prices, ...Object.fromEntries(changedPrices.map((item) => [item.id, String(item.priceRwf)])) };
      // A product sent for review leaves the shop until BeautyBOX approves it again.
      setSaved({
        version: saved.version + 1, moderationState: outcome.moderationState, publishState: outcome.reReview ? "DRAFT" : saved.publishState,
        text: nextText, prices: nextPrices, photoUploadIds,
      });
      setText(nextText);
      setPrices(nextPrices);
      setResult(
        outcome.reReview
          // "Again" only for a product that was in the shop (T4).
          ? { tone: "info", title: "Changes saved and sent for review", ...(saved.publishState === "PUBLISHED" && { body: "Shoppers see this product again once BeautyBOX approves it." }) }
          : { tone: "success", title: "Changes saved" },
      );
    } catch (error) {
      if (error instanceof ApiError && error.fieldErrors.length) {
        setErrors(Object.fromEntries(error.fieldErrors.map((item) => [item.field, item.message])));
      }
      setResult({
        tone: "danger",
        title: isDefiniteRejection(error) ? error.message : "We could not confirm that your changes were saved. Reload the page to check before trying again.",
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className={`${styles.stack} ${styles.composer}`} onSubmit={save} noValidate aria-labelledby="product-title">
      <div className={styles.docHead}>
        <h1 id="product-title" className="page-title">{saved.text.title}</h1>
        <ProductStatePill state={saved.moderationState} waitingFor={saved.moderationState === "APPROVED" ? product.waitingFor : null} />
      </div>
      {saved.moderationState === "APPROVED" && product.waitingFor ? (
        <Notice tone="info" title={WAITING_LABEL}>
          <p>{WAITING_REASON[product.waitingFor]}</p>
        </Notice>
      ) : null}
      {saved.moderationState === "APPROVED" && !locked && reReviewNotice ? (
        <Notice tone="warning" title="Before you change the details">
          <p>{reReviewNotice}</p>
        </Notice>
      ) : null}
      {saved.moderationState === "REJECTED" ? (
        <Notice tone="danger" title={PRODUCT_COPY.changesAsked}>
          {product.moderationNote ? <p>{product.moderationNote}</p> : null}
          <p>{resubmitNotice}</p>
        </Notice>
      ) : null}
      {saved.moderationState === "SUSPENDED" && product.moderationNote ? (
        <Notice tone="warning" title={PRODUCT_COPY.pausedNote}>
          <p>{product.moderationNote}</p>
        </Notice>
      ) : null}
      {locked ? (
        <Notice tone="warning" title="This product cannot be changed">
          <p>Contact BeautyBOX support to ask about it.</p>
        </Notice>
      ) : null}
      {result ? (
        <Notice tone={result.tone} role={result.tone === "danger" ? "alert" : "status"} title={result.title}>
          {result.body ? <p>{result.body}</p> : null}
        </Notice>
      ) : null}

      <section className={styles.fieldset} aria-labelledby="product-photos">
        <h2 id="product-photos" className="section-title">Photos</h2>
        {locked ? (
          <ol className={styles.photoList}>
            {product.media.map((photo, index) => (
              <li key={photo.uploadId} className={styles.photoCard}>
                <div className={styles.photoHead}>
                  <img className={styles.photoThumb} src={photo.url} alt={`Photo ${index + 1} of ${product.media.length}`} width={72} height={72} />
                  {index === 0 ? <span className={styles.badgeOk}>Cover</span> : null}
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <>
            {saved.moderationState === "APPROVED" ? <p className={styles.lead}>{photoNotice}</p> : null}
            <PhotoPicker photos={photos} setPhotos={setPhotos} expectedSellerId={sellerId} keepOne disabled={saving}
              error={failed ? PHOTO_COPY.failedToSave : photosReady ? errors.photoUploadIds : undefined} />
            {photoHint && !failed ? <p className={styles.lead}>{photoHint}</p> : null}
          </>
        )}
      </section>

      <fieldset className={styles.saveLock} disabled={locked || saving}>
        <div className={styles.stack}>
          <section className={styles.fieldset} aria-labelledby="product-details">
            <h2 id="product-details" className="section-title">Details</h2>
            <TextField id="title" label="Product name" maxLength={TEXT_LIMITS.title} value={text.title} onChange={(e) => set("title", e.target.value)} error={errors.title} />
            <div className={styles.field}>
              <label htmlFor="categoryId" className="label-text u-w-500">Category</label>
              <select
                id="categoryId"
                className={styles.select}
                value={text.categoryId}
                onChange={(e) => set("categoryId", e.target.value)}
                aria-invalid={errors.categoryId ? true : undefined}
                aria-describedby={errors.categoryId ? "categoryId-error" : undefined}
              >
                <option value="">Choose a category</option>
                {categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.title}
                  </option>
                ))}
              </select>
              {errors.categoryId ? <p id="categoryId-error" className="label-text u-danger">{errors.categoryId}</p> : null}
            </div>
            <TextField id="brand" label="Brand" maxLength={TEXT_LIMITS.brand} value={text.brand} onChange={(e) => set("brand", e.target.value)} error={errors.brand} />
            <TextAreaField id="description" label="Description" rows={4} maxLength={TEXT_LIMITS.description} value={text.description}
              onChange={(e) => set("description", e.target.value)} error={errors.description} />
          </section>

          <section className={styles.fieldset} aria-labelledby="product-price">
            <h2 id="product-price" className="section-title">Price and stock</h2>
            <ul className={styles.optionList}>
              {product.variants.map((variant) => {
                const amount = keepAmount(prices[variant.id] ?? "", commissionBps);
                const held = variant.reserved + variant.committed;
                return (
                  <li key={variant.id} className={styles.docCard}>
                    {single ? null : <p className={styles.subheading}>{variant.name}</p>}
                    <div className={styles.field}>
                      <TextField id={`price-${variant.id}`} label={single ? "Price (RWF)" : `${variant.name} price (RWF)`} inputMode="numeric" autoComplete="off"
                        value={prices[variant.id] ?? ""} onChange={(e) => setPrices((current) => ({ ...current, [variant.id]: e.target.value }))} error={errors[variant.id]}
                        aria-describedby={[errors[variant.id] ? `price-${variant.id}-error` : "", `keep-${variant.id}`].filter(Boolean).join(" ")} />
                      {/* Read with the price field, not announced at every digit (T3). */}
                      <p id={`keep-${variant.id}`} className={`label-text ${styles.keepLine}`}>
                        {amount === null ? PRODUCT_COPY.keepHint : <>You keep <Money amount={amount} /> after {percentFromBasisPoints(commissionBps)} BeautyBOX fee</>}
                      </p>
                    </div>
                    {locked ? (
                      <dl className={styles.facts}>
                        <div>
                          <dt>{single ? STOCK_COPY.quantity : `${variant.name} · ${STOCK_COPY.quantity}`}</dt>
                          <dd className="tabular">{PRODUCT_COPY.inStock(variant.stock)}{held > 0 ? `, ${STOCK_COPY.reserved(held)}` : ""}</dd>
                        </div>
                      </dl>
                    ) : (
                      <StockStepper sellerId={sellerId} productId={product.id} variantId={variant.id}
                        option={single ? null : variant.name} onHand={variant.stock} reserved={held} version={variant.lotVersion ?? 1} />
                    )}
                    <dl className={styles.facts}>
                      <div><dt>{PRODUCT_COPY.productCode}</dt><dd>{variant.sku}</dd></div>
                    </dl>
                  </li>
                );
              })}
            </ul>
          </section>

          <section className={styles.fieldset} aria-labelledby="product-link">
            <h2 id="product-link" className="section-title">Link</h2>
            <dl className={styles.facts}>
              <div><dt>{PRODUCT_COPY.shopLink}</dt><dd className={styles.linkPreview}>beautyboxmarket.com/products/{product.slug}</dd></div>
            </dl>
          </section>

          {locked ? null : (
            <div className={styles.actions}>
              {/* After a failed photo the one red message is at the photos (founder, Task 4b); the button points there. */}
              {photoHint && !failed ? <p id="save-photo-hint" className={styles.lead}>{photoHint}</p> : null}
              <Button type="submit" busy={saving} busyLabel="Saving" disabled={!photosReady}
                aria-describedby={failed ? "product-photos-error" : photoHint ? "save-photo-hint" : undefined}>
                Save changes
              </Button>
            </div>
          )}
        </div>
      </fieldset>
    </form>
  );
}
