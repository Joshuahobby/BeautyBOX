"use client";

import Link from "next/link";
import { ArrowLeft, ImagePlus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import {
  PUBLICATION_CHECK_ACTION,
  PUBLISH_STATE_LABEL,
} from "@/components/staff/labels";
import {
  api,
  ApiError,
  isDefiniteRejection,
  newIdempotencyKey,
} from "@/lib/api-client";
import { productDraftInput } from "@/server/http/staff-schemas";
import type { StaffProductView } from "@/modules/catalog/admin";
import type { ProductStockLot } from "@/modules/inventory/admin";
import { ProductStock } from "./ProductStock";
import styles from "@/components/staff/Staff.module.css";
import editor from "./ProductEditor.module.css";
import { uploadStaffPhoto } from "@/lib/staff-photo-upload";
import type { StaffCategory } from "./category-options";

type VariantRow = {
  id: string | null;
  sku: string;
  shade: string;
  size: string;
  /** Other attributes (for example colour or length from an import), kept and editable. */
  extra: Record<string, string>;
  priceRwf: string;
  isActive: boolean;
  /** Counted stock at the shop; null for a variant not saved yet. */
  available: number | null;
};
type MediaRow = {
  storageKey: string;
  alt: string;
  variantId: string | null;
  url: string;
  reviewState: string;
};
type Fields = {
  title: string;
  slug: string;
  brand: string;
  categoryId: string;
  description: string;
  contentReviewed: boolean;
  imageRights: boolean;
};
type PublicationState = "PUBLISHED" | "DRAFT" | "ARCHIVED";

const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];
const NEW_VARIANT: VariantRow = {
  id: null,
  sku: "",
  shade: "",
  size: "",
  extra: {},
  priceRwf: "",
  isActive: true,
  available: null,
};

const PUBLICATION_SUCCESS: Record<PublicationState, string> = {
  PUBLISHED: "Published. The product is in the shop.",
  DRAFT: "Returned to draft. The product is not in the shop.",
  ARCHIVED: "Archived. The product is not in the shop.",
};

/** A web address from a product name: lowercase letters, digits and single hyphens. */
function slugify(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120)
    .replace(/-+$/g, "");
}

