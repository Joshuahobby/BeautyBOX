// Content of the 28 November 2026 marketplace design (DR-070), ported from its data block so
// the homepage matches it. Rankings, boxes and bundles are the design's SAMPLE merchandising.
// Offers are real since DR-073: the page shows each product's live offer from the database and
// the checkout charges it. The campaigns' `deals` and DAYS below only feed the demo seed
// (ensureDesignOffers), which turns the design's season calendar into demo offers. Products are the
// synthetic "demo-" products from src/modules/dev/design-catalog.ts, found by slug; a product
// that is missing or unavailable is simply left out.

export type Tint = "mint" | "lilac" | "pink" | "butter" | "peach";

/** Design department ids, in the design's order. */
export type DeptId =
  | "skin"
  | "makeup"
  | "hair"
  | "braids"
  | "body"
  | "fragrance"
  | "nails"
  | "tools";

export type MerchProduct = {
  /** The design's product id, used by boxes, bundles, guides and offers. */
  id: string;
  slug: string;
  dept: DeptId;
  type: string;
  tint: Tint;
  /** Lower is newer. */
  age: number;
  isNew?: boolean;
  low?: boolean;
  local?: boolean;
  /** Swatch colours by shade name (shade products only). */
  swatches?: Record<string, string>;
};

const img = (name: string) => `/images/marketplace/${name}.webp`;

/** Featured order is the order of this list. */
export const MERCH: MerchProduct[] = [
  { id: "cleanser", slug: "demo-pure-zen-cleanser", dept: "skin", type: "Cleansers", tint: "mint", age: 9 },
  { id: "lip", slug: "demo-lip-hue", dept: "makeup", type: "Lips", tint: "lilac", age: 8, swatches: { Rose: "#B9475A", Berry: "#8E2F45", Coral: "#E07A6E", Nude: "#C98F7A" } },
  { id: "serum", slug: "demo-glow-c-serum", dept: "skin", type: "Serums", tint: "peach", age: 1, isNew: true },
  { id: "palette", slug: "demo-warm-eyeshadow-palette", dept: "makeup", type: "Eyes & brows", tint: "butter", age: 2, isNew: true },
  { id: "sun", slug: "demo-radishield-sun-cream", dept: "skin", type: "Sun care", tint: "butter", age: 10, low: true },
  { id: "shea", slug: "demo-whipped-shea-body-butter", dept: "body", type: "Body butters & oils", tint: "peach", age: 3, isNew: true },
  { id: "braidhair", slug: "demo-pre-stretched-braiding-hair", dept: "braids", type: "Braiding hair", tint: "lilac", age: 11 },
  { id: "perfume", slug: "demo-amber-eau-de-parfum", dept: "fragrance", type: "Perfume", tint: "pink", age: 12 },
  { id: "leavein", slug: "demo-leave-in-conditioner", dept: "hair", type: "Conditioners", tint: "peach", age: 13 },
  { id: "nails", slug: "demo-press-on-nails-nude", dept: "nails", type: "Press-on nails", tint: "pink", age: 4, isNew: true },
  { id: "bag", slug: "demo-makeup-bag", dept: "tools", type: "Bags & cases", tint: "pink", age: 14 },
  { id: "foundation", slug: "demo-liquid-foundation", dept: "makeup", type: "Face", tint: "pink", age: 5, swatches: { Espresso: "#5A3424", Mocha: "#7A4A30", Caramel: "#9C6440", Honey: "#C08A60" } },
  { id: "edge", slug: "demo-edge-control-gel", dept: "hair", type: "Styling", tint: "lilac", age: 15 },
  { id: "gloss", slug: "demo-clear-lip-gloss", dept: "makeup", type: "Lips", tint: "pink", age: 16 },
  { id: "shampoo", slug: "demo-moisture-shampoo", dept: "hair", type: "Shampoos", tint: "mint", age: 6 },
  { id: "night", slug: "demo-night-repair-cream", dept: "skin", type: "Moisturisers", tint: "lilac", age: 7 },
  { id: "lashes", slug: "demo-wispy-false-lashes", dept: "nails", type: "Lashes", tint: "lilac", age: 17 },
  { id: "hairoil", slug: "demo-hair-growth-oil", dept: "hair", type: "Oils & treatments", tint: "butter", age: 18, low: true },
  { id: "brow", slug: "demo-brow-pencil", dept: "makeup", type: "Eyes & brows", tint: "butter", age: 19, swatches: { "Medium brown": "#5A3A2A", "Dark brown": "#3B2418", Taupe: "#8A6A4A" } },
  { id: "bodywash", slug: "demo-shea-body-wash", dept: "body", type: "Wash & soap", tint: "peach", age: 20 },
  { id: "sponge", slug: "demo-makeup-sponge-pair", dept: "tools", type: "Makeup tools", tint: "pink", age: 21 },
  { id: "comb", slug: "demo-detangling-comb", dept: "tools", type: "Hair tools", tint: "peach", age: 22 },
  { id: "bonnet", slug: "demo-satin-sleep-bonnet", dept: "braids", type: "Bonnets & wraps", tint: "pink", age: 23 },
  { id: "beard", slug: "demo-beard-oil", dept: "body", type: "Men’s grooming", tint: "mint", age: 24 },
  { id: "avocado", slug: "demo-avocado-body-oil", dept: "body", type: "Body butters & oils", tint: "mint", age: 25, local: true },
  { id: "honey", slug: "demo-honey-lip-balm", dept: "body", type: "Lip care", tint: "butter", age: 26, local: true },
  { id: "soap", slug: "demo-natural-black-soap", dept: "body", type: "Wash & soap", tint: "peach", age: 27, local: true },
];

