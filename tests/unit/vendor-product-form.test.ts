import { afterEach, expect, it, vi } from "vitest";
import { prepareUploadFile } from "@/lib/image-resize";
import {
  composerBlocker, composerErrors, composerFormFrom, draftPayloadFrom, emptyComposerForm, keepAfterFee, keepAmount, optionFieldId,
  productCodeFrom, productDraftKey, productLinkFrom, restoreProductDraft, serializeProductDraft, submitBodyFrom, wholeNumber,
} from "@/lib/vendor-product-form";
import { clearSellerDrafts } from "@/lib/seller-draft";
import { PHOTO_COPY } from "@/components/vendor/labels";
import { textFieldsChanged } from "@/modules/vendors/products";

afterEach(() => vi.unstubAllGlobals());

it("builds a link from a French title", () => {
  expect(productLinkFrom("Crème Éclat", "xxxx")).toBe("creme-eclat-xxxx");
  expect(productLinkFrom("✨", "7Q2M")).toBe("product-7q2m");
});

it("product code matches the SKU pattern for any shop", () => {
  for (const shop of ["", "✨", "œ-été", "k", "12-beauty", "a".repeat(80)]) {
    expect(productCodeFrom(shop, "7q2m")).toMatch(/^[A-Z0-9][A-Z0-9._-]{1,63}$/);
  }
  expect(productCodeFrom("kglw", "7q2m")).toBe("KGLW-7Q2M");
});

it("keepAfterFee(15000n, 1000) is 13500n", () => {
  expect(keepAfterFee(15000n, 1000)).toBe(13500n);
  expect(keepAfterFee(15n, 1000)).toBe(13n);
});

it("detects text edits but not price edits", () => {
  const product = { title: "Lip", brand: "Test", categoryId: "1", description: "Pink", priceRwf: 100 };
  const repriced = { ...product, priceRwf: 110 };
  expect(textFieldsChanged(product, repriced)).toBe(false);
  for (const field of ["title", "brand", "categoryId", "description"]) {
    expect(textFieldsChanged(product, { ...product, [field]: "new" })).toBe(true);
  }
});

it("resize honours maxEdge 1200", async () => {
  vi.stubGlobal("Image", class {
    naturalWidth = 1500;
    naturalHeight = 750;
    onload!: () => void;
    set src(_url: string) { this.onload(); }
  });
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }),
    toBlob: (done: BlobCallback) => done(new Blob(["jpeg"])) };
  vi.stubGlobal("document", { createElement: () => canvas });
  await prepareUploadFile(new File(["image data"], "file.png", { type: "image/png" }), { maxEdge: 1200 });
  expect(canvas).toMatchObject({ width: 1200, height: 600 });
});

// ---- The composer (Task 3) ----

const keys = () => {
  let next = 0;
  return () => `k${next++}`;
};
const PHOTO = "6f1c0a52-8d1e-4a43-9a65-0d6f3f1c2b10";
const filled = () => ({ ...emptyComposerForm(), title: " Balm ", brand: "Synthetic", description: "Soft", categoryId: "c1", price: "15,000", stock: "3" });

it("reads whole numbers the way sellers type them", () => {
  expect(wholeNumber("15,000")).toBe(15000);
  expect(wholeNumber(" 15 000 ")).toBe(15000);
  for (const bad of ["", "12.5", "-3", "1e3", "abc", "99999999999999999"]) expect(wholeNumber(bad)).toBeNull();
  expect(wholeNumber("2147483648", 2_147_483_647)).toBeNull();
});

it("keeps the live earnings line in step with keepAfterFee", () => {
  expect(keepAmount("15000", 1000)).toBe(13500);
  expect(keepAmount("", 1000)).toBeNull();
  expect(keepAmount("0", 1000)).toBeNull();
});

it("round-trips a draft with shades through the server shape", () => {
  const form = { ...filled(), hasOptions: true, optionLabel: "Shade" as const, options: [{ key: "a", name: "Pearl", price: "", stock: "2" }] };
  const payload = draftPayloadFrom(form, [PHOTO]);
  expect(payload).toMatchObject({ photoUploadIds: [PHOTO], variants: [{ name: "Pearl", priceRwf: null, stock: 2 }], optionLabel: "Shade" });
  const back = composerFormFrom(payload, keys());
  expect(back).toMatchObject({ hasOptions: true, options: [{ key: "k0", name: "Pearl", price: "", stock: "2" }] });
  // The same draft read twice gives the same keys, so the server render and the browser agree.
  expect(composerFormFrom(payload, keys())).toEqual(back);
  expect(draftPayloadFrom(back, [PHOTO])).toEqual(payload);
});