const humanizeKey = (key: string) => {
  const words = key.replace(/([A-Z])/g, " $1").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const variantRows = (p: StaffProductView): VariantRow[] =>
  p.variants.map((v) => {
    const { shade = "", size = "", ...extra } = v.attributes;
    return {
      id: v.id,
      sku: v.sku,
      shade,
      size,
      extra,
      priceRwf: String(v.priceRwf),
      isActive: v.isActive,
      available: v.available,
    };
  });

const mediaRows = (p: StaffProductView): MediaRow[] =>
  p.media
    .filter((m) => m.reviewState !== "REJECTED")
    .map(({ storageKey, alt, variantId, url, reviewState }) => ({
      storageKey,
      alt,
      variantId,
      url,
      reviewState,
    }));

const fieldsOf = (p: StaffProductView): Fields => ({
  title: p.product.title,
  slug: p.product.slug,
  brand: p.product.brand,
  categoryId: p.categoryId,
  description: p.product.description,
  contentReviewed: p.contentReviewed,
  imageRights: p.imageRightsConfirmed,
});

/** The request body for a save. The same function builds the saved version for comparison. */
function toDraft(
  fields: Fields,
  variants: VariantRow[],
  media: MediaRow[],
  isSynthetic: boolean,
) {
  return {
    title: fields.title,
    slug: fields.slug,
    brand: fields.brand,
    categoryId: fields.categoryId,
    description: fields.description,
    variants: variants.map((v) => ({
      id: v.id,
      sku: v.sku.trim().toUpperCase(),
      attributes: Object.fromEntries(
        Object.entries({ ...v.extra, shade: v.shade, size: v.size })
          .map(([key, value]) => [key, value.trim()] as const)
          .filter(([, value]) => value)
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
      priceRwf: Number(v.priceRwf),
      isActive: v.isActive,
    })),
    media: media.map(({ storageKey, alt, variantId }, sortOrder) => ({
      storageKey,
      alt: alt.trim(),
      variantId,
      sortOrder,
    })),
    contentReviewed: fields.contentReviewed,
    imageRightsConfirmed: fields.imageRights,
    isSynthetic,
  };
}

/** "variants.1.priceRwf" → "Variant 2, price". */
function fieldLabel(path: string, variants: VariantRow[]): string {
  const parts = path.replace(/^draft\./, "").split(".");
  const names: Record<string, string> = {
    title: "Product name",
    slug: "Web address",
    brand: "Brand",
    categoryId: "Category",
    description: "Description",
    sku: "SKU",
    priceRwf: "price",
    attributes: "details",
    alt: "description",
    storageKey: "file",
  };
  if (parts[0] === "variants" && parts[1] !== undefined) {
    const sku = variants[Number(parts[1])]?.sku.trim();
    return `Variant ${Number(parts[1]) + 1}${sku ? ` (${sku.toUpperCase()})` : ""}${parts[2] ? `, ${names[parts[2]] ?? parts[2]}` : ""}`;
  }
  if (parts[0] === "media" && parts[1] !== undefined)
    return `Photo ${Number(parts[1]) + 1}${parts[2] ? `, ${names[parts[2]] ?? parts[2]}` : ""}`;
  return names[parts[0] ?? ""] ?? path;
}

/** A04 product form: draft first, explicit review flags, unique SKUs, publication checks from the server. */
export function ProductEditor({
  categories,
  product,
  stockLots,
  stockPermissions,
  suppliers,
}: {
  categories: StaffCategory[];
  product: StaffProductView | null;
  stockLots: ProductStockLot[];
  stockPermissions: { canReceive: boolean; canAdjust: boolean };
  suppliers: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [fields, setFields] = useState<Fields>(
    product
      ? fieldsOf(product)
      : {
          title: "",
          slug: "",
          brand: "",
          categoryId: categories[0]?.id ?? "",
          description: "",
          contentReviewed: false,
          imageRights: false,
        },
  );
  // A new product's web address follows its name until staff edit the address themselves.
  const [slugEdited, setSlugEdited] = useState(product !== null);
  const [variants, setVariants] = useState<VariantRow[]>(
    product ? variantRows(product) : [NEW_VARIANT],
  );
  const [media, setMedia] = useState<MediaRow[]>(
    product ? mediaRows(product) : [],
  );
  const [photo, setPhoto] = useState<File | null>(null);
  const [photoAlt, setPhotoAlt] = useState("");
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    tone: "success" | "danger";
    text: string;
    fields?: string[];
  } | null>(null);
  const intent = useRef<{
    key: string;
    endpoint: string;
    method: "POST" | "PUT";
    body: unknown;
    success: string;
    create: boolean;
    isDraft: boolean;
  } | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [stockPending, setStockPending] = useState<string | null>(null);
  const [stockNavigationBlocked, setStockNavigationBlocked] = useState(false);
  const [conflict, setConflict] = useState(false);
  // Advance only from a confirmed own response. An unrelated route refresh must
  // not pair stale entered fields with somebody else's newer product version.
  const [baseVersion, setBaseVersion] = useState(product?.version ?? 0);
  const [lastSaved, setLastSaved] = useState(product);

  const isSynthetic = product?.isSynthetic ?? false;
  const draft = () => toDraft(fields, variants, media, isSynthetic);
  // Publishing acts on the saved version only, so it is refused while the form differs (RF-28).
  const dirty = lastSaved
    ? JSON.stringify(draft()) !==
      JSON.stringify(
        toDraft(
          fieldsOf(lastSaved),
          variantRows(lastSaved),
          mediaRows(lastSaved),
          lastSaved.isSynthetic,
        ),
      )
    : true;
  const changed = lastSaved
    ? dirty
    : Boolean(
        fields.title.trim() ||
        fields.brand.trim() ||
        fields.description.trim() ||
        fields.categoryId !== (categories[0]?.id ?? "") ||
        media.length ||
        variants.some((v) => v.sku.trim() || v.priceRwf),
      );
  const state = lastSaved?.publishState ?? null;
  const archived = state === "ARCHIVED";
  const locked =
    busy ||
    uploading ||
    uncertain ||
    conflict ||
    archived ||
    stockPending !== null;
  const selectedCategory = categories.find((category) => category.id === fields.categoryId);
  const categoryById = new Map(categories.map((category) => [category.id, category]));
  const ancestry = (category: StaffCategory) => {
    const path = [category];
    const seen = new Set([category.id]);
    let parent = category.parentId ? categoryById.get(category.parentId) : undefined;
    while (parent && !seen.has(parent.id)) {
      path.unshift(parent);
      seen.add(parent.id);
      parent = parent.parentId ? categoryById.get(parent.parentId) : undefined;
    }
    return path;
  };
  const selectedPath = selectedCategory ? ancestry(selectedCategory) : [];
  const rootId = selectedPath[0]?.id ?? "";
  const roots = categories.filter((category) => ancestry(category).length === 1);
  const children = categories.filter((category) => category.id !== rootId && ancestry(category)[0]?.id === rootId);
  const categoryLabel = (category: StaffCategory) =>
    `${category.title}${category.isPublished ? "" : " (hidden in shop)"}`;

  // Warn before leaving the page with unsaved changes (a reload, a closed tab or a typed address).
  useEffect(() => {
    if (!changed && !stockPending) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [changed, stockPending]);

  useEffect(() => {
    if (!stockPending) return;
    const blockNavigation = (event: MouseEvent) => {
      if (
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const target =
        event.target instanceof Element
          ? event.target.closest("a[href]")
          : null;
      if (
        !(target instanceof HTMLAnchorElement) ||
        target.target === "_blank" ||
        target.hasAttribute("download")
      )
        return;
      const next = new URL(target.href, window.location.href);
      if (
        next.origin === window.location.origin &&
        next.pathname === window.location.pathname &&
        next.search === window.location.search &&
        next.hash
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      setStockNavigationBlocked(true);
    };
    document.addEventListener("click", blockNavigation, true);
    return () => document.removeEventListener("click", blockNavigation, true);
  }, [stockPending]);

  const setField = <K extends keyof Fields>(key: K, value: Fields[K]) =>
    setFields((f) => ({ ...f, [key]: value }));

  function focusField(path: PropertyKey[]) {
    path = path.map(String);
    const id =
      path[0] === "variants"
        ? `v-${path[2] === "priceRwf" ? "price" : path[2] === "attributes" ? "sku" : String(path[2])}-${String(path[1])}`
        : path[0] === "media"
          ? `m-alt-${String(path[1])}`
          : `p-${path[0] === "categoryId" ? "category" : String(path[0])}`;
    document.getElementById(id)?.focus();
  }

  async function sendIntent() {
    if (busy || !intent.current) return;
    setBusy(true);
    setMessage(null);
    const original = intent.current;
    try {
      const saved = await api<StaffProductView>(original.endpoint, {
        method: original.method,
        idempotencyKey: original.key,
        body: original.body,
      });
      intent.current = null;
      setUncertain(false);
      setMessage({ tone: "success", text: original.success });
      setBaseVersion(saved.version);
      setLastSaved(saved);
      if (original.isDraft) {
        // Next refresh preserves client state. Adopt assigned IDs before another
        // save, otherwise a newly added variant is submitted again as a new SKU.
        setFields(fieldsOf(saved));
        setSlugEdited(true);
        setVariants(variantRows(saved));
        setMedia(mediaRows(saved));
      } else {
        setReason("");
      }
      if (original.create) router.replace(`/staff/catalog/${saved.product.id}`);
      router.refresh();
    } catch (e) {
      if (isDefiniteRejection(e)) {
        intent.current = null;
        setUncertain(false);
        setConflict(e.code === "VERSION_CONFLICT");
        if (e.fieldErrors[0])
          focusField(e.fieldErrors[0].field.replace(/^draft\./, "").split("."));
      } else setUncertain(true);
      setMessage({
        tone: "danger",
        text: e instanceof ApiError ? e.message : "Something went wrong.",
        fields:
          e instanceof ApiError
            ? e.fieldErrors.map((f) =>
                f.field === "publication"
                  ? (PUBLICATION_CHECK_ACTION[f.message] ?? f.message)
                  : `${fieldLabel(f.field, variants)}: ${f.message}`,
              )
            : [],
      });
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (busy || conflict || uncertain || archived || stockPending) return;
    const payload = draft();
    const parsed = productDraftInput.safeParse(payload);
    if (!parsed.success) {
      setMessage({
        tone: "danger",
        text: "Check the product details. Your entries have been kept.",
        fields: parsed.error.issues.map(
          (i) => `${fieldLabel(i.path.join("."), variants)}: ${i.message}`,
        ),
      });
      focusField(parsed.error.issues[0]?.path ?? []);
      return;
    }
    intent.current = {
      key: newIdempotencyKey(),
      endpoint: product
        ? `/staff/products/${product.product.id}`
        : "/staff/products",
      method: product ? "PUT" : "POST",
      body: product
        ? { expectedVersion: baseVersion, draft: payload }
        : payload,
      success: "Saved.",
      create: !product,
      isDraft: true,
    };
    await sendIntent();
  }

  async function publication(next: PublicationState) {
    if (!product || busy || conflict || uncertain) return;
    if (!reason.trim()) {
      setMessage({
        tone: "danger",
        text: "Give a reason. It is recorded in the audit trail.",
      });
      document.getElementById("p-reason")?.focus();
      return;
    }
    intent.current = {
      key: newIdempotencyKey(),
      endpoint: `/staff/products/${product.product.id}/publication`,
      method: "POST",
      body: {
        expectedVersion: baseVersion,
        state: next,
        reason: reason.trim(),
      },
      success: PUBLICATION_SUCCESS[next],
      create: false,
      isDraft: false,
    };
    await sendIntent();
  }

  const update = (i: number, patch: Partial<VariantRow>) =>
    setVariants((rows) =>
      rows.map((r, j) => (j === i ? { ...r, ...patch } : r)),
    );

  const moveMedia = (i: number, by: -1 | 1) =>
    setMedia((rows) => {
      const j = i + by;
      if (j < 0 || j >= rows.length) return rows;
      const next = [...rows];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });

  async function addPhoto() {
    if (locked) return;
    setPhotoError(null);
    if (
      !photo ||
      !PHOTO_TYPES.includes(photo.type) ||
      photo.size > 10_000_000
    ) {
      setPhotoError(
        !photo
          ? "Choose a JPEG, PNG or WebP photo."
          : !PHOTO_TYPES.includes(photo.type)
            ? "Use a JPEG, PNG or WebP photo."
            : "Photos must be 10 MB or smaller.",
      );
      fileInput.current?.focus();
      return;
    }
    if (!photoAlt.trim()) {
      setPhotoError("Describe the photo for people who cannot see it.");
      document.getElementById("m-alt-new")?.focus();
      return;
    }
    setUploading(true);
    try {
      const result = await uploadStaffPhoto(photo, photoAlt.trim());
      if ("rejected" in result) {
        setPhotoError(result.rejected);
      } else {
        setMedia((rows) => [
          ...rows,
          {
            storageKey: result.storageKey,
            alt: photoAlt.trim(),
            variantId: null,
            url: result.url,
            reviewState: "PENDING",
          },
        ]);
        setPhoto(null);
        setPhotoAlt("");
        if (fileInput.current) fileInput.current.value = "";
      }
    } catch (e) {
      setPhotoError(
        e instanceof ApiError ? e.message : "The photo could not be uploaded.",
      );
    } finally {
      setUploading(false);
    }
  }

  const savedVariants = variants.filter(
    (v): v is VariantRow & { id: string } => v.id !== null,
  );
  const variantName = (v: VariantRow) =>
    [v.sku.toUpperCase(), v.shade, v.size, ...Object.values(v.extra)]
      .filter(Boolean)
      .join(" · ");
  // Stock changes refresh the server projection without changing the product's
  // content version. Use the refreshed checks only for the version being edited.
  const errors =
    product && lastSaved && product.version === baseVersion
      ? product.publicationErrors
      : (lastSaved?.publicationErrors ?? []);

  return (
    <div className={`${styles.stack} ${editor.editor}`}>
      <Link className={editor.backLink} href="/staff/catalog">
        <ArrowLeft size={16} aria-hidden="true" /> Back to catalog
      </Link>
      <div className={editor.heading}>
        <div>
          <h1 className="page-title">
            {product
              ? fields.title.trim() || lastSaved?.product.title || "Product"
              : "New product draft"}
          </h1>
          <p className={editor.intro}>
            Add the details customers need to find and choose this product.
          </p>
        </div>
        <span className={editor.stateBadge}>
          {state ? PUBLISH_STATE_LABEL[state] : "Draft"}
        </span>
        {state === "PUBLISHED" && lastSaved ? (
          <a
            href={`/products/${lastSaved.product.slug}`}
            target="_blank"
            rel="noopener"
          >
            View in the shop (opens in a new tab)
          </a>
        ) : null}
      </div>
      {lastSaved && state ? (
        <Notice
          tone={archived ? "info" : errors.length ? "warning" : "success"}
          title={
            archived
              ? "Archived: not in the shop."
              : state === "PUBLISHED"
                ? errors.length
                  ? "In the shop, but some checks no longer pass."
                  : "In the shop. All publication checks pass."
                : errors.length
                  ? `Draft: ${errors.length === 1 ? "1 step" : `${errors.length} steps`} before it can be published.`
                  : "Draft: ready to publish."
          }
        >
          {archived ? (
            <p>
              Return it to draft (under Publication, below) to edit or publish
              it again. Its order history is kept.
            </p>
          ) : errors.length ? (
            <ul className="u-m-0 u-indent">
              {errors.map((e) => (
                <li key={e}>{PUBLICATION_CHECK_ACTION[e] ?? e}</li>
              ))}
            </ul>
          ) : null}
          {lastSaved.isSynthetic && !errors.includes("SYNTHETIC_RECORD") ? (
            <p>This is a demo/reference record and can never be published.</p>
          ) : null}
        </Notice>
      ) : null}
      {message ? (
        <Notice
          tone={message.tone}
          title={message.text}
          role={message.tone === "danger" ? "alert" : "status"}
        >
          {message.fields?.length ? (
            <ul className="u-m-0 u-indent">
              {message.fields.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          ) : null}
        </Notice>
      ) : null}
      {uncertain ? (
        <Notice tone="warning" title="Outcome not confirmed" role="status">
          <p>
            Your original product request is kept and editing is locked until
            its outcome is confirmed.
          </p>
          <Button onClick={() => void sendIntent()} busy={busy}>
            Check product outcome
          </Button>
        </Notice>
      ) : null}
      {conflict ? (
        <Notice
          tone="warning"
          title="This record changed. Reload before making another change."
        >
          <Button onClick={() => window.location.reload()}>
            Reload the record
          </Button>
        </Notice>
      ) : null}
      {stockPending && stockNavigationBlocked ? (
        <Notice
          tone="warning"
          title="Check the stock outcome before leaving this page."
          role="alert"
        />
      ) : null}
      <div className={editor.workbench}>
        <aside className={editor.sidebar} aria-label="Product overview">
          <div className={editor.sidebarInner}>
            <fieldset className={editor.categoryCard} disabled={locked}>
              <legend className="visually-hidden">Product category</legend>
              <div className={editor.cardHeading}>
                <div>
                  <h2>Product category</h2>
                  <p>Help shoppers find this product.</p>
                </div>
                <Link href="/staff/catalog/categories" target="_blank">Manage<span className="visually-hidden"> categories (opens in a new tab)</span></Link>
              </div>
              <div className={styles.fieldStack}>
                <label htmlFor="p-category" className="label-text u-w-500">Category</label>
                <select id="p-category" value={rootId} onChange={(e) => setField("categoryId", e.target.value)} className={styles.selectField}>
                  {!rootId && <option value="">Choose a category</option>}
                  {roots.map((category) => <option key={category.id} value={category.id}>{categoryLabel(category)}</option>)}
                </select>
              </div>
              <div className={styles.fieldStack}>
                <label htmlFor="p-subcategory" className="label-text u-w-500">Subcategory <span className={editor.optional}>(optional)</span></label>
                <select id="p-subcategory" value={selectedPath.length > 1 ? fields.categoryId : ""} onChange={(e) => setField("categoryId", e.target.value || rootId)} className={styles.selectField} disabled={!children.length}>
                  <option value="">{children.length ? "No subcategory" : "No subcategories available"}</option>
                  {children.map((category) => <option key={category.id} value={category.id}>{ancestry(category).slice(1).map(categoryLabel).join(" › ")}</option>)}
                </select>
              </div>
              <p className={editor.categoryHelp}>The product is listed in the selected {selectedPath.length > 1 ? "subcategory" : "category"}.</p>
            </fieldset>
            <div className={editor.previewCard} aria-label="Product preview">
              <div className={editor.previewHeading}>
                <h2>Product preview</h2>
                <span>Draft view</span>
              </div>
              <div className={editor.previewImage}>
                {media[0] ? <img src={media[0].url} alt={media[0].alt} /> : <div><ImagePlus size={25} aria-hidden="true" /><span>Your main photo will appear here</span></div>}
              </div>
              <div className={editor.previewDetails}>
                <span>{fields.brand.trim() || "Brand"}</span>
                <strong>{fields.title.trim() || "Product name"}</strong>
                <small>{selectedCategory ? categoryLabel(selectedCategory) : "Choose a category"}</small>
              </div>
            </div>
            <h2>Product overview</h2>
            <p>Jump to a section as you work.</p>
            <nav aria-label="Product sections" className={editor.sectionNav}>
              <a href="#product-information">
                <span>Product information</span>
              </a>
              <a href="#product-variants">
                <span>Variants</span>
                <span className={editor.navCount}>{variants.length}</span>
              </a>
              <a href="#product-stock">
                <span>Stock</span>
              </a>
              <a href="#product-photos">
                <span>Product photos</span>
                <span className={editor.navCount}>{media.length}</span>
              </a>
              <a href="#product-review">
                <span>Review</span>
              </a>
            </nav>
            <p className={editor.sidebarNote}>
              {product
                ? "Save your changes before publishing."
                : "Save a draft first. Publication checks are shown on the saved product."}
            </p>
          </div>
        </aside>
        <div className={styles.formGrid}>
          <fieldset
            disabled={locked}
            className={`${styles.formGrid} ${styles.editorFields}`}
          >
            <legend className="visually-hidden">Product details</legend>
            <section
              className={editor.section}
              id="product-information"
              aria-labelledby="product-information-heading"
            >
              <div className={editor.sectionIntro}>
                <h2 id="product-information-heading">Product information</h2>
                <p>Tell customers what this product is and where to find it.</p>
              </div>
              <div className={editor.detailsGrid}>
                <div className={editor.fullWidth}>
                  <TextField
                    id="p-title"
                    label="Product name"
                    value={fields.title}
                    onChange={(e) => {
                      const title = e.target.value;
                      setFields((f) => ({
                        ...f,
                        title,
                        ...(slugEdited ? {} : { slug: slugify(title) }),
                      }));
                    }}
                  />
                </div>
                <div className={editor.fullWidth}>
                  <TextField
                    id="p-slug"
                    label="Web address (slug)"
                    value={fields.slug}
                    onChange={(e) => {
                      setSlugEdited(true);
                      setField("slug", e.target.value.toLowerCase());
                    }}
                    help={
                      fields.slug
                        ? `Lowercase letters, numbers and hyphens. Shop address: /products/${fields.slug}`
                        : "Lowercase letters, numbers and hyphens."
                    }
                  />
                </div>
                <TextField
                  id="p-brand"
                  label="Brand"
                  value={fields.brand}
                  onChange={(e) => setField("brand", e.target.value)}
                />
                <div className={editor.fullWidth}>
                  <TextAreaField
                    id="p-description"
                    label="Verified description"
                    rows={4}
                    value={fields.description}
                    onChange={(e) => setField("description", e.target.value)}
                    help="From the packaging or authorised manufacturer information. No medical or treatment claims."
                  />
                </div>
              </div>
            </section>
            <fieldset className={editor.section} id="product-variants">
              <legend className="visually-hidden">Variants</legend>
              <div className={editor.sectionIntro}>
                <h2>Variants</h2>
                <p>Each option has its own SKU and price.</p>
              </div>
              <div className={styles.stack}>
                {variants.map((v, i) => (
                  <fieldset
                    key={v.id ?? `new-${i}`}
                    className={`${editor.variantRow} u-fieldset-bare`}
                  >
                    <legend className="visually-hidden">{`Variant ${i + 1}${v.sku ? ` (${v.sku})` : ""}`}</legend>
                    <div className={editor.variantHeading}>
                      <strong>{`Option ${i + 1}`}</strong>
                      <span>{v.sku.trim() || "New option"}</span>
                    </div>
                    <TextField
                      id={`v-sku-${i}`}
                      label="SKU"
                      value={v.sku}
                      onChange={(e) => update(i, { sku: e.target.value })}
                    />
                    <TextField
                      id={`v-shade-${i}`}
                      label="Shade"
                      optional
                      value={v.shade}
                      onChange={(e) => update(i, { shade: e.target.value })}
                    />
                    <TextField
                      id={`v-size-${i}`}
                      label="Size"
                      optional
                      value={v.size}
                      onChange={(e) => update(i, { size: e.target.value })}
                    />
                    {Object.entries(v.extra).map(([key, value]) => (
                      <TextField
                        key={key}
                        id={`v-${key}-${i}`}
                        label={humanizeKey(key)}
                        optional
                        value={value}
                        onChange={(e) =>
                          update(i, {
                            extra: { ...v.extra, [key]: e.target.value },
                          })
                        }
                      />
                    ))}
                    <TextField
                      id={`v-price-${i}`}
                      label="Price (RWF)"
                      inputMode="numeric"
                      value={v.priceRwf}
                      onChange={(e) =>
                        update(i, {
                          priceRwf: e.target.value.replace(/\D/g, ""),
                        })
                      }
                    />
                    <label className={`${styles.row} ${styles.minHeight48}`}>
                      <input
                        type="checkbox"
                        checked={v.isActive}
                        onChange={(e) =>
                          update(i, { isActive: e.target.checked })
                        }
                      />{" "}
                      Active
                    </label>
                    {v.available !== null ? (
                      <span className={styles.variantMeta}>
                        Available to sell:{" "}
                        {product?.variants.find((saved) => saved.id === v.id)
                          ?.available ?? v.available}
                      </span>
                    ) : variants.length > 1 ? (
                      <Button
                        variant="secondary"
                        aria-label={`Remove variant ${i + 1}`}
                        onClick={() =>
                          setVariants((rows) => rows.filter((_, j) => j !== i))
                        }
                      >
                        Remove
                      </Button>
                    ) : null}
                  </fieldset>
                ))}
                <p className="label-text muted">
                  Saved variants are never deleted, because orders refer to
                  them. Clear Active to stop selling one.
                </p>
                <div className={styles.row}>
                  <Button
                    variant="secondary"
                    onClick={() =>
                      setVariants((rows) => [...rows, { ...NEW_VARIANT }])
                    }
                  >
                    Add variant
                  </Button>
                </div>
              </div>
            </fieldset>
            <fieldset className={editor.section} id="product-photos">
              <legend className="visually-hidden">Product photos</legend>
              <div className={editor.sectionIntro}>
                <h2>Product photos</h2>
                <p>Show customers the product they are buying.</p>
              </div>
              <div className={editor.photoContent}>
                <details className={editor.requirements}>
                  <summary>Photo requirements</summary>
                  <p className="label-text muted">
                    JPEG, PNG or WebP, at least 300 × 300 pixels, up to 10 MB.
                    Each photo is checked and re-saved without its metadata. The
                    first photo is the main one in the shop. Photos become
                    public only after you confirm the review and image rights
                    below, save, and publish.
                  </p>
                </details>
                {media.length > 0 ? (
                  <ul className={`${styles.stack} u-list-bare`}>
                    {media.map((m, i) => (
                      <li
                        key={m.storageKey}
                        className={`${styles.row} u-items-end`}
                      >
                        <img
                          src={m.url}
                          alt=""
                          width={96}
                          height={96}
                          loading="lazy"
                          decoding="async"
                          className={styles.photoThumb}
                        />
                        <TextField
                          id={`m-alt-${i}`}
                          label={`Photo ${i + 1} description`}
                          value={m.alt}
                          onChange={(e) =>
                            setMedia((rows) =>
                              rows.map((r, j) =>
                                j === i ? { ...r, alt: e.target.value } : r,
                              ),
                            )
                          }
                        />
                        {savedVariants.length > 1 || m.variantId ? (
                          <div className={styles.fieldStack}>
                            <label
                              htmlFor={`m-variant-${i}`}
                              className="label-text u-w-500"
                            >
                              {`Photo ${i + 1} shows`}
                            </label>
                            <select
                              id={`m-variant-${i}`}
                              value={m.variantId ?? ""}
                              onChange={(e) =>
                                setMedia((rows) =>
                                  rows.map((r, j) =>
                                    j === i
                                      ? {
                                          ...r,
                                          variantId: e.target.value || null,
                                        }
                                      : r,
                                  ),
                                )
                              }
                              className={styles.selectField}
                            >
                              <option value="">
                                The product (all variants)
                              </option>
                              {savedVariants.map((v) => (
                                <option key={v.id} value={v.id}>
                                  {variantName(v)}
                                </option>
                              ))}
                            </select>
                          </div>
                        ) : null}
                        <span
                          className={`${styles.status} ${m.reviewState === "APPROVED" ? styles.statusOk : styles.statusWarn}`}
                        >
                          {m.reviewState === "APPROVED"
                            ? "Reviewed"
                            : "Awaiting review"}
                        </span>
                        {i === 0 ? (
                          <span className={styles.status}>Main photo</span>
                        ) : null}
                        <span className={styles.photoActions}>
                          {media.length > 1 ? (
                            <>
                              <Button
                                variant="secondary"
                                aria-label={`Move photo ${i + 1} earlier`}
                                disabled={i === 0}
                                onClick={() => moveMedia(i, -1)}
                              >
                                Earlier
                              </Button>
                              <Button
                                variant="secondary"
                                aria-label={`Move photo ${i + 1} later`}
                                disabled={i === media.length - 1}
                                onClick={() => moveMedia(i, 1)}
                              >
                                Later
                              </Button>
                            </>
                          ) : null}
                          <Button
                            variant="secondary"
                            aria-label={`Remove photo ${i + 1}`}
                            onClick={() =>
                              setMedia((rows) => rows.filter((_, j) => j !== i))
                            }
                          >
                            Remove
                          </Button>
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <div className={editor.uploadArea}>
                  <ImagePlus size={22} aria-hidden="true" />
                  <div>
                    <strong>
                      {photo ? photo.name : "Add a product photo"}
                    </strong>
                    <p>
                      {photo
                        ? "Ready to upload after you add a description."
                        : "Choose a clear photo of the product."}
                    </p>
                  </div>
                  <label htmlFor="m-file" className={editor.choosePhoto}>
                    Choose a photo
                  </label>
                  <input
                    ref={fileInput}
                    id="m-file"
                    type="file"
                    className={editor.fileInput}
                    accept={PHOTO_TYPES.join(",")}
                    onChange={(e) => setPhoto(e.target.files?.[0] ?? null)}
                  />
                </div>
                {media.length === 0 ? (
                  <p className="label-text muted">
                    At least one reviewed photo is needed to publish.
                  </p>
                ) : null}
                <TextField
                  id="m-alt-new"
                  label="Describe the photo"
                  value={photoAlt}
                  onChange={(e) => setPhotoAlt(e.target.value)}
                  help="For example: Front of the 150 ml bottle."
                />
                {photoError ? (
                  <Notice tone="danger" title={photoError} role="alert" />
                ) : null}
                <div className={styles.row}>
                  <Button
                    variant="secondary"
                    busy={uploading}
                    onClick={() => void addPhoto()}
                  >
                    Upload photo
                  </Button>
                </div>
              </div>
            </fieldset>
            <section
              className={editor.section}
              id="product-review"
              aria-labelledby="product-review-heading"
            >
              <div className={editor.sectionIntro}>
                <h2 id="product-review-heading">Review</h2>
                <p>Confirm the details before publishing.</p>
              </div>
              <div className={editor.reviewChecks}>
                <label className={styles.row}>
                  <input
                    type="checkbox"
                    checked={fields.contentReviewed}
                    onChange={(e) =>
                      setField("contentReviewed", e.target.checked)
                    }
                  />{" "}
                  I reviewed this content against the actual packaging.
                </label>
                <label className={styles.row}>
                  <input
                    type="checkbox"
                    checked={fields.imageRights}
                    onChange={(e) => setField("imageRights", e.target.checked)}
                  />{" "}
                  BeautyBOX has the right to use these photos.
                </label>
              </div>
            </section>
          </fieldset>
          <section
            className={editor.section}
            id="product-stock"
            aria-labelledby="product-stock-heading"
          >
            <div className={editor.sectionIntro}>
              <h2 id="product-stock-heading">Stock</h2>
              <p>Receive and adjust counted stock for each saved option.</p>
            </div>
            {!lastSaved ? (
              <p className="label-text muted">
                Save this product and confirm its content review first, then
                return here to receive stock.
              </p>
            ) : (
              <div className={styles.stack}>
                {lastSaved.variants.map((variant) => (
                  <ProductStock
                    key={variant.id}
                    variantId={variant.id}
                    sku={variant.sku}
                    available={
                      product?.variants.find((item) => item.id === variant.id)
                        ?.available ?? variant.available
                    }
                    lots={stockLots.filter(
                      (lot) => lot.variantId === variant.id,
                    )}
                    suppliers={suppliers}
                    permissions={stockPermissions}
                    pendingId={stockPending}
                    onPendingChange={setStockPending}
                    disabled={
                      dirty || busy || uploading || uncertain || conflict
                    }
                  />
                ))}
                {variants.some((variant) => !variant.id) ? (
                  <p className="label-text muted">
                    Save new options before receiving their stock.
                  </p>
                ) : null}
              </div>
            )}
          </section>
          {!archived ? (
            <div className={`${styles.saveBar} ${editor.saveBar}`}>
              <Button
                onClick={() => void save()}
                busy={busy}
                disabled={
                  uncertain || conflict || uploading || stockPending !== null
                }
              >
                Save draft
              </Button>
              {product ? (
                <span className="label-text muted" role="status">
                  {dirty ? "Unsaved changes" : "All changes saved"}
                </span>
              ) : null}
            </div>
          ) : null}
          {product && state ? (
            <fieldset
              disabled={
                busy ||
                uncertain ||
                conflict ||
                uploading ||
                stockPending !== null
              }
              className={`${styles.formGrid} ${styles.fieldsetPanel}`}
            >
              <legend className="u-w-600">Publication</legend>
              <p className="label-text">
                Now: <strong>{PUBLISH_STATE_LABEL[state]}</strong>.{" "}
                {state === "DRAFT"
                  ? "Publish when every check passes. Archive removes a product you no longer sell."
                  : state === "PUBLISHED"
                    ? "Return to draft to take it out of the shop for a while; archive it if you no longer sell it."
                    : "Return to draft to edit it or to publish it again."}
              </p>
              <TextField
                id="p-reason"
                label="Reason"
                value={reason}
                maxLength={500}
                onChange={(e) => setReason(e.target.value)}
                help="Recorded in the audit trail."
              />
              {state === "DRAFT" && dirty ? (
                <p className="label-text" role="status">
                  Save your changes before publishing: publishing always uses
                  the last saved draft.
                </p>
              ) : null}
              <div className={styles.row}>
                {state === "DRAFT" ? (
                  <Button
                    onClick={() => void publication("PUBLISHED")}
                    disabled={dirty || !reason.trim() || errors.length > 0}
                    busy={busy}
                  >
                    Publish
                  </Button>
                ) : null}
                {state !== "DRAFT" ? (
                  <Button
                    variant={archived ? "primary" : "secondary"}
                    onClick={() => void publication("DRAFT")}
                    disabled={!reason.trim()}
                    busy={busy}
                  >
                    Return to draft
                  </Button>
                ) : null}
                {state !== "ARCHIVED" ? (
                  <Button
                    variant="secondary"
                    onClick={() => void publication("ARCHIVED")}
                    disabled={!reason.trim()}
                    busy={busy}
                  >
                    Archive
                  </Button>
                ) : null}
              </div>
            </fieldset>
          ) : null}
        </div>
      </div>
    </div>
  );
}
