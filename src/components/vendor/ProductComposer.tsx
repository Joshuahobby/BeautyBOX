"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { useSaveQueue, type SaveFailure, type SaveState } from "@/lib/use-debounced-save";
import {
  composerBlocker,
  composerErrors,
  composerFormFrom,
  draftPayloadFrom,
  emptyComposerForm,
  keepAmount,
  optionFieldId,
  productDraftKey,
  restoreProductDraft,
  serializeProductDraft,
  submitBodyFrom,
  TEXT_LIMITS,
  type ComposerDraftPayload,
  type ComposerErrors,
  type ComposerForm,
  type ComposerOption,
  type OptionLabel,
  type PhotoPreview,
} from "@/lib/vendor-product-form";
import { percentFromBasisPoints, PHOTO_COPY, PRODUCT_COPY } from "./labels";
import { keptPhotoIds, PhotoPicker, type PhotoItem } from "./PhotoPicker";
import styles from "./Vendor.module.css";

// The "60-second" composer (spec 7.1): photos, details, price and stock on one scrolling page.
// What the seller types is saved to the server after each pause and copied to this device at once,
// so an Android phone that drops the tab, or a reload, never loses it (spec 7.1, tab eviction).

export type ComposerDraft = { id: string; version: number; payload: ComposerDraftPayload } | null;
export type Category = { id: string; title: string };

const SAVE_DELAY_MS = 1_500;
const OPTION_KIND: Record<OptionLabel, { one: string; many: string }> = { Shade: { one: "Shade", many: "shades" }, Size: { one: "Size", many: "sizes" } };

function saveText(state: SaveState): string {
  if (state === "saving") return "Saving…";
  if (state === "saved") return "Saved";
  if (state === "offline") return "Not saved — you are offline. Your details are kept on this phone.";
  if (state === "paused") return "Saving is paused for a minute. Your details are kept on this phone.";
  if (state === "error") return "Not saved. Your details are kept on this phone.";
  return "";
}

function classifySave(error: unknown): SaveFailure {
  if (!(error instanceof ApiError)) return "error";
  if (error.code === "VERSION_CONFLICT") return "conflict";
  if (error.code === "ACCOUNT_CHANGED" || (error.status === 401 && error.code !== "UNCERTAIN")) return "stopped";
  if (error.code === "RATE_LIMITED") return "paused";
  if (error.status === 0 && error.code === "NETWORK") return "offline";
  return "error";
}

/** Row keys only tell shades or sizes apart. Rows read from a draft get the same keys on the server and in the browser. */
const indexKeys = () => {
  let next = 0;
  return () => `row-${next++}`;
};
const rowKey = () => `row-${crypto.randomUUID().slice(0, 8)}`;

/** A draft in the shape this screen sends, so "not saved yet" compares like with like. */
const normalized = (payload: ComposerDraftPayload, photoUploadIds: string[]) =>
  JSON.stringify(draftPayloadFrom(composerFormFrom(payload, indexKeys()), photoUploadIds));

/** The server's field names for the few fields this screen names differently. */
const SERVER_FIELD: Record<string, string> = { priceRwf: "price", photoUploadIds: "photos" };

const EMPTY_DRAFT = JSON.stringify(draftPayloadFrom(emptyComposerForm(), []));

const photosFrom = (previews: PhotoPreview[]): PhotoItem[] =>
  previews.map((photo) => ({ key: photo.uploadId, state: "done", uploadId: photo.uploadId, url: photo.url }));
const previewsOf = (photos: readonly PhotoItem[]): PhotoPreview[] =>
  photos.flatMap((photo) => (photo.state === "done" && photo.uploadId && photo.url ? [{ uploadId: photo.uploadId, url: photo.url }] : []));