export type Department = {
  id: DeptId;
  label: string;
  short?: string;
  /** The catalogue category the department links to. */
  categorySlug: string;
  img: string;
  tint: Tint;
};

export const DEPARTMENTS: Department[] = [
  { id: "skin", label: "Skincare", categorySlug: "skincare", img: img("p-serum"), tint: "peach" },
  { id: "makeup", label: "Makeup", categorySlug: "makeup", img: img("p-palette"), tint: "butter" },
  { id: "hair", label: "Haircare", categorySlug: "haircare", img: img("portrait-hair"), tint: "mint" },
  { id: "braids", label: "Braiding Hair & Wigs", short: "Braids & Wigs", categorySlug: "braiding-hair-wigs", img: img("portrait-braids"), tint: "lilac" },
  { id: "body", label: "Bath & Body", categorySlug: "bath-body", img: img("p-shea"), tint: "peach" },
  { id: "fragrance", label: "Fragrance", categorySlug: "fragrance", img: img("p-perfume"), tint: "pink" },
  { id: "nails", label: "Nails & Lashes", categorySlug: "nails-lashes", img: img("p-nails"), tint: "pink" },
  { id: "tools", label: "Tools & Accessories", short: "Tools", categorySlug: "tools-accessories", img: img("p-comb"), tint: "peach" },
];

/** Departments that currently have at least one visible product (all departments when items is empty). */
export function activeDepartments(items: readonly { dept: DeptId | null }[]): Department[] {
  if (items.length === 0) return DEPARTMENTS;
  const present = new Set(items.map((i) => i.dept).filter((d): d is DeptId => d !== null));
  const filtered = DEPARTMENTS.filter((d) => present.has(d.id));
  return filtered.length > 0 ? filtered : DEPARTMENTS;
}

export const SHELF_TABS: { id: string; label: string }[] = [
  { id: "all", label: "All" },
  { id: "new", label: "New in" },
  { id: "best", label: "Bestsellers" },
  { id: "skin", label: "Skincare" },
  { id: "makeup", label: "Makeup" },
  { id: "hair", label: "Haircare" },
  { id: "body", label: "Bath & Body" },
];

export type Slide = {
  kicker: string;
  t1: string;
  t2: string;
  body: string;
  cta: string;
  img: string;
  alt: string;
  /** Hero background: a tint, the design's hero pink, or a campaign theme. */
  bg: Tint | "rose";
  /** Where the CTA goes. */
  href: string;
};

export const SLIDES: Slide[] = [
  { kicker: "Everyday essentials", t1: "Beauty,", t2: "collected.", body: "Running low on a favourite? Restock from our Kigali shop.", cta: "Shop all products", img: img("cat-makeup"), alt: "Woman applying lip colour", bg: "rose", href: "/shop" },
  { kicker: "Braiding Hair & Wigs", t1: "Braids,", t2: "your way.", body: "Planning your next braids? Find your colour and length.", cta: "Shop braiding hair", img: img("portrait-braids"), alt: "Woman with long box braids", bg: "lilac", href: "/shop?category=braiding-hair-wigs" },
  { kicker: "Haircare", t1: "Hair,", t2: "well loved.", body: "From wash day to your next twist-out, find care for your hair.", cta: "Shop haircare", img: img("portrait-hair"), alt: "Woman with natural curly hair", bg: "mint", href: "/shop?category=haircare" },
];

