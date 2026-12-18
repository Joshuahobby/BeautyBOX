import { SELLER_DRAFT_MAX_AGE_MS, SELLER_DRAFT_PREFIX } from "./seller-draft";
import { slugFrom } from "./vendor-onboarding-form";

export const MAX_PRODUCT_PHOTOS = 5;
export const PRODUCT_PHOTO_MAX_EDGE = 1200;

export function productLinkFrom(title: string, suffix: string): string {
  return (slugFrom(title) || "product") + "-" + suffix.toLowerCase();
}

export function productCodeFrom(shopSlug: string, suffix: string): string {
  const prefix = slugFrom(shopSlug).replaceAll("-", "").slice(0, 4) || "SHOP";
  return (prefix + "-" + suffix).toUpperCase();
}

export function keepAfterFee(priceRwf: bigint, commissionBps: number): bigint {
  return priceRwf - (priceRwf * BigInt(commissionBps) + 5000n) / 10000n;
}

// ---- The product composer (/vendor/products/new) ----
// What the seller types is kept as text, so a half-typed price survives a reload. The draft sent to
// the server and the product submitted are built from it here, apart from the screen, so the rules
// are covered by unit tests.

export const MAX_STOCK = 2_147_483_647;
export const TEXT_LIMITS = { title: 180, brand: 120, description: 12000, option: 80 } as const;

export type OptionLabel = "Shade" | "Size";
export type ComposerOption = { key: string; name: string; price: string; stock: string };
export type ComposerForm = {
  title: string;
  brand: string;
  description: string;
  categoryId: string;
  price: string;
  stock: string;
  /** False: "Single item", one price and one stock count. True: shades or sizes. */
  hasOptions: boolean;
  optionLabel: OptionLabel;
  options: ComposerOption[];
};

export const emptyComposerForm = (): ComposerForm => ({
  title: "", brand: "", description: "", categoryId: "", price: "", stock: "",
  hasOptions: false, optionLabel: "Shade", options: [],
});

/** The draft as the server keeps it (PUT /vendor/products/drafts). */
export type ComposerDraftPayload = {
  title?: string;
  brand?: string;
  description?: string;
  categoryId?: string;
  photoUploadIds?: string[];
  priceRwf?: number | null;
  stock?: number | null;
  optionLabel?: OptionLabel;
  variants?: { name?: string; priceRwf?: number | null; stock?: number | null }[];
};

/** A whole number as a seller types it: spaces and commas are allowed ("15,000"). Null otherwise. */
export function wholeNumber(text: string, max = Number.MAX_SAFE_INTEGER): number | null {
  const digits = text.replace(/[\s,]/g, "");
  if (!/^\d{1,16}$/.test(digits)) return null;
  const value = Number(digits);
  return value <= max ? value : null;
}

const price = (text: string) => {
  const value = wholeNumber(text);
  return value && value > 0 ? value : null;
};
const stockCount = (text: string) => wholeNumber(text, MAX_STOCK);
const shown = (value: number | null | undefined) => (value === null || value === undefined ? "" : String(value));

export function draftPayloadFrom(form: ComposerForm, photoUploadIds: string[]): ComposerDraftPayload {
  return {
    title: form.title.slice(0, TEXT_LIMITS.title),
    brand: form.brand.slice(0, TEXT_LIMITS.brand),
    description: form.description.slice(0, TEXT_LIMITS.description),
    categoryId: form.categoryId,
    photoUploadIds: photoUploadIds.slice(0, MAX_PRODUCT_PHOTOS),
    priceRwf: price(form.price),
    stock: stockCount(form.stock),
    optionLabel: form.optionLabel,
    variants: form.hasOptions
      ? form.options.map((option) => ({ name: option.name.slice(0, TEXT_LIMITS.option), priceRwf: price(option.price), stock: stockCount(option.stock) }))
      : [],
  };
}

