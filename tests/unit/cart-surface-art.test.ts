import fs from "node:fs/promises";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// The two bag layers are images; the test only needs their addresses.
vi.mock("@/design/bag/bag-back.webp", () => ({
  default: { src: "/bag-back.webp", width: 640, height: 640 },
}));
vi.mock("@/design/bag/bag-front.webp", () => ({
  default: { src: "/bag-front.webp", width: 640, height: 640 },
}));

import { BagArt } from "@/components/cart/BagArt";
import { BAG_GLYPH, BagIcon } from "@/components/cart/BagIcon";

const read = (file: string) =>
  fs.readFile(path.resolve(process.cwd(), file), "utf8");

describe("bag glyph (the header cart icon)", () => {
  it("is the photographic bag's silhouette: wider than tall, with one handle arc", () => {
    expect(BAG_GLYPH.body.width).toBeGreaterThan(BAG_GLYPH.body.height);
    // One arc, rising above the body's top edge and narrower than the body.
    expect(BAG_GLYPH.handle.match(/a/gi)).toHaveLength(1);
    expect(BAG_GLYPH.handleTop).toBeLessThan(BAG_GLYPH.body.y);
    expect(BAG_GLYPH.handleWidth).toBeLessThan(BAG_GLYPH.body.width / 2);
  });

  it("is an outline when the cart is empty and filled when it has items", () => {
    const empty = renderToStaticMarkup(createElement(BagIcon, { filled: false }));
    const full = renderToStaticMarkup(createElement(BagIcon, { filled: true }));
    expect(empty).toContain('data-bag-icon="outline"');
    expect(full).toContain('data-bag-icon="filled"');
    expect(empty).not.toBe(full);
    for (const html of [empty, full]) {
      expect(html).toContain('width="22"');
      expect(html).toContain('height="22"');
      expect(html).toContain('aria-hidden="true"');
      // Strict CSP (DR-039): presentation attributes and classes only.
      expect(html).not.toContain("style=");
    }
  });
});

describe("BagArt (the open bag, still)", () => {
  it("stacks the two existing layers as decorative lazy images", () => {
    const html = renderToStaticMarkup(createElement(BagArt));
    const images = html.match(/<img[^>]*>/g) ?? [];
    expect(images).toHaveLength(2);
    expect(images[0]).toContain('src="/bag-back.webp"');
    expect(images[1]).toContain('src="/bag-front.webp"');
    for (const img of images) {
      expect(img).toContain('alt=""');
      expect(img).toContain('loading="lazy"');
      expect(img).toContain('decoding="async"');
      expect(img).toContain('width="120"');
      expect(img).toContain('height="120"');
    }
    expect(html).not.toContain("style=");
  });

  it("has a 28 px size for the drawer header", () => {
    const html = renderToStaticMarkup(createElement(BagArt, { size: "small" }));
    const images = html.match(/<img[^>]*>/g) ?? [];
    expect(images).toHaveLength(2);
    for (const img of images) {
      expect(img).toContain('width="28"');
      expect(img).toContain('height="28"');
    }
  });
});

describe("shared DOM contract between the three streams", () => {
  it("the header Cart button opens the cart when the bag asks", async () => {
    const source = await read("src/components/layout/HeaderClient.tsx");
    expect(source).toContain("subscribeOpenCart(");
    expect(source).toContain('data-bag-drop-target="cart"');
  });

  it("the Neza chat header has a second cart target that opens the cart, and its message box is a sticky bottom bar", async () => {
    const source = await read("src/components/neza/NezaChat.tsx");
    expect(source).toContain('data-bag-drop-target="cart"');
    expect(source).toContain("emitOpenCart()");
    expect(source).toContain("data-sticky-bottom");
  });

  it("both empty carts show the open bag and keep the word cart", async () => {
    const panel = await read("src/components/cart/CartPanel.tsx");
    const page = await read("src/app/(shop)/cart/CartView.tsx");
    expect(panel).toContain("<BagArt");
    expect(panel).toContain("Your cart is empty");
    expect(page).toContain("<BagArt");
    expect(page).toContain("messages.cart.empty");
  });
});
