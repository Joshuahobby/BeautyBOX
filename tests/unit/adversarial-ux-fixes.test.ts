import { describe, expect, it } from "vitest";
import {
  isShadeProduct,
  swatchToneFor,
} from "@/app/(shop)/products/[slug]/ProductPurchase";
import { searchTermsForQuery } from "@/modules/catalog/catalog";

describe("adversarial UX fixes", () => {
  it("maps Her Majesty Cosmetics shade names to deterministic swatch tones", () => {
    expect(swatchToneFor("Cherry Luxe")).toBe("berry");
    expect(swatchToneFor("Coco Glam")).toBe("mocha");
    expect(swatchToneFor("Glow Coral")).toBe("coral");
    expect(swatchToneFor("Toffee Glam")).toBe("mocha");
    expect(swatchToneFor("Vamp shade")).toBe("berry");
    expect(swatchToneFor("Ruby Radiance")).toBe("berry");
    expect(swatchToneFor("Noir Nebula")).toBe("espresso");
    expect(swatchToneFor("Peony")).toBe("rose");
    expect(swatchToneFor("HD Banana")).toBe("honey");
    expect(swatchToneFor("Ivory Luminance")).toBe("nude");
  });

  it("detects shade products from optionLabel or variant shade attributes", () => {
    expect(
      isShadeProduct({
        optionLabel: "Shade",
        variants: [{ attributes: { shade: "Rosy" } }],
      }),
    ).toBe(true);
    expect(
      isShadeProduct({
        optionLabel: null,
        variants: [{ attributes: { shade: "Cherry Luxe" } }],
      }),
    ).toBe(true);
    expect(
      isShadeProduct({
        optionLabel: "Size",
        variants: [{ attributes: { shade: "Cherry Luxe" } }],
      }),
    ).toBe(false);
    expect(
      isShadeProduct({
        optionLabel: null,
        variants: [{ attributes: { size: "400ml" } }],
      }),
    ).toBe(false);
  });

  it("expands Kinyarwanda and French beauty queries with catalog synonyms", () => {
    expect(searchTermsForQuery("amavuta")).toEqual(
      expect.arrayContaining(["amavuta", "oil", "lotion", "cream", "butter", "body"]),
    );
    expect(searchTermsForQuery("isabune")).toEqual(
      expect.arrayContaining(["isabune", "soap", "wash", "shower", "cleanser"]),
    );
    expect(searchTermsForQuery("parfum")).toEqual(
      expect.arrayContaining(["parfum", "fragrance", "perfume", "deodorant"]),
    );
    expect(searchTermsForQuery("iminwa")).toEqual(
      expect.arrayContaining(["iminwa", "lip", "lipstick"]),
    );
    expect(searchTermsForQuery("lipstick")).toEqual(["lipstick"]);
    expect(searchTermsForQuery("   ")).toEqual([]);
  });
});