export function composerFormFrom(payload: ComposerDraftPayload | null | undefined, newKey: () => string): ComposerForm {
  const form = emptyComposerForm();
  if (!payload) return form;
  const variants = payload.variants ?? [];
  return {
    ...form,
    title: payload.title ?? "",
    brand: payload.brand ?? "",
    description: payload.description ?? "",
    categoryId: payload.categoryId ?? "",
    price: shown(payload.priceRwf),
    stock: shown(payload.stock),
    optionLabel: payload.optionLabel === "Size" ? "Size" : "Shade",
    hasOptions: variants.length > 0,
    options: variants.map((variant) => ({ key: newKey(), name: variant.name ?? "", price: shown(variant.priceRwf), stock: shown(variant.stock) })),
  };
}

/** Field ids used for errors: "title", "categoryId", "brand", "description", "photos", "price", "stock", "option-<key>-name" and so on. */
export type ComposerErrors = Record<string, string>;

export const optionFieldId = (key: string, part: "name" | "price" | "stock") => `option-${key}-${part}`;

const PRICE_ERROR = "Enter the price in whole Rwandan francs, for example 15000.";
const STOCK_ERROR = "Enter how many you have, for example 3. Enter 0 if you have none yet.";

/** What must be fixed before the product can be sent for review, in the order the fields appear. */
export function composerErrors(form: ComposerForm, photoCount: number): ComposerErrors {
  const errors: ComposerErrors = {};
  if (photoCount < 1) errors.photos = "Add at least one photo.";
  if (!form.title.trim()) errors.title = "Enter the product name.";
  if (!form.categoryId) errors.categoryId = "Choose a category.";
  if (!form.brand.trim()) errors.brand = "Enter the brand.";
  if (!form.description.trim()) errors.description = "Describe the product.";
  if (!form.hasOptions) {
    if (price(form.price) === null) errors.price = PRICE_ERROR;
    if (stockCount(form.stock) === null) errors.stock = STOCK_ERROR;
    return errors;
  }
  const kind = form.optionLabel === "Size" ? "size" : "shade";
  if (form.options.length === 0) errors.options = `Add at least one ${kind}.`;
  const seen = new Set<string>();
  for (const option of form.options) {
    const name = option.name.trim().toLowerCase();
    if (!name) errors[optionFieldId(option.key, "name")] = `Enter a name for this ${kind}.`;
    else if (seen.has(name)) errors[optionFieldId(option.key, "name")] = `Each ${kind} needs a different name.`;
    seen.add(name);
    if (price(option.price) === null) errors[optionFieldId(option.key, "price")] = PRICE_ERROR;
    if (stockCount(option.stock) === null) errors[optionFieldId(option.key, "stock")] = STOCK_ERROR;
  }
  return errors;
}

export type SubmitBody = {
  title: string;
  brand: string;
  description: string;
  categoryId: string;
  photoUploadIds: string[];
  priceRwf?: number;
  stock?: number;
  optionLabel?: OptionLabel;
  variants?: { name: string; priceRwf: number; stock: number }[];
};

export type ComposerBlocker = { kind: "uploading" } | { kind: "notSent"; count: number } | { kind: "details" };

/**
 * Why the composer cannot submit yet, or null when it can. A photo that failed to upload is never
 * dropped silently: the seller retries or removes it first, so a missing label photo cannot cost a
 * rejection. The field errors stay marked on the form either way.
 */
export function composerBlocker(photoStates: readonly string[], fieldErrorCount: number): ComposerBlocker | null {
  if (photoStates.some((state) => state !== "done" && state !== "failed")) return { kind: "uploading" };
  const notSent = photoStates.filter((state) => state === "failed").length;
  if (notSent > 0) return { kind: "notSent", count: notSent };
  return fieldErrorCount > 0 ? { kind: "details" } : null;
}

