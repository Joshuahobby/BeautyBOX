// The marketplace design's category row and its mega menus (DR-070), as plain data the shop
// header renders on every page. Built from the design's products and the current campaign.
// Department links go to the real shop pages; homepage-only views ("New in", "Made in
// Rwanda", collections, offers, gifts) link to the homepage section that shows them.
import {
  BOXES,
  CAMPAIGNS,
  CAMP_ORDER,
  COLLECTIONS,
  DEPARTMENTS,
  FEST,
  GUIDES,
  POW,
  type Tint,
} from "@/content/marketplace";
import {
  offerPct,
  offerPrice,
  rwf,
  type CampaignState,
  type MarketItem,
} from "./marketplace";

export type NavRow = { label: string; href: string; note?: string; strong?: boolean };

export type NavFeature = {
  href: string;
  img: string | null;
  /** A product tint, the campaign theme, or the deep burgundy. */
  bg: Tint | "theme" | "deep";
  kicker: string;
  name: string;
  priceText: string;
  cta: string;
};

export type NavEntry = {
  id: string;
  label: string;
  short?: string;
  /** Where a pointer click or the drawer goes. */
  href: string;
  red?: boolean;
  bold?: boolean;
  /** "Shop all" is hidden between 1,024 and 1,299 px, as in the design. */
  hideMid?: boolean;
  cols?: { h1: string; h2: string; h3: string; col1: NavRow[]; col2: NavRow[]; col3: NavRow[]; feat: NavFeature };
  all?: { cats: { label: string; img: string; tint: Tint; href: string }[]; picks: NavRow[] };
};

export type MarketNav = { entries: NavEntry[]; campaignTheme: CampaignState["theme"] };

const UNDER = "/shop?maxPriceRwf=10000&sort=PRICE_ASC";
const view = (v: string) => `/?view=${v}#mk-shelf`;

