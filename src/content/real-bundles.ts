// Real bundles on BeautyBOX's published products (DR-075), chosen on 29 November 2026 from
// the staging catalogue: Her Majesty Cosmetics products with one option each (so "Add bundle"
// needs no shade choice) and 20 units each. 10% off each product's regular price, rounded to
// the nearest RWF 100; while a product is on a better offer it keeps its offer price, so
// savings never stack. No end date: end or change them in Staff → Bundles.
//
// Created by scripts/ops/real-bundles.ts, which shows every bundle with its price first and
// creates nothing without --apply. A real bundle with the same name, even an ended one, is
// left alone.

export type BundlePlan = { name: string; percentOff: number; slugs: string[] }[];

export const REAL_BUNDLES: BundlePlan = [
  {
    name: "Skin Routine Set",
    percentOff: 10,
    slugs: ["her-majesty-pure-zen-cleanser", "her-majesty-e5-eternal-glow-cream-moisturizer", "her-majesty-radishield-sun-cream"],
  },
  {
    name: "Body Ritual Set",
    percentOff: 10,
    slugs: ["her-majesty-blossom-burst-body-wash", "her-majesty-sakura-breeze-scrub", "her-majesty-camellia-perspirant-roll-on"],
  },
  {
    name: "Eye Definition Set",
    percentOff: 10,
    slugs: ["her-majesty-opal-aura-eyeshadow", "her-majesty-noir-vogue-eyeliner", "her-majesty-eyebrow-gel"],
  },
  {
    name: "Glow & Set Kit",
    percentOff: 10,
    slugs: ["her-majesty-charm-setting-spray", "her-majesty-liquid-highlighter", "her-majesty-single-brush"],
  },
];