/** The product to send for review. Only call it when composerErrors() is empty. */
export function submitBodyFrom(form: ComposerForm, photoUploadIds: string[]): SubmitBody {
  const text = {
    title: form.title.trim(), brand: form.brand.trim(), description: form.description.trim(),
    categoryId: form.categoryId, photoUploadIds,
  };
  if (!form.hasOptions) return { ...text, priceRwf: price(form.price)!, stock: stockCount(form.stock)! };
  return {
    ...text,
    optionLabel: form.optionLabel,
    variants: form.options.map((option) => ({ name: option.name.trim(), priceRwf: price(option.price)!, stock: stockCount(option.stock)! })),
  };
}

/** The live line under a price: "You keep RWF 13,500 after 10% BeautyBOX fee". Null until a price is typed. */
export function keepAmount(priceText: string, commissionBps: number): number | null {
  const value = price(priceText);
  return value === null ? null : Number(keepAfterFee(BigInt(value), commissionBps));
}

// ---- The composer's copy on this device ----
// Kept under the seller-draft prefix, so signing out removes it with the application copy
// (clearSellerDrafts). It holds the product details and photo previews only: nothing private.

export const productDraftKey = (sellerId: string, membershipId: string) => `${SELLER_DRAFT_PREFIX}product:${sellerId}:${membershipId}`;

export type PhotoPreview = { uploadId: string; url: string };
export type LocalProductDraft = { payload: ComposerDraftPayload; photos: PhotoPreview[] };

/** `version` is the server draft's version the values were typed on top of (null before the first save). */
export function serializeProductDraft(draft: LocalProductDraft, version: number | null, nowMs: number): string {
  return JSON.stringify({ version, savedAt: nowMs, payload: draft.payload, photos: draft.photos.slice(0, MAX_PRODUCT_PHOTOS) });
}

const isText = (value: unknown, max: number) => value === undefined || (typeof value === "string" && value.length <= max);
const isCount = (value: unknown) => value === undefined || value === null || (Number.isSafeInteger(value) && (value as number) >= 0);

function isPayload(value: unknown): value is ComposerDraftPayload {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  const variants = item.variants;
  return (
    isText(item.title, TEXT_LIMITS.title) && isText(item.brand, TEXT_LIMITS.brand) &&
    isText(item.description, TEXT_LIMITS.description) && isText(item.categoryId, 36) &&
    isCount(item.priceRwf) && isCount(item.stock) &&
    (item.optionLabel === undefined || item.optionLabel === "Shade" || item.optionLabel === "Size") &&
    (variants === undefined || (Array.isArray(variants) && variants.length <= 100 && variants.every((variant) =>
      !!variant && typeof variant === "object" && isText((variant as Record<string, unknown>).name, TEXT_LIMITS.option) &&
      isCount((variant as Record<string, unknown>).priceRwf) && isCount((variant as Record<string, unknown>).stock))))
  );
}

const isPreview = (value: unknown): value is PhotoPreview =>
  !!value && typeof value === "object" &&
  typeof (value as PhotoPreview).uploadId === "string" && /^[0-9a-f-]{36}$/.test((value as PhotoPreview).uploadId) &&
  typeof (value as PhotoPreview).url === "string" && (value as PhotoPreview).url.length <= 1000;

/**
 * The copy to put back, or null. It is used only while the server draft is still the one it was
 * typed on: once that moves on (a save that arrived, another screen, a submission), the server wins.
 */
export function restoreProductDraft(raw: string | null, version: number | null, nowMs: number): LocalProductDraft | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; savedAt?: unknown; payload?: unknown; photos?: unknown } | null;
    if (!parsed || parsed.version !== version || typeof parsed.savedAt !== "number") return null;
    if (nowMs - parsed.savedAt > SELLER_DRAFT_MAX_AGE_MS || !isPayload(parsed.payload)) return null;
    if (!Array.isArray(parsed.photos) || parsed.photos.length > MAX_PRODUCT_PHOTOS || !parsed.photos.every(isPreview)) return null;
    return { payload: parsed.payload, photos: parsed.photos };
  } catch {
    return null;
  }
}