export function buildNav(items: MarketItem[], state: CampaignState): MarketNav {
  const byId = (id: string) => items.find((i) => i.id === id);
  const pow = byId(POW) ?? items[0];
  const deals = items
    .filter((i) => offerPct(state, i) > 0 && i.id !== POW)
    .sort((a, b) => offerPct(state, b) - offerPct(state, a) || a.rank - b.rank);
  const shopAll = (category?: string) => (category ? "/shop?category=" + encodeURIComponent(category) : "/shop");

  const entries: NavEntry[] = [];

  // Offers
  const top = deals[0] ?? pow;
  entries.push({
    id: "offers",
    label: "Offers",
    href: state.id ? "/#mk-deals" : "/#mk-bundles",
    red: true,
    cols: {
      h1: state.id ? "Now on" : "Offers",
      h2: "Season calendar",
      h3: "Save more",
      col1: [
        ...(state.id
          ? [
              { label: state.name, href: "/#mk-deals", strong: true },
              { label: "All deals", href: "/#mk-deals", note: state.endsText.replace("Ends ", "") },
            ]
          : [{ label: "No campaign running", href: "/#mk-bundles" }]),
        { label: "Product of the week", href: "/#top", note: pow?.name ?? "" },
        { label: "Offer terms", href: state.id ? "/#mk-deals" : "/#mk-faq" },
      ],
      col2: CAMP_ORDER.map((k) => ({
        label: CAMPAIGNS[k].name,
        href: k === state.id ? "/#mk-deals" : "/#mk-gifts",
        note: k === state.id ? "Now" : CAMPAIGNS[k].dates,
        strong: k === state.id,
      })),
      col3: [
        { label: "Bundle & save", href: "/#mk-bundles" },
        { label: "Bestsellers", href: view("best") },
        { label: "Under RWF 10,000", href: UNDER },
        { label: "Promo codes", href: "/#mk-faq" },
      ],
      feat: {
        href: top ? top.href : "/shop",
        img: top?.img ?? null,
        bg: state.id ? "theme" : (top?.tint ?? "pink"),
        kicker: top && offerPct(state, top) ? "Top deal · −" + offerPct(state, top) + "%" : "Product of the week",
        name: top?.name ?? "",
        priceText: top ? rwf(offerPrice(state, top)) : "",
        cta: "View product",
      },
    },
  });

  // Gifts
  entries.push({
    id: "gifts",
    label: "Gifts",
    href: "/#mk-gifts",
    cols: {
      h1: "Gift boxes",
      h2: "Gift guides",
      h3: "By budget",
      col1: [
        ...BOXES.map((b) => ({ label: b.name, href: "/#mk-boxes", note: b.ids.length + " products" })),
        { label: "Build your own BeautyBOX", href: "/#mk-build", strong: true },
      ],
      col2: GUIDES.filter((g) => g.id !== "u30" && g.id !== "luxe").map((g) => ({
        label: g.label,
        href: `/?guide=${g.id}#mk-guides`,
      })),
      col3: [
        { label: "Under RWF 10,000", href: "/?guide=luxe#mk-guides" },
        { label: "Under RWF 30,000", href: "/?guide=u30#mk-guides" },
        { label: "What RWF 50,000 gets you", href: "/?build=50000#mk-build" },
        { label: "Gifts for him", href: "/?guide=him#mk-guides" },
      ],
      feat: {
        href: "/#mk-gifts",
        img: FEST.gift,
        bg: "deep",
        kicker: state.inSeason ? "Christmas gifts" : "Gifts",
        name: state.inSeason ? "The Season to Glow" : "Gift boxes",
        priceText: "Boxes from RWF 20,000",
        cta: "Shop gifts",
      },
    },
  });

  // Shop all
  entries.push({
    id: "all",
    label: "Shop all",
    href: "/shop",
    bold: true,
    hideMid: true,
    all: {
      cats: DEPARTMENTS.map((d) => ({ label: d.label, img: d.img, tint: d.tint, href: shopAll(d.categorySlug) })),
      picks: [
        { label: "New in", href: view("new") },
        { label: "Under RWF 10,000", href: UNDER },
        { label: "Made in Rwanda", href: view("local") },
        { label: COLLECTIONS.men.label, href: view("men") },
        { label: COLLECTIONS.pro.label, href: view("pro") },
        { label: "Bestsellers", href: view("best") },
        { label: "Gift boxes", href: "/#mk-boxes" },
        { label: "Bundle & save", href: "/#mk-bundles" },
        { label: "Braiding hair colours", href: "/#mk-braids" },
      ],
    },
  });

  // Departments
  for (const d of DEPARTMENTS) {
    const deptItems = items.filter((i) => i.dept === d.id);
    const base = shopAll(d.categorySlug);
    const types: NavRow[] = [];
    for (const item of deptItems) {
      if (types.some((t) => t.label === item.type)) continue;
      types.push({ label: item.type, href: shopAll(item.categorySlug) });
    }
    const brands: NavRow[] = [];
    for (const item of deptItems) {
      if (brands.some((b) => b.label === item.brand)) continue;
      brands.push({ label: item.brand, href: base + "&brand=" + encodeURIComponent(item.brand) });
    }
    const under = deptItems.filter((i) => i.price <= 10000).length;
    const local = deptItems.filter((i) => i.local).length;
    const feat = [...deptItems].sort((a, b) => a.rank - b.rank)[0];
    entries.push({
      id: d.id,
      label: d.label,
      short: d.short,
      href: base,
      cols: {
        h1: "Shop by type",
        h2: "Brands",
        h3: "Quick picks",
        col1: [{ label: "All " + d.label, href: base, strong: true }, ...types],
        col2: brands,
        col3: [
          ...(under ? [{ label: "Under RWF 10,000", href: base + "&maxPriceRwf=10000&sort=PRICE_ASC" }] : []),
          ...(local ? [{ label: "Made in Rwanda", href: view("local") }] : []),
          { label: "Newest first", href: base + "&sort=NEWEST" },
          { label: "Price: low to high", href: base + "&sort=PRICE_ASC" },
        ],
        feat: feat
          ? {
              href: feat.href,
              img: feat.img,
              bg: feat.tint,
              kicker: "Featured",
              name: feat.name,
              priceText: rwf(offerPrice(state, feat)),
              cta: "View product",
            }
          : { href: base, img: d.img, bg: d.tint, kicker: "Featured", name: d.label, priceText: "", cta: "Shop now" },
      },
    });
  }

  entries.push({ id: "local", label: "Made in Rwanda", href: view("local"), red: true });

  return { entries, campaignTheme: state.theme };
}
