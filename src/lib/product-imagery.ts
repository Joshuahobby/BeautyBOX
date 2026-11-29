import type { PublicProduct } from "@/modules/catalog/catalog";

// Generated demonstration assets never stand in for reviewed photography on a real SKU:
// they are used only for demo products (isDemo) without a reviewed photo.
const editorial = (name: string) => `/images/editorial/${name}.webp`;
const marketplace = (name: string) => `/images/marketplace/${name}.webp`;

const demoImages: Record<string, string> = {
  "pure-zen-cleanser": editorial("cleanser"),
  "lip-hue": editorial("lip-hue"),
  "makeup-bag": editorial("makeup-bag"),
  "radishield-sun-cream": editorial("sun-cream"),
  "makeup-sponge-pair": editorial("makeup-sponges"),
  "detangling-comb": editorial("detangling-comb"),
  "gloss-clear": editorial("clear-gloss"),
  "brow-pencil": editorial("brow-pencil"),
  "citrus-shower-gel": editorial("citrus-shower-gel"),
  "clay-face-mask": editorial("clay-mask"),
  "eternal-matteblend-foundation": editorial("foundation"),
  "mascara-twinkle-lengthen": editorial("mascara"),
  "ember-perfume": editorial("perfume"),
  "rosewhisper-perspirant-roll-on": editorial("roll-on"),
  // The marketplace design's products (DR-070), with the design's own photographs.
  "demo-pure-zen-cleanser": marketplace("prod-pure-zen-cleanser"),
  "demo-lip-hue": marketplace("prod-lip-hue"),
  "demo-glow-c-serum": marketplace("p-serum"),
  "demo-warm-eyeshadow-palette": marketplace("p-palette"),
  "demo-radishield-sun-cream": marketplace("prod-radishield"),
  "demo-whipped-shea-body-butter": marketplace("p-shea"),
  "demo-pre-stretched-braiding-hair": marketplace("p-braidhair"),
  "demo-amber-eau-de-parfum": marketplace("p-perfume"),
  "demo-leave-in-conditioner": marketplace("p-leavein"),
  "demo-press-on-nails-nude": marketplace("p-nails"),
  "demo-makeup-bag": marketplace("prod-makeup-bag"),
  "demo-liquid-foundation": marketplace("p-foundation"),
  "demo-edge-control-gel": marketplace("p-edge"),
  "demo-clear-lip-gloss": marketplace("p-gloss"),
  "demo-moisture-shampoo": marketplace("p-shampoo"),
  "demo-night-repair-cream": marketplace("p-night"),
  "demo-wispy-false-lashes": marketplace("p-lashes"),
  "demo-hair-growth-oil": marketplace("p-hairoil"),
  "demo-brow-pencil": marketplace("p-brow"),
  "demo-shea-body-wash": marketplace("p-bodywash"),
  "demo-makeup-sponge-pair": marketplace("p-sponge"),
  "demo-detangling-comb": marketplace("p-comb"),
  "demo-satin-sleep-bonnet": marketplace("p-bonnet"),
  "demo-beard-oil": marketplace("p-beard"),
  "demo-avocado-body-oil": marketplace("p-avocado"),
  "demo-honey-lip-balm": marketplace("p-honey"),
  "demo-natural-black-soap": marketplace("p-soap"),
};

export function productImage(
  product: Pick<PublicProduct, "images" | "isDemo" | "slug" | "title">,
) {
  const reviewed = product.images[0];
  if (reviewed) return { ...reviewed, illustrative: false };
  const url = product.isDemo ? demoImages[product.slug] : undefined;
  return url
    ? {
        url,
        alt: "Illustrative image for " + product.title,
        illustrative: true,
      }
    : null;
}
