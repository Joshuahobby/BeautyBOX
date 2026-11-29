// Real season offers on BeautyBOX's published products (DR-074), by season window
// (src/lib/season-calendar.ts) and product slug, as a percentage off the regular price.
// Chosen on 29 November 2026 from the staging catalogue: mostly Her Majesty Cosmetics
// products, which have 20 units each; other brands have 3 units, so they appear only now and
// then. No stock lot records a cost yet, so no discount goes above 20%. The 12 Days follow
// the homepage's day themes; Day 6 (Haircare) has no real product yet, so only demo products
// are on offer that day.
//
// Created by scripts/ops/season-offers.ts, which shows the plan with every offer price first
// and creates nothing without --apply. An offer already made, ended, or overlapping another
// offer on the same product is left alone. Change or end an offer in Staff → Offers.

export type SeasonOfferPlan = Record<string, Record<string, number>>;

export const SEASON_OFFERS: SeasonOfferPlan = {
  "black-friday": {
    "her-majesty-ember-perfume": 20,
    "her-majesty-sensation-perfume": 20,
    "her-majesty-e5-eternal-glow-cream-moisturizer": 20,
    "her-majesty-truffledust-press-powder": 15,
    "her-majesty-opal-aura-eyeshadow": 15,
    "her-majesty-secret-glow-matte-lipstick": 15,
    "her-majesty-radishield-sun-cream": 15,
    "dove-cherry-blossom-body-wash-1l-pink": 10,
  },
  // 12 Days of Beauty: one theme a day, as on the homepage calendar.
  "12-days-1": {
    // Skincare essentials
    "her-majesty-pure-zen-cleanser": 15,
    "her-majesty-blemish-wise-acne-gel": 15,
  },
  "12-days-2": {
    // Lip care
    "her-majesty-chroma-beauty-lipstick": 15,
    "her-majesty-jelly-lip-gloss": 15,
    "her-majesty-lip-hue": 15,
  },
  "12-days-3": {
    // Fragrances
    "her-majesty-vigor-perfume": 20,
  },
  "12-days-4": {
    // Body care
    "her-majesty-blossom-burst-body-wash": 15,
    "her-majesty-sakura-breeze-scrub": 15,
  },
  "12-days-5": {
    // Makeup essentials
    "her-majesty-dusk-delight-setting-powder": 15,
    "her-majesty-cheeky-charm-blusher": 15,
    "her-majesty-silhouette-liner": 15,
  },
  // 12-days-6 (Haircare): no real haircare products yet.
  "12-days-7": {
    // Beauty accessories
    "her-majesty-makeup-bag": 20,
    "her-majesty-eye-brush-set": 20,
    "her-majesty-single-brush": 20,
  },
  "12-days-8": {
    // Facial care
    "her-majesty-radishield-sun-cream": 15,
    "her-majesty-ice-roller": 15,
  },
  "12-days-9": {
    // Gifts for men
    "axe-sport-blast-3-in-1-shower-gel-400ml": 15,
    "versman-extreme-ice-refresh-cool-lotion-for-men": 15,
    "adidas-active-endurance-72h-antiperspirant-deo-roll-on-50ml": 15,
  },
  "12-days-10": {
    // Premium beauty
    "her-majesty-liquid-highlighter": 10,
    "her-majesty-charm-setting-spray": 10,
    "her-majesty-truffledust-press-powder": 10,
  },
  "12-days-11": {
    // Customer favourites
    "her-majesty-lip-hue": 15,
    "her-majesty-secret-glow-matte-lipstick": 15,
    "her-majesty-glow-beam-highlighter": 15,
  },
  "12-days-12": {
    // Grand finale
    "her-majesty-ember-perfume": 20,
    "her-majesty-opal-aura-eyeshadow": 20,
    "her-majesty-e5-eternal-glow-cream-moisturizer": 20,
    "her-majesty-blossom-burst-body-wash": 20,
  },
  christmas: {
    "her-majesty-ember-perfume": 10,
    "her-majesty-sensation-perfume": 10,
    "her-majesty-vigor-perfume": 10,
    "her-majesty-makeup-bag": 15,
    "her-majesty-eye-brush-set": 10,
    "her-majesty-chroma-beauty-lipstick": 10,
    "dove-rose-aloe-vera-body-wash-1l": 10,
  },
  "new-year": {
    "her-majesty-opal-aura-eyeshadow": 15,
    "her-majesty-jelly-lip-gloss": 15,
    "her-majesty-glow-beam-highlighter": 15,
    "her-majesty-liquid-highlighter": 10,
    "her-majesty-secret-glow-matte-lipstick": 10,
    "her-majesty-charm-setting-spray": 10,
    "her-majesty-art-gel-liner": 10,
  },
  "new-routine": {
    "her-majesty-pure-zen-cleanser": 10,
    "her-majesty-e5-eternal-glow-cream-moisturizer": 10,
    "her-majesty-radishield-sun-cream": 10,
    "her-majesty-line-vanish-eye-gel": 10,
    "her-majesty-blemish-wise-acne-gel": 10,
    "sebamed-sensitive-skin-cleansing-bar-100g": 10,
  },
};