export function ProductComposer({
  sellerId,
  membershipId,
  categories,
  commissionBps,
  draft,
  draftPhotos,
  reviewLead,
  submitBusyLabel,
}: {
  sellerId: string;
  membershipId: string;
  categories: Category[];
  commissionBps: number;
  draft: ComposerDraft;
  draftPhotos: PhotoPreview[];
  reviewLead: string;
  /** Chosen on the server: a Trusted shop's product is not sent for review. */
  submitBusyLabel: string;
}) {
  const router = useRouter();
  const [form, setForm] = useState<ComposerForm>(() => composerFormFrom(draft?.payload, indexKeys()));
  const [photos, setPhotos] = useState<PhotoItem[]>(() => photosFrom(draftPhotos));
  const [errors, setErrors] = useState<ComposerErrors>({});
  const [problem, setProblem] = useState("");
  const [conflictNotice, setConflictNotice] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const problemRef = useRef<HTMLDivElement>(null);
  const ended = useRef(false);
  const finalSending = useRef(false);
  const live = useRef({ form, photos });
  const storageKey = productDraftKey(sellerId, membershipId);
  const saved = useRef({
    id: draft?.id ?? null,
    version: draft?.version ?? null,
    // What the server holds, in the same shape this screen sends, so "pending" compares like with like.
    // A composer opened and left untouched saves nothing.
    payload: draft ? normalized(draft.payload, draftPhotos.map((photo) => photo.uploadId)) : EMPTY_DRAFT,
  });
  useEffect(() => {
    live.current = { form, photos };
  });

  const payloadNow = () => draftPayloadFrom(live.current.form, keptPhotoIds(live.current.photos));
  const putDraft = (payload: ComposerDraftPayload, signal: AbortSignal, keepalive = false) =>
    api<{ id: string; version: number }>("/vendor/products/drafts", {
      method: "PUT",
      signal,
      keepalive,
      body: { expectedSellerId: sellerId, expectedVersion: saved.current.version, payload },
    });

  const autosave = useSaveQueue({
    delayMs: SAVE_DELAY_MS,
    pending: () => !ended.current && JSON.stringify(payloadNow()) !== saved.current.payload,
    save: async (ctx) => {
      const payload = payloadNow();
      const result = await putDraft(payload, ctx.signal);
      if (ctx.generation !== autosave.generation()) return;
      saved.current = { id: result.id, version: result.version, payload: JSON.stringify(payload) };
      writeLocal();
    },
    onConflict: async (ctx) => {
      // Another screen saved this draft first. What is on this screen is kept and saved over it.
      const latest = await api<{ id: string; version: number; payload: ComposerDraftPayload } | null>(
        `/vendor/products/drafts?expectedSellerId=${encodeURIComponent(sellerId)}`,
        { signal: ctx.signal },
      );
      const theirs = latest ? normalized(latest.payload, latest.payload.photoUploadIds ?? []) : EMPTY_DRAFT;
      saved.current = { id: latest?.id ?? null, version: latest?.version ?? null, payload: theirs };
      // A reload can overtake the save sent as the old page closed: that is this screen's own save.
      if (theirs !== JSON.stringify(payloadNow())) setConflictNotice(true);
    },
    classify: classifySave,
  });
  const { changed: autosaveChanged } = autosave;

  function writeLocal() {
    if (ended.current) return;
    try {
      const { form: values, photos: list } = live.current;
      window.localStorage.setItem(
        storageKey,
        serializeProductDraft({ payload: draftPayloadFrom(values, keptPhotoIds(list)), photos: previewsOf(list) }, saved.current.version, Date.now()),
      );
    } catch {
      // Private browsing or a full storage: the server draft is still kept.
    }
  }

  // What was typed but not saved yet comes back from this phone after a reload. Read after the first
  // paint: the server cannot see this device's storage.
  const [localRead, setLocalRead] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      let kept = null;
      try {
        kept = restoreProductDraft(window.localStorage.getItem(storageKey), saved.current.version, Date.now());
      } catch {
        // Storage refused: the server draft is shown.
      }
      if (kept) {
        setForm(composerFormFrom(kept.payload, indexKeys()));
        setPhotos(photosFrom(kept.photos));
      }
      setLocalRead(true);
    }, 0);
    return () => window.clearTimeout(timer);
    // Once, when the screen opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const saveable = JSON.stringify(draftPayloadFrom(form, keptPhotoIds(photos)));
  useEffect(() => {
    if (!localRead) return;
    writeLocal();
    autosaveChanged();
    // writeLocal reads the latest values through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveable, localRead, autosaveChanged]);

  // The page is being hidden or closed: what the server does not have yet leaves now, with keepalive.
  useEffect(() => {
    const send = () => {
      if (finalSending.current) return;
      autosave.final(async (ctx) => {
        finalSending.current = true;
        try {
          const payload = payloadNow();
          const result = await putDraft(payload, new AbortController().signal, true);
          if (ctx.generation !== autosave.generation()) return;
          saved.current = { id: result.id, version: result.version, payload: JSON.stringify(payload) };
          writeLocal();
        } finally {
          finalSending.current = false;
        }
      });
    };
    const hidden = () => {
      if (document.visibilityState === "hidden") send();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", send);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", send);
    };
    // The queue and the helpers read the latest values through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const set = <K extends keyof ComposerForm>(key: K, value: ComposerForm[K]) => setForm((current) => ({ ...current, [key]: value }));
  const setOption = (key: string, change: Partial<ComposerOption>) =>
    setForm((current) => ({ ...current, options: current.options.map((option) => (option.key === key ? { ...option, ...change } : option)) }));
  const kind = OPTION_KIND[form.optionLabel];

  function addOptions() {
    // The single item's price and stock become the first shade or size.
    setForm((current) => ({ ...current, hasOptions: true, options: [{ key: rowKey(), name: "", price: current.price, stock: current.stock }] }));
  }
  function singleItem() {
    setForm((current) => {
      const first = current.options[0];
      return { ...current, hasOptions: false, options: [], price: first?.price ?? current.price, stock: first?.stock ?? current.stock };
    });
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return;
    const found = composerErrors(form, keptPhotoIds(photos).length);
    setErrors(found);
    const blocker = composerBlocker(photos.map((photo) => photo.state), Object.keys(found).length);
    if (blocker) {
      setProblem(
        blocker.kind === "uploading" ? "Wait for the photos to finish uploading, then submit."
          : blocker.kind === "notSent" ? PHOTO_COPY.notSent(blocker.count)
          : "Check the details marked below, then submit again.",
      );
      window.setTimeout(() => problemRef.current?.focus(), 0);
      return;
    }
    setProblem("");
    setSubmitting(true);
    const key = newIdempotencyKey();
    try {
      // The draft is saved first, so the product is checked against the version it was made from.
      const outcome = await autosave.run(async () => {
        const body = submitBodyFrom(live.current.form, keptPhotoIds(live.current.photos));
        const link = saved.current.id ? { draftId: saved.current.id, expectedVersion: saved.current.version! } : {};
        return api<{ productId: string }>("/vendor/products", { method: "POST", idempotencyKey: key, body: { expectedSellerId: sellerId, ...link, ...body } });
      });
      if (!outcome.ok) {
        setProblem("This draft changed on another screen. Check the details, then submit again.");
        return;
      }
      ended.current = true;
      autosave.stop();
      try {
        window.localStorage.removeItem(storageKey);
      } catch {
        // Nothing was kept.
      }
      router.push("/vendor/products");
    } catch (error) {
      if (error instanceof ApiError && error.fieldErrors.length) {
        const fromServer: ComposerErrors = {};
        for (const item of error.fieldErrors) fromServer[SERVER_FIELD[item.field] ?? item.field] = item.message;
        setErrors(fromServer);
      }
      setProblem(
        isDefiniteRejection(error)
          ? error.message
          : "We could not confirm that your product was sent. Check your products before trying again.",
      );
      window.setTimeout(() => problemRef.current?.focus(), 0);
    } finally {
      setSubmitting(false);
    }
  }

  // Read with the price field (aria-describedby), not announced at every digit (T3).
  const keep = (price: string, id: string) => {
    const amount = keepAmount(price, commissionBps);
    return (
      <p id={id} className={`label-text ${styles.keepLine}`}>
        {amount === null ? PRODUCT_COPY.keepHint : <>You keep <Money amount={amount} /> after {percentFromBasisPoints(commissionBps)} BeautyBOX fee</>}
      </p>
    );
  };

  return (
    <form className={`${styles.stack} ${styles.composer}`} onSubmit={submit} noValidate aria-labelledby="composer-title">
      <h1 id="composer-title" className="page-title">{PRODUCT_COPY.newTitle}</h1>
      <p className={styles.lead}>{reviewLead}</p>
      <p className={`label-text ${styles.lead}`} role="status">
        {saveText(autosave.state)}
      </p>
      {autosave.state === "error" ? (
        <div>
          <Button variant="secondary" onClick={() => autosave.retry()}>
            Try saving again
          </Button>
        </div>
      ) : null}
      {conflictNotice ? (
        <Notice tone="warning" role="status" title="This draft was also open on another screen">
          <p>What you see here is kept and saved.</p>
        </Notice>
      ) : null}
      {problem ? (
        <div ref={problemRef} tabIndex={-1} className={styles.focusTarget}>
          <Notice tone="danger" role="alert" title={problem} />
        </div>
      ) : null}

      <section className={styles.fieldset} aria-labelledby="composer-photos">
        <h2 id="composer-photos" className="section-title">Photos</h2>
        <PhotoPicker photos={photos} setPhotos={setPhotos} expectedSellerId={sellerId} disabled={submitting} error={errors.photos} />
      </section>

      <section className={styles.fieldset} aria-labelledby="composer-details">
        <h2 id="composer-details" className="section-title">Details</h2>
        <TextField id="title" label="Product name" maxLength={TEXT_LIMITS.title} value={form.title} onChange={(e) => set("title", e.target.value)} error={errors.title} />
        <div className={styles.field}>
          <label htmlFor="categoryId" className="label-text u-w-500">Category</label>
          <select
            id="categoryId"
            className={styles.select}
            value={form.categoryId}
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
        <TextField id="brand" label="Brand" maxLength={TEXT_LIMITS.brand} value={form.brand} onChange={(e) => set("brand", e.target.value)} error={errors.brand} />
        <TextAreaField
          id="description"
          label="Description"
          rows={4}
          maxLength={TEXT_LIMITS.description}
          value={form.description}
          onChange={(e) => set("description", e.target.value)}
          error={errors.description}
          help="What it is, who it is for and how to use it."
        />
      </section>

      <section className={styles.fieldset} aria-labelledby="composer-price">
        <h2 id="composer-price" className="section-title">Price and stock</h2>
        {!form.hasOptions ? (
          <>
            <p className={styles.subheading}>Single item</p>
            <div className={styles.twoUp}>
              <div className={styles.field}>
                <TextField id="price" label="Price (RWF)" inputMode="numeric" autoComplete="off" value={form.price} onChange={(e) => set("price", e.target.value)} error={errors.price}
                  aria-describedby={[errors.price ? "price-error" : "", "price-keep"].filter(Boolean).join(" ")} />
                {keep(form.price, "price-keep")}
              </div>
              <TextField id="stock" label="Quantity in stock" inputMode="numeric" autoComplete="off" value={form.stock} onChange={(e) => set("stock", e.target.value)} error={errors.stock} />
            </div>
            <div>
              <Button variant="secondary" onClick={addOptions}>
                <Plus size={18} aria-hidden="true" /> Add shades or sizes
              </Button>
            </div>
          </>
        ) : (
          <>
            <fieldset className={styles.plainFieldset}>
              <legend className={styles.subheading}>This product comes in</legend>
              {(["Shade", "Size"] as const).map((value) => (
                <label key={value} className={styles.choice}>
                  <input type="radio" name="optionLabel" checked={form.optionLabel === value} onChange={() => set("optionLabel", value)} />
                  <span>Different {OPTION_KIND[value].many}</span>
                </label>
              ))}
            </fieldset>
            {errors.options ? <p className="label-text u-danger">{errors.options}</p> : null}
            <ol className={styles.optionList}>
              {form.options.map((option, index) => {
                const name = `${kind.one} ${index + 1}`;
                return (
                  <li key={option.key} className={styles.docCard}>
                    <TextField id={optionFieldId(option.key, "name")} label={name} maxLength={TEXT_LIMITS.option} value={option.name}
                      onChange={(e) => setOption(option.key, { name: e.target.value })} error={errors[optionFieldId(option.key, "name")]} />
                    <div className={styles.twoUp}>
                      <div className={styles.field}>
                        <TextField id={optionFieldId(option.key, "price")} label={`${name} price (RWF)`} inputMode="numeric" autoComplete="off" value={option.price}
                          onChange={(e) => setOption(option.key, { price: e.target.value })} error={errors[optionFieldId(option.key, "price")]}
                          aria-describedby={[errors[optionFieldId(option.key, "price")] ? `${optionFieldId(option.key, "price")}-error` : "", `${optionFieldId(option.key, "price")}-keep`].filter(Boolean).join(" ")} />
                        {keep(option.price, `${optionFieldId(option.key, "price")}-keep`)}
                      </div>
                      <TextField id={optionFieldId(option.key, "stock")} label={`${name} quantity in stock`} inputMode="numeric" autoComplete="off" value={option.stock}
                        onChange={(e) => setOption(option.key, { stock: e.target.value })} error={errors[optionFieldId(option.key, "stock")]} />
                    </div>
                    {form.options.length > 1 ? (
                      <div>
                        <Button variant="secondary" onClick={() => setForm((current) => ({ ...current, options: current.options.filter((item) => item.key !== option.key) }))}>
                          Remove {name.toLowerCase()}
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ol>
            <div className={styles.actions}>
              <Button variant="secondary" onClick={() => setForm((current) => ({ ...current, options: [...current.options, { key: rowKey(), name: "", price: "", stock: "" }] }))}>
                <Plus size={18} aria-hidden="true" /> Add another {kind.one.toLowerCase()}
              </Button>
              <Button variant="quiet" onClick={singleItem}>
                Sell as a single item
              </Button>
            </div>
          </>
        )}
      </section>

      <section className={styles.fieldset} aria-labelledby="composer-codes">
        <h2 id="composer-codes" className="section-title">Link and code</h2>
        <dl className={styles.facts}>
          <div><dt>{PRODUCT_COPY.shopLink}</dt><dd>{PRODUCT_COPY.madeOnSubmit}</dd></div>
          <div><dt>{PRODUCT_COPY.productCode}</dt><dd>{PRODUCT_COPY.madeOnSubmit}</dd></div>
        </dl>
      </section>

      <div className={styles.actions}>
        <Button type="submit" busy={submitting} busyLabel={submitBusyLabel}>
          Submit
        </Button>
      </div>
    </form>
  );
}