it("an empty single item draft has no variants", () => {
  expect(draftPayloadFrom(emptyComposerForm(), [])).toMatchObject({ variants: [], priceRwf: null, stock: null, categoryId: "" });
});

it("names every field that must be fixed before review", () => {
  expect(Object.keys(composerErrors(emptyComposerForm(), 0))).toEqual(["photos", "title", "categoryId", "brand", "description", "price", "stock"]);
  expect(composerErrors(filled(), 1)).toEqual({});
  const shades = { ...filled(), hasOptions: true, options: [
    { key: "a", name: "Pearl", price: "100", stock: "0" }, { key: "b", name: " pearl ", price: "x", stock: "" },
  ] };
  expect(composerErrors(shades, 1)).toEqual({
    [optionFieldId("b", "name")]: "Each shade needs a different name.",
    [optionFieldId("b", "price")]: expect.any(String),
    [optionFieldId("b", "stock")]: expect.any(String),
  });
  expect(composerErrors({ ...filled(), hasOptions: true, options: [] }, 1)).toEqual({ options: "Add at least one shade." });
});

it("submits a single item or its shades, never both", () => {
  expect(submitBodyFrom(filled(), [PHOTO])).toEqual({
    title: "Balm", brand: "Synthetic", description: "Soft", categoryId: "c1", photoUploadIds: [PHOTO], priceRwf: 15000, stock: 3,
  });
  const sizes = { ...filled(), hasOptions: true, optionLabel: "Size" as const, options: [{ key: "a", name: " 50 ml ", price: "9000", stock: "4" }] };
  const body = submitBodyFrom(sizes, [PHOTO]);
  expect(body).toMatchObject({ optionLabel: "Size", variants: [{ name: "50 ml", priceRwf: 9000, stock: 4 }] });
  expect(body).not.toHaveProperty("priceRwf");
});

it("restores this phone's copy only on top of the same server draft", () => {
  const draft = { payload: draftPayloadFrom(filled(), [PHOTO]), photos: [{ uploadId: PHOTO, url: "/media/products/x.webp" }] };
  const raw = serializeProductDraft(draft, 4, 1_000);
  expect(restoreProductDraft(raw, 4, 2_000)).toEqual(draft);
  expect(restoreProductDraft(raw, 5, 2_000)).toBeNull();
  expect(restoreProductDraft(serializeProductDraft(draft, null, 1_000), null, 2_000)).toEqual(draft);
  expect(restoreProductDraft(raw, 4, 1_000 + 8 * 24 * 60 * 60 * 1000)).toBeNull();
  expect(restoreProductDraft(JSON.stringify({ version: 4, savedAt: 1, payload: { title: 7 }, photos: [] }), 4, 2)).toBeNull();
  expect(restoreProductDraft("not json", 4, 2)).toBeNull();
});

it("the phone's copy is removed with the seller's other drafts at sign-out", () => {
  const store = new Map([[productDraftKey("s1", "m1"), "{}"], ["other", "{}"]]);
  const storage = {
    get length() { return store.size; },
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => void store.delete(key),
  };
  clearSellerDrafts(storage);
  expect([...store.keys()]).toEqual(["other"]);
});

it("T3: says a photo was not sent before submitting, instead of dropping it", () => {
  expect(composerBlocker(["done", "done"], 0)).toBeNull();
  expect(composerBlocker(["done", "uploading", "failed"], 0)).toEqual({ kind: "uploading" });
  expect(composerBlocker(["done", "failed"], 0)).toEqual({ kind: "notSent", count: 1 });
  expect(composerBlocker(["failed", "done", "failed"], 2)).toEqual({ kind: "notSent", count: 2 });
  expect(composerBlocker(["done"], 1)).toEqual({ kind: "details" });
  expect(PHOTO_COPY.notSent(1)).toBe("1 photo was not sent. Retry or remove it, then submit.");
  expect(PHOTO_COPY.notSent(2)).toBe("2 photos were not sent. Retry or remove them, then submit.");
});