export const HAIR_SHADES: { name: string; hex: string; img: string }[] = [
  { name: "1 · Jet black", hex: "#121010", img: img("braids-1") },
  { name: "1B · Off black", hex: "#2A1E1A", img: img("braids-1b") },
  { name: "2 · Darkest brown", hex: "#3B2418", img: img("braids-2") },
  { name: "4 · Medium brown", hex: "#5C3A24", img: img("braids-4") },
  { name: "30 · Auburn", hex: "#8A4A22", img: img("braids-30") },
  { name: "27 · Honey blonde", hex: "#C98A3F", img: img("p-braidhair") },
  { name: "99J · Burgundy", hex: "#5E1A2B", img: img("braids-99j") },
  { name: "613 · Light blonde", hex: "#E8CF9A", img: img("braids-613") },
  { name: "Grey", hex: "#9A9A9A", img: img("braids-grey") },
];
export const HAIR_LENGTHS = ['20"', '26"', '30"'];

export const COLLECTIONS = {
  men: { label: "Men’s Grooming", ids: ["beard", "cleanser", "shampoo", "hairoil", "comb", "sun"] },
  pro: { label: "Professional Essentials", ids: ["comb", "sponge", "edge", "brow", "nails", "lashes", "bonnet", "braidhair"] },
} as const;
export type CollectionId = keyof typeof COLLECTIONS;

/** Design FAQ questions; bracketed placeholders replaced with the shop's own policy text. */
export const FAQS: { q: string; a: string }[] = [
  { q: "How is the delivery fee worked out?", a: "By straight-line distance band from our shop at Silverback Mall, Kicukiro to the pin you confirm (RWF 1,500 to 4,500 up to 20 km; our team sets the fee beyond 20 km). You see the exact fee and your total before you pay." },
  { q: "Which areas do you deliver to?", a: "Across the City of Kigali, sent from our shop at Silverback Mall, Kicukiro. Use the Deliver to picker at the top of the page to check your area and fee." },
  { q: "How do I pay?", a: "With MTN Mobile Money or Airtel Money — approve the prompt on your phone. Cards are not available yet." },
  { q: "Do I need an account?", a: "No. Check out with your name and phone number. We give you a private link to follow your order." },
  { q: "Can I return something?", a: "For a change-of-mind return, contact us within seven days of delivery: 7 times 24 hours from the moment the delivery is confirmed. The item must be unused and unopened, in its original packaging. Opened cosmetics and other hygiene-sensitive products can’t be returned for a change of mind." },
  { q: "How do offers and promo codes work?", a: "Each offer shows its end date and terms. Offer prices are off our regular shelf price. Promo codes are not available yet." },
  { q: "Can I send a gift box to someone else?", a: "Yes. At checkout, enter their name and phone number as the person receiving the order and drop the pin where they are. Gift notes are not available yet." },
];

export const FEST = {
  bf: img("black-friday"),
  gift: img("christmas-box"),
  mini: img("box-mini"),
  lux: img("box-luxury"),
  him: img("gifts-him"),
  build: img("box-build"),
  premium: img("box-premium"),
  ny: img("new-year"),
};

/** SAMPLE rankings for the "Bestseller" badge and the Bestsellers tab. */
export const BEST = ["shea", "lip", "cleanser", "edge", "braidhair", "serum", "honey", "foundation"];
/** Product of the week. */
export const POW = "serum";

export type ThemeId = "bf" | "dark" | "ny" | "routine" | "weekend";
export type CampaignId = "black-friday" | "12-days" | "christmas" | "new-year" | "new-routine" | "weekend";

export type Campaign = {
  name: string;
  dates: string;
  /** [month index, day] in Kigali, or null for "this Sunday". */
  end: [number, number] | null;
  top: string;
  short: string;
  dealTitle?: string;
  dealSub?: string;
  slide: { kicker: string; t1: string; t2: string; body: string; cta: string; img: string; alt: string };
  theme: ThemeId;
  /** Offer percentage by product id. */
  deals?: Record<string, number>;
};

