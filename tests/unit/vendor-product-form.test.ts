import { afterEach, expect, it, vi } from "vitest";
import { prepareUploadFile } from "@/lib/image-resize";
import { keepAfterFee, productCodeFrom, productLinkFrom } from "@/lib/vendor-product-form";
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