export const CAMPAIGNS: Record<CampaignId, Campaign> = {
  "black-friday": {
    name: "Black Friday Weekend", dates: "27–30 Nov", end: [10, 30], top: "Up to 25% off selected products", short: "Black Friday · up to 25% off",
    dealTitle: "Up to 25% off selected favourites", dealSub: "Offer prices on the products below until Sunday night, while stock lasts.",
    slide: { kicker: "Black Friday Weekend · ends Sun 30 Nov", t1: "Black Friday.", t2: "Up to 25% off.", body: "Selected skincare, makeup and fragrance, this weekend only.", cta: "Shop the deals", img: FEST.bf, alt: "Serum, perfume, lipstick and eyeshadow palette on a black background with a gold ribbon" },
    theme: "bf", deals: { serum: 25, perfume: 20, shea: 20, night: 20, palette: 15, sun: 15, hairoil: 15, foundation: 10 },
  },
  "12-days": {
    name: "12 Days of Beauty", dates: "1–12 Dec", end: [11, 12], top: "A new deal every morning", short: "12 Days of Beauty · today’s deal",
    slide: { kicker: "12 Days of Beauty · 1–12 Dec", t1: "A new deal", t2: "every morning.", body: "Twelve days, twelve deals. Come back each day for the next one.", cta: "See today’s deal", img: FEST.gift, alt: "Burgundy gift box filled with skincare and a lip gloss" },
    theme: "dark",
  },
  christmas: {
    name: "Christmas Beauty Gifts", dates: "13–24 Dec", end: [11, 24], top: "Gift boxes and selected gift deals", short: "Christmas gifts · gift boxes",
    dealTitle: "Christmas gift deals", dealSub: "Selected gifts at offer prices until Christmas Eve, while stock lasts.",
    slide: { kicker: "Christmas Beauty Gifts · until 24 Dec", t1: "You know", t2: "their favourites.", body: "Build a gift box around the little things they love.", cta: "Shop gifts", img: FEST.gift, alt: "Burgundy gift box filled with skincare and a lip gloss" },
    theme: "dark", deals: { lip: 10, perfume: 10, shea: 10, palette: 10, beard: 10, bag: 15 },
  },
  "new-year": {
    name: "New Year Glow", dates: "25–31 Dec", end: [11, 31], top: "Makeup, skincare and fragrance offers", short: "New Year Glow · offers",
    dealTitle: "Your New Year’s Eve edit", dealSub: "Makeup, skincare and fragrance at offer prices until 31 December.",
    slide: { kicker: "New Year Glow · 25–31 Dec", t1: "Ready for", t2: "31 December.", body: "Makeup, skincare and fragrance for New Year’s Eve.", cta: "Shop the edit", img: FEST.ny, alt: "Eyeshadow palette, highlighter, lipstick and a brush with gold sparkles" },
    theme: "ny", deals: { palette: 15, gloss: 15, perfume: 15, foundation: 10, lip: 10, lashes: 15, serum: 10 },
  },
  "new-routine": {
    name: "New Year, New Routine", dates: "1–10 Jan", end: [0, 10], top: "Skincare and everyday essentials", short: "New routine · skincare offers",
    dealTitle: "Start the year with a routine", dealSub: "Skincare and everyday essentials at offer prices until 10 January.",
    slide: { kicker: "New Year, New Routine · 1–10 Jan", t1: "New year,", t2: "new routine.", body: "Skincare and everyday essentials to start the year.", cta: "Shop the offers", img: img("p-serum"), alt: "Glow C serum bottle" },
    theme: "routine", deals: { cleanser: 10, serum: 10, night: 10, sun: 10, shampoo: 10, leavein: 10 },
  },
  weekend: {
    name: "Weekend Beauty Deals", dates: "Fri–Sun", end: null, top: "Selected favourites, Friday to Sunday", short: "Weekend deals",
    dealTitle: "This weekend’s deals", dealSub: "Selected favourites at offer prices until Sunday night.",
    slide: { kicker: "Weekend Beauty Deals · Fri–Sun", t1: "Weekend", t2: "beauty deals.", body: "Selected favourites, Friday to Sunday.", cta: "Shop weekend deals", img: FEST.mini, alt: "Small pink gift box with lip balm, sponges, press-on nails and lip gloss" },
    theme: "weekend", deals: { lip: 10, shea: 10, edge: 10, nails: 15, comb: 10 },
  },
};
export const CAMP_ORDER: CampaignId[] = ["black-friday", "12-days", "christmas", "new-year", "new-routine"];

/** Themes whose backgrounds are dark (white text, white hero dots). */
export const DARK_THEMES: ThemeId[] = ["bf", "dark", "ny"];

export const DAYS: { t: string; ids: string[]; pct: number }[] = [
  { t: "Skincare essentials", ids: ["cleanser", "night"], pct: 15 },
  { t: "Lip care", ids: ["lip", "gloss", "honey"], pct: 15 },
  { t: "Fragrances", ids: ["perfume"], pct: 20 },
  { t: "Body care", ids: ["shea", "bodywash", "avocado"], pct: 15 },
  { t: "Makeup essentials", ids: ["palette", "foundation", "brow"], pct: 15 },
  { t: "Haircare", ids: ["shampoo", "leavein", "hairoil"], pct: 15 },
  { t: "Beauty accessories", ids: ["bag", "sponge", "comb"], pct: 20 },
  { t: "Facial care", ids: ["serum", "sun"], pct: 15 },
  { t: "Gifts for men", ids: ["beard", "cleanser", "comb"], pct: 15 },
  { t: "Premium beauty", ids: ["perfume", "serum", "night"], pct: 10 },
  { t: "Customer favourites", ids: ["lip", "shea", "edge"], pct: 15 },
  { t: "Grand finale", ids: ["palette", "perfume", "serum", "shea"], pct: 25 },
];

export const BOXES: { id: string; name: string; ids: string[]; img: string; alt: string }[] = [
  { id: "mini", name: "Mini Beauty Box", ids: ["honey", "sponge", "nails", "gloss"], img: FEST.mini, alt: "Pink gift box with lip balm, sponges, press-on nails and lip gloss" },
  { id: "essential", name: "Essential Glow Box", ids: ["cleanser", "lip", "shea"], img: FEST.build, alt: "Burgundy gift box with a gold ribbon" },
  { id: "premium", name: "Premium Beauty Box", ids: ["serum", "night", "foundation", "lip"], img: FEST.premium, alt: "Black gift box with skincare and a gold ribbon" },
  { id: "luxury", name: "Luxury Beauty Box", ids: ["perfume", "serum", "night", "palette"], img: FEST.lux, alt: "Ivory gift box with perfume, cream, serum and a gold compact" },
];

export const BUNDLES: { id: string; name: string; ids: string[]; off: number; tint: Tint }[] = [
  { id: "glow", name: "Glow Routine", ids: ["cleanser", "serum", "night"], off: 12, tint: "peach" },
  { id: "lips", name: "Lip Trio", ids: ["lip", "gloss", "honey"], off: 10, tint: "lilac" },
  { id: "braid", name: "Braid Day Kit", ids: ["braidhair", "edge", "bonnet"], off: 10, tint: "mint" },
  { id: "body", name: "Body Glow Set", ids: ["shea", "bodywash", "avocado"], off: 10, tint: "butter" },
];

export const GUIDES: { id: string; label: string; title: string; body: string; ids: string[]; look?: boolean }[] = [
  { id: "her", label: "For her", title: "Beauty gifts she will actually use.", body: "Everyday favourites from our shelf.", ids: ["lip", "palette", "shea", "perfume", "nails", "bag"] },
  { id: "him", label: "For him", title: "Gifts for him, sorted.", body: "Grooming he can use every day.", ids: ["beard", "cleanser", "sun", "hairoil", "comb", "perfume"] },
  { id: "u30", label: "Under RWF 30,000", title: "5 beauty gifts under RWF 30,000.", body: "Every one of these costs less than RWF 30,000.", ids: ["serum", "palette", "lip", "shea", "bag"] },
  { id: "party", label: "Christmas party look", title: "Get ready with us for a Christmas party.", body: "Prep, base, eyes and a bold lip: the full look in one cart.", ids: ["serum", "foundation", "palette", "lip", "gloss"], look: true },
  { id: "nye", label: "New Year’s Eve makeup", title: "Your New Year’s Eve makeup essentials.", body: "A smooth base, defined brows, a warm eye, lashes and a statement lip.", ids: ["foundation", "brow", "palette", "lashes", "lip"], look: true },
  { id: "skin", label: "Festive skincare", title: "Skincare you need this festive season.", body: "Cleanse, treat, protect and repair.", ids: ["cleanser", "serum", "sun", "night"], look: true },
  { id: "luxe", label: "Looks expensive", title: "Expensive-looking gifts on a budget.", body: "All under RWF 10,000.", ids: ["bag", "nails", "bonnet", "honey", "gloss"] },
];

export const BUDGETS = [30000, 50000, 75000];
export const EXAMPLES: Record<number, string[]> = {
  30000: ["lip", "honey", "nails", "sponge"],
  50000: ["serum", "lip", "shea", "nails"],
  75000: ["perfume", "serum", "lip", "honey"],
};
export const BUILD_IDS = ["lip", "gloss", "honey", "palette", "brow", "foundation", "serum", "cleanser", "night", "sun", "shea", "bodywash", "avocado", "perfume", "nails", "lashes", "bag", "sponge", "bonnet", "beard"];
export const BUILD_MAX = 6;
