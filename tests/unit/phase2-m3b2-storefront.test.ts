import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ShopsPage, { generateMetadata as shopsMetadata } from "@/app/(shop)/shops/page";
import { ShopperChoice } from "@/app/(shop)/orders/[orderId]/OrderActions";
import { CheckoutSummary, PickupLegs } from "@/app/(shop)/checkout/parts";
import { ProductCard } from "@/components/commerce/ProductCard";
import { SiteHeader } from "@/components/layout/SiteHeader";
import { ProgressPill, ShopCard, ShopRating, ShopStatusPill, SoldBy } from "@/components/shop/ShopBits";
import {
  bagBlocksCheckout,
  bagLimitNotice,
  bagProblemFrom,
  bagShopNames,
  closedShopNote,
  countLabel,
  coversExtraPickups,
  cutoffBanner,
  EXTRA_PICKUPS_COVERED,
  formatKigaliDeadline,
  groupLinesByShop,
  HELD_AT_HUB,
  isOverShopLimit,
  MARKETPLACE_EMAIL_HELP,
  MARKETPLACE_EMAIL_INVALID,
  MARKETPLACE_EMAIL_MISSING,
  marketplaceBag,
  multiShopOrderCopy,
  nameList,
  navWithShops,
  needsRecipientEmail,
  pickupLegLabel,
  pickupLegs,
  recipientEmailIssue,
  shareShopHref,
  shopHref,
  shopInitials,
  shopLimitCopy,
  shopPartStatus,
  shopperChoiceCopy,
  shopperChoiceOutcome,
  shopStatus,
  shopStatusText,
  soldBy,
  tripShopsLabel,
  tripStatus,
} from "@/components/shop/marketplace";
import type { MarketNav } from "@/lib/market-nav";
import type { Cart, CartLine, CartMarketplace } from "@/lib/types";
import type { PublicProduct } from "@/modules/catalog/catalog";
import { assertBagParcelCapacity, assertInterVendorSpread, assertVendorCap } from "@/modules/delivery/marketplace-delivery";
import { formatRwf } from "@/modules/shared/money";
import type { PublicShop } from "@/modules/shops/shops";

// Phase 2 M3b-2, Task 2 (Wave B): the storefront's marketplace rules and wording. Everything here
// is synthetic and runs without a database, a browser or a network.

const { settings, listPublicShops } = vi.hoisted(() => ({
  settings: { marketplaceEnabled: false },
  listPublicShops: vi.fn(async (): Promise<unknown[]> => []),
}));
vi.mock("@/modules/settings/settings", () => ({ currentSettings: async () => settings }));
vi.mock("@/modules/shops/shops", () => ({ listPublicShops }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), usePathname: () => "/" }));
// The header's and the card's interactive parts need a browser and the cart; they are not under test.
vi.mock("@/components/layout/HeaderClient", () => ({
  CartButton: () => null,
  CategoriesMenu: () => null,
  StickyHeader: ({ children }: { children: unknown }) => children,
  CategoryRow: ({ nav }: { nav: MarketNav }) =>
    createElement("ul", { "data-row": "categories" }, nav.entries.map((entry) => createElement("li", { key: entry.id }, createElement("a", { href: entry.href }, entry.label)))),
}));
vi.mock("@/components/layout/DeliverTo", () => ({ DeliverTo: () => null }));
vi.mock("@/components/pwa/SaveProduct", () => ({ SaveProduct: () => null }));
vi.mock("@/components/commerce/QuickAdd", () => ({ QuickAdd: () => null }));
vi.mock("@/components/cart/CartProductImage", () => ({ CartProductImage: () => null }));

const html = (element: ReactElement) => renderToStaticMarkup(element);
/** What a shopper reads: the markup without its tags. */
const textOf = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const BANNED = /\bslug\b|\bSKU\b|\bbps\b|clawback|VendorOrder|FulfillmentStop|→/i;

function line(overrides: Partial<CartLine> & { variantId: string }): CartLine {
  return {
    productSlug: "synthetic-product",
    title: "Synthetic product",
    sku: "SYN-1",
    attributes: {},
    quantity: 1,
    unitPriceRwf: 5000,
    regularUnitPriceRwf: null,
    offerPercentOff: null,
    previousUnitPriceRwf: null,
    bundleSavingRwf: 0,
    bundleNames: [],
    lineTotalRwf: 5000,
    availableQuantity: 5,
    issues: [],
    ...overrides,
  };
}

const OWN = { name: "BeautyBOX Official", slug: "beautybox-official", isFirstParty: true, openNow: true, nextOpenLabel: null };
const GLOW = { name: "Kigali Glow", slug: "kigali-glow", isFirstParty: false, openNow: true, nextOpenLabel: null };
const INZOZI = { name: "Inzozi Beauty", slug: "inzozi-beauty", isFirstParty: false, openNow: false, nextOpenLabel: "Opens tomorrow at 08:00" };
const NO_PAGE = { name: "Umucyo Hair", slug: null, isFirstParty: false, openNow: false, nextOpenLabel: null };

function bag(overrides: Partial<CartMarketplace> = {}): CartMarketplace {
  return {
    hasThirdPartyItems: true,
    thirdPartyShopCount: 2,
    maxVendorsPerOrder: 4,
    afterKigaliCutoff: false,
    cutoffLabel: null,
    totalUnits: 3,
    maxBagTotalUnits: 20,
    bulkyUnits: 0,
    maxBagBulkyItems: 2,
    ...overrides,
  };
}

function cart(lines: CartLine[], marketplace?: CartMarketplace): Cart {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    version: 1,
    lines,
    subtotalRwf: lines.reduce((sum, l) => sum + l.lineTotalRwf, 0),
    currency: "RWF",
    expiresAt: "2026-12-24T10:00:00.000Z",
    canCheckout: true,
    paymentPending: false,
    checkoutId: null,
    savedForLater: null,
    ...(marketplace ? { marketplace } : {}),
  };
}

function product(seller?: PublicProduct["seller"]): PublicProduct {
  return {
    id: "00000000-0000-4000-8000-0000000000aa",
    slug: "synthetic-serum",
    title: "Synthetic serum",
    brand: "Synthetic brand",
    categorySlug: "skincare",
    categoryTitle: "Skincare",
    description: "A synthetic product for tests.",
    packSize: "30 ml",
    optionLabel: null,
    isDemo: false,
    images: [],
    variants: [{ id: "00000000-0000-4000-8000-0000000000ab", priceRwf: 12000, regularPriceRwf: null, isAvailable: true }] as unknown as PublicProduct["variants"],
    offer: null,
    ratingCount: 0,
    ratingAverage: null,
    ...(seller ? { seller } : {}),
  };
}

function shop(overrides: Partial<PublicShop> = {}): PublicShop {
  return {
    slug: "kigali-glow",
    name: "Kigali Glow",
    isFirstParty: false,
    neighborhood: "Kimihurura",
    bio: null,
    logoUrl: null,
    bannerUrl: null,
    ratingCount: 0,
    ratingAverage: null,
    productCount: 12,
    openNow: true,
    nextOpenLabel: null,
    hours: null,
    ...overrides,
  };
}

const NAV: MarketNav = {
  entries: [{ id: "makeup", label: "Makeup", href: "/shop?category=makeup" }] as MarketNav["entries"],
  campaignTheme: "none" as MarketNav["campaignTheme"],
};

beforeEach(() => {
  settings.marketplaceEnabled = false;
  listPublicShops.mockClear();
  listPublicShops.mockResolvedValue([]);
});

describe("counts and lists", () => {
  it("uses the right word for a count", () => {
    expect(countLabel(1, "shop", "shops")).toBe("1 shop");
    expect(countLabel(0, "shop", "shops")).toBe("0 shops");
    expect(countLabel(4, "shop", "shops")).toBe("4 shops");
  });

  it("joins names the way a person says them", () => {
    expect(nameList(["Kigali Glow"])).toBe("Kigali Glow");
    expect(nameList(["Kigali Glow", "Inzozi Beauty"])).toBe("Kigali Glow and Inzozi Beauty");
    expect(nameList(["A", "B", "C"])).toBe("A, B, and C");
  });
});

describe("shop monogram (no logo has a reviewed public copy yet)", () => {
  it("takes the first character of the first two words", () => {
    expect(shopInitials("Kigali Glow")).toBe("KG");
    expect(shopInitials("kigali glow studio")).toBe("KG");
    expect(shopInitials("Inzozi")).toBe("I");
    expect(shopInitials("24 Seven Beauty")).toBe("2S");
  });

  it("keeps an accented letter whole, composed or not", () => {
    expect(shopInitials("Élan Beauté")).toBe("ÉB");
    // "e" followed by a combining acute accent is still one character to the shopper.
    expect(shopInitials("e\u0301lan")).toBe("É");
    expect(shopInitials("ñandú")).toBe("Ñ");
  });

  it("never cuts an emoji in half", () => {
    const family = "\u{1F469}\u200D\u{1F469}\u200D\u{1F467}";
    const nails = "\u{1F485}\u{1F3FE}";
    expect(shopInitials(`${family} Salon`)).toBe(`${family}S`);
    expect(shopInitials(`${nails} Nails`)).toBe(`${nails}N`);
    // No lone surrogate survives in the monogram.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(shopInitials(`${family} ${nails}`))).toBe(false);
  });

  it("skips punctuation and answers nothing for a name with no letter", () => {
    expect(shopInitials("  'Glow' & Co.  ")).toBe("GC");
    expect(shopInitials("— Glow")).toBe("G");
    expect(shopInitials("")).toBe("");
    expect(shopInitials("   ")).toBe("");
    expect(shopInitials("!!! ---")).toBe("");
  });

  it("is drawn on the shop card, with the shop's name printed beside it", () => {
    const card = html(createElement(ShopCard, { shop: shop() }));
    expect(card).toContain(">KG<");
    expect(card).toContain('href="/shops/kigali-glow"');
    expect(card).not.toContain("<img");
    expect(textOf(card)).toContain("Kimihurura, Kigali");
    expect(textOf(card)).toContain("New shop");
    expect(textOf(card)).toContain("12 products");
    expect(textOf(card)).toContain("Open now");
  });
});

describe("shop facts", () => {
  it("says open or closed in words, with when a closed shop opens next", () => {
    expect(shopStatus({ openNow: true, nextOpenLabel: "ignored while open" })).toEqual({ open: true, label: "Open now", note: null });
    const closed = shopStatus({ openNow: false, nextOpenLabel: "Opens tomorrow at 08:00" });
    expect(closed).toEqual({ open: false, label: "Closed now", note: "Opens tomorrow at 08:00" });
    expect(shopStatusText(closed)).toBe("Closed now · Opens tomorrow at 08:00");
    expect(shopStatusText(shopStatus({ openNow: false, nextOpenLabel: null }))).toBe("Closed now");
  });

  it("shows the status as an icon and words, never colour alone", () => {
    for (const status of [shopStatus(GLOW), shopStatus(INZOZI)]) {
      const pill = html(createElement(ShopStatusPill, { status }));
      expect(pill).toContain("<svg");
      expect(pill).toContain('aria-hidden="true"');
      expect(textOf(pill)).toContain(status.label);
    }
    expect(textOf(html(createElement(ShopStatusPill, { status: shopStatus(INZOZI) })))).toContain("Opens tomorrow at 08:00");
  });

  it('says "New shop" until there is a rating', () => {
    const rating = (ratingCount: number, ratingAverage: number | null) => html(createElement(ShopRating, { shop: { ratingCount, ratingAverage } }));
    expect(textOf(rating(0, null))).toBe("New shop");
    expect(textOf(rating(3, null))).toBe("New shop");
    // On the screen "4.6 from 12 customers"; read aloud, the number says what it counts.
    expect(textOf(rating(1, 5))).toBe("5.0 out of 5 stars from 1 customer");
    expect(textOf(rating(12, 4.6))).toBe("4.6 out of 5 stars from 12 customers");
    expect(rating(12, 4.6)).toContain('<span class="visually-hidden">out of 5 stars </span>');
  });

  it("builds the shop page address and the WhatsApp share link", () => {
    expect(shopHref("kigali-glow")).toBe("/shops/kigali-glow");
    expect(shopHref("a/b c")).toBe("/shops/a%2Fb%20c");
    const share = shareShopHref("Glow & Co", "https://example.test/shops/glow-co");
    expect(share.startsWith("https://wa.me/?text=")).toBe(true);
    expect(decodeURIComponent(share.slice("https://wa.me/?text=".length))).toBe("Glow & Co on BeautyBOX Kigali: https://example.test/shops/glow-co");
  });
});

describe("marketplace off: the Phase 1 shop is unchanged", () => {
  it("leaves the header's category row alone", () => {
    expect(navWithShops(NAV, false)).toBe(NAV);
    const off = html(createElement(SiteHeader, { nav: NAV, topLong: "Long", topShort: "Short" }));
    expect(off).not.toContain("/shops");
    expect(textOf(off)).not.toMatch(/\bShops\b/);
    expect(html(createElement(SiteHeader, { nav: NAV, topLong: "Long", topShort: "Short", marketplaceEnabled: false }))).toBe(off);
  });

  it('adds "Shops" to the row only while the marketplace is open', () => {
    const open = navWithShops(NAV, true);
    expect(open.entries.map((entry) => entry.label)).toEqual(["Makeup", "Shops"]);
    expect(open.entries.at(-1)).toMatchObject({ href: "/shops" });
    expect(NAV.entries).toHaveLength(1);
    const on = html(createElement(SiteHeader, { nav: NAV, topLong: "Long", topShort: "Short", marketplaceEnabled: true }));
    expect(on).toContain('<a href="/shops">Shops</a>');
  });

  it('never says "Sold by" for BeautyBOX\'s own products or a product with no seller', () => {
    expect(soldBy(undefined)).toBeNull();
    expect(soldBy(null)).toBeNull();
    expect(soldBy({ name: "BeautyBOX Official", slug: "beautybox-official", isFirstParty: true })).toBeNull();
    const plain = html(createElement(ProductCard, { product: product() }));
    const own = html(createElement(ProductCard, { product: product({ name: "BeautyBOX Official", slug: "beautybox-official", isFirstParty: true }) }));
    expect(plain).not.toContain("Sold by");
    expect(own).toBe(plain);
  });

  it("treats every bag without a marketplace shop's goods as an ordinary bag", () => {
    expect(marketplaceBag(null)).toBeNull();
    expect(marketplaceBag(undefined)).toBeNull();
    expect(marketplaceBag(cart([line({ variantId: "v1" })]))).toBeNull();
    const ownOnly = bag({ hasThirdPartyItems: false, thirdPartyShopCount: 0, afterKigaliCutoff: true, cutoffLabel: "16:30", totalUnits: 99 });
    expect(marketplaceBag(cart([line({ variantId: "v1", seller: OWN })], ownOnly))).toBeNull();
    expect(cutoffBanner(null)).toBeNull();
    expect(bagLimitNotice(null)).toBeNull();
    expect(isOverShopLimit(null)).toBe(false);
    expect(bagBlocksCheckout(null)).toBe(false);
  });

  it("keeps the e-mail address optional and shows no shop pickups at checkout", () => {
    expect(needsRecipientEmail({ requiresRecipientEmail: false }, cart([line({ variantId: "v1", seller: OWN })]))).toBe(false);
    expect(needsRecipientEmail(null, null)).toBe(false);
    expect(pickupLegs({ deliveryLegs: null })).toEqual([]);
    expect(coversExtraPickups({ deliveryLegs: null, extraStopFeeAbsorbedRwf: 0 })).toBe(false);
    expect(html(createElement(PickupLegs, { checkout: { deliveryLegs: null, extraStopFeeAbsorbedRwf: 0 } }))).toBe("");
    const summary = html(createElement(CheckoutSummary, { cart: cart([line({ variantId: "v1", seller: OWN })]), deliveryRwf: 1500 }));
    expect(summary).not.toContain("Sold by");
  });

  it("keeps the order page's wording for an order from one place", () => {
    expect(multiShopOrderCopy({ vendorSlices: [] })).toBeNull();
    expect(multiShopOrderCopy({ vendorSlices: [{}] })).toBeNull();
    expect(shopperChoiceOutcome("NONE")).toBeNull();
    expect(html(createElement(ShopperChoice, { orderId: "o", version: 1, choice: { state: "NONE", deadlineAt: null, remainingProductsRwf: 0, cancelledShopNames: [] } }))).toBe("");
  });

  it("says the shops are coming, without reading a single shop", async () => {
    const page = html(await ShopsPage());
    expect(textOf(page)).toContain("Marketplace shops coming soon");
    expect(page).toContain('href="/shop"');
    expect(listPublicShops).not.toHaveBeenCalled();
    expect(await shopsMetadata()).toMatchObject({ title: "Shops", robots: { index: false } });
  });
});

describe("marketplace open: shops and attribution", () => {
  it("lists the shops on /shops", async () => {
    settings.marketplaceEnabled = true;
    listPublicShops.mockResolvedValue([shop(), shop({ slug: "inzozi-beauty", name: "Inzozi Beauty", openNow: false, nextOpenLabel: "Opens tomorrow at 08:00", ratingCount: 12, ratingAverage: 4.6 })]);
    const page = html(await ShopsPage());
    expect(listPublicShops).toHaveBeenCalledTimes(1);
    expect(page).toContain('href="/shops/kigali-glow"');
    expect(page).toContain('href="/shops/inzozi-beauty"');
    expect(textOf(page)).toContain("Closed now");
    expect(textOf(page)).toContain("Opens tomorrow at 08:00");
    expect(textOf(page)).toContain("4.6 out of 5 stars from 12 customers");
    expect(textOf(page)).not.toContain("coming soon");
    expect((await shopsMetadata()).robots).toBeUndefined();
  });

  it("has a calm empty state when no shop is open yet", async () => {
    settings.marketplaceEnabled = true;
    const page = html(await ShopsPage());
    expect(textOf(page)).toContain("No shops are open here yet");
    expect(page).toContain('href="/shop"');
  });

  it('says "Sold by" with a link to the shop, and without one when the shop has no page', () => {
    expect(soldBy({ name: "Kigali Glow", slug: "kigali-glow", isFirstParty: false })).toEqual({ name: "Kigali Glow", href: "/shops/kigali-glow" });
    expect(soldBy({ name: "Umucyo Hair", slug: null, isFirstParty: false })).toEqual({ name: "Umucyo Hair", href: null });
    const linked = html(createElement(ProductCard, { product: product({ name: "Kigali Glow", slug: "kigali-glow", isFirstParty: false }) }));
    expect(linked).toContain('Sold by <a href="/shops/kigali-glow">Kigali Glow</a>');
    const unlinked = html(createElement(SoldBy, { seller: { name: "Umucyo Hair", href: null } }));
    expect(textOf(unlinked)).toBe("Sold by Umucyo Hair");
    expect(unlinked).not.toContain("<a");
  });
});

describe("multi-shop cart", () => {
  const lines = [
    line({ variantId: "v1", seller: GLOW }),
    line({ variantId: "v2", seller: OWN }),
    line({ variantId: "v3", seller: INZOZI }),
    line({ variantId: "v4", seller: GLOW }),
    line({ variantId: "v5", seller: null }),
    line({ variantId: "v6", seller: NO_PAGE }),
  ];

  it("puts each line under the shop that sells it, in the order the shops first appear", () => {
    const groups = groupLinesByShop(lines);
    expect(groups.map((group) => [group.name, group.lines.map((l) => l.variantId)])).toEqual([
      ["Kigali Glow", ["v1", "v4"]],
      ["BeautyBOX Official", ["v2"]],
      ["Inzozi Beauty", ["v3"]],
      ["Umucyo Hair", ["v6"]],
      ["Items no longer available", ["v5"]],
    ]);
    expect(new Set(groups.map((group) => group.key)).size).toBe(groups.length);
  });

  it("links and saves only a marketplace shop that has a page", () => {
    const [glow, own, inzozi, noPage, gone] = groupLinesByShop(lines);
    expect(glow).toMatchObject({ href: "/shops/kigali-glow", saveSlug: "kigali-glow", isFirstParty: false });
    // BeautyBOX's own shop is linked, but it is never saved for later.
    expect(own).toMatchObject({ href: "/shops/beautybox-official", saveSlug: null, isFirstParty: true });
    expect(inzozi).toMatchObject({ saveSlug: "inzozi-beauty", status: { open: false, note: "Opens tomorrow at 08:00" } });
    expect(noPage).toMatchObject({ href: null, saveSlug: null });
    expect(gone).toMatchObject({ href: null, saveSlug: null, status: null });
    expect(bagShopNames(lines)).toEqual(["Kigali Glow", "Inzozi Beauty", "Umucyo Hair"]);
  });

  it("survives a bag rebuilt offline: no marketplace facts, no seller, no parcel class", () => {
    const offline = [line({ variantId: "v1" }), line({ variantId: "v2" })];
    expect("seller" in offline[0]!).toBe(false);
    expect("parcelClass" in offline[0]!).toBe(false);
    const offlineCart = cart(offline);
    expect("marketplace" in offlineCart).toBe(false);
    expect(marketplaceBag(offlineCart)).toBeNull();
    expect(needsRecipientEmail(null, offlineCart)).toBe(false);
    const groups = groupLinesByShop(offline);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ name: "Items no longer available", href: null, saveSlug: null, status: null });
    expect(bagShopNames(offline)).toEqual([]);
    expect(soldBy(offline[0]!.seller)).toBeNull();
    expect(html(createElement(CheckoutSummary, { cart: offlineCart, deliveryRwf: null }))).not.toContain("Sold by");
  });

  it("tells the after-cutoff banner apart from a closed shop before the cutoff", () => {
    const [, own, inzozi, noPage] = groupLinesByShop(lines);
    const before = bag();
    const after = bag({ afterKigaliCutoff: true, cutoffLabel: "16:30" });

    expect(cutoffBanner(before)).toBeNull();
    expect(cutoffBanner(after)).toBe("After 16:30 Kigali cutoff — arrives tomorrow morning");
    expect(cutoffBanner(bag({ afterKigaliCutoff: true, cutoffLabel: "15:00" }))).toBe("After 15:00 Kigali cutoff — arrives tomorrow morning");
    expect(cutoffBanner(bag({ afterKigaliCutoff: true, cutoffLabel: null }))).toBe("After 16:30 Kigali cutoff — arrives tomorrow morning");

    const note = closedShopNote(inzozi!, before);
    expect(note).toBe("Inzozi Beauty is closed now, so this order waits until it opens. Save this shop for later to get your other items sooner.");
    expect(note).not.toContain("cutoff");
    // No "save" advice for a shop that cannot be saved.
    expect(closedShopNote(noPage!, before)).toBe("Umucyo Hair is closed now, so this order waits until it opens.");
    // After the cutoff the banner already says tomorrow morning: no second warning per shop.
    expect(closedShopNote(inzozi!, after)).toBeNull();
    // An open shop, BeautyBOX's own shop and an ordinary bag get no note.
    expect(closedShopNote(groupLinesByShop(lines)[0]!, before)).toBeNull();
    expect(closedShopNote({ ...own!, status: { open: false, label: "Closed now", note: null } }, before)).toBeNull();
    expect(closedShopNote(inzozi!, null)).toBeNull();
  });

  it("stops the bag at the shop limit, counting marketplace shops only", () => {
    expect(isOverShopLimit(bag({ thirdPartyShopCount: 4 }))).toBe(false);
    expect(isOverShopLimit(bag({ thirdPartyShopCount: 5 }))).toBe(true);
    expect(bagBlocksCheckout(bag({ thirdPartyShopCount: 4 }))).toBe(false);
    expect(bagBlocksCheckout(bag({ thirdPartyShopCount: 5 }))).toBe(true);
    const copy = shopLimitCopy(bag({ thirdPartyShopCount: 5 }));
    expect(copy.title).toBe("Too many shops for one delivery");
    expect(copy.body).toBe("One delivery collects from up to 4 shops, plus BeautyBOX. Your bag has items from 5 shops. Save a shop for later or remove its items to continue.");
    expect(shopLimitCopy(bag({ thirdPartyShopCount: 2, maxVendorsPerOrder: 1 })).body).toContain("up to 1 shop, plus BeautyBOX");
  });

  it("guides the shopper as the bag fills, and blocks only past a limit", () => {
    expect(bagLimitNotice(bag({ totalUnits: 15 }))).toBeNull();
    expect(bagLimitNotice(bag({ totalUnits: 16 }))).toMatchObject({ blocking: false, title: "Your bag is nearly full: 16 of 20 items.", body: "4 more items fit in this delivery." });
    expect(bagLimitNotice(bag({ totalUnits: 19 }))).toMatchObject({ blocking: false, body: "1 more item fits in this delivery." });
    expect(bagLimitNotice(bag({ totalUnits: 20 }))).toMatchObject({ blocking: false, title: "Your bag is full: 20 of 20 items." });
    expect(bagLimitNotice(bag({ totalUnits: 21 }))).toMatchObject({ blocking: true, title: "Your bag has 21 items. One delivery carries up to 20 items." });
    expect(bagLimitNotice(bag({ bulkyUnits: 2 }))).toMatchObject({ blocking: false, title: "Your bag has all the bulky items one delivery carries (2 bulky items)." });
    expect(bagLimitNotice(bag({ bulkyUnits: 3 }))).toMatchObject({ blocking: true, title: "Your bag has 3 bulky items. One delivery carries up to 2 bulky items." });
    expect(bagBlocksCheckout(bag({ totalUnits: 20 }))).toBe(false);
    expect(bagBlocksCheckout(bag({ totalUnits: 21 }))).toBe(true);
    expect(bagBlocksCheckout(bag({ bulkyUnits: 3 }))).toBe(true);
    // No bulky item is allowed at all: an ordinary bag gets no "all the bulky items" notice.
    expect(bagLimitNotice(bag({ maxBagBulkyItems: 0 }))).toBeNull();
  });

  it("says nothing about limits it cannot trust", () => {
    for (const broken of [{ maxBagTotalUnits: 0 }, { maxBagTotalUnits: Number.NaN }, { maxBagTotalUnits: 2.5 }, { maxBagBulkyItems: -1 }]) {
      expect(bagLimitNotice(bag({ totalUnits: 500, bulkyUnits: 500, ...broken }))).toBeNull();
      expect(bagBlocksCheckout(bag({ totalUnits: 500, bulkyUnits: 500, ...broken }))).toBe(false);
    }
  });
});

describe("multi-origin checkout", () => {
  const LEGS = [
    { sellerName: "Kigali Glow", distanceBand: "4-6 km", feeRwf: 2500 },
    { sellerName: "Inzozi Beauty", distanceBand: null, feeRwf: 1500 },
  ];

  it("requires the e-mail address for an order with a marketplace shop's goods", () => {
    expect(needsRecipientEmail({ requiresRecipientEmail: true }, null)).toBe(true);
    // The bag says so before the checkout has been reloaded.
    expect(needsRecipientEmail({ requiresRecipientEmail: false }, cart([line({ variantId: "v1", seller: GLOW })], bag()))).toBe(true);
    expect(needsRecipientEmail(undefined, cart([line({ variantId: "v1", seller: GLOW })], bag()))).toBe(true);
    expect(MARKETPLACE_EMAIL_HELP).toBe("Required for marketplace orders so we can send your receipt and private tracking link.");
  });

  it("checks the required e-mail address in the browser first", () => {
    expect(recipientEmailIssue("")).toBe(MARKETPLACE_EMAIL_MISSING);
    expect(recipientEmailIssue("   ")).toBe(MARKETPLACE_EMAIL_MISSING);
    expect(recipientEmailIssue("not an address")).toBe(MARKETPLACE_EMAIL_INVALID);
    expect(recipientEmailIssue("shopper@")).toBe(MARKETPLACE_EMAIL_INVALID);
    expect(recipientEmailIssue("  shopper@example.test ")).toBeNull();
  });

  it("lists the shop pickups only for two or more legs", () => {
    expect(pickupLegs(null)).toEqual([]);
    expect(pickupLegs({ deliveryLegs: null })).toEqual([]);
    expect(pickupLegs({ deliveryLegs: [] })).toEqual([]);
    // One leg is not null, and still an ordinary delivery from one place.
    expect(pickupLegs({ deliveryLegs: [LEGS[0]!] })).toEqual([]);
    expect(pickupLegs({ deliveryLegs: LEGS })).toEqual(LEGS);
    expect(html(createElement(PickupLegs, { checkout: { deliveryLegs: [LEGS[0]!], extraStopFeeAbsorbedRwf: 0 } }))).toBe("");
  });

  it("says BeautyBOX covers the extra pickups only when an extra fee was absorbed", () => {
    expect(coversExtraPickups({ deliveryLegs: [LEGS[0]!], extraStopFeeAbsorbedRwf: 0 })).toBe(false);
    expect(coversExtraPickups({ deliveryLegs: LEGS, extraStopFeeAbsorbedRwf: 0 })).toBe(false);
    expect(coversExtraPickups({ deliveryLegs: null, extraStopFeeAbsorbedRwf: 500 })).toBe(true);
    expect(pickupLegLabel(LEGS[0]!)).toBe("Kigali Glow · 4-6 km");
    expect(pickupLegLabel(LEGS[1]!)).toBe("Inzozi Beauty");

    const withAmount = textOf(html(createElement(PickupLegs, { checkout: { deliveryLegs: LEGS, extraStopFeeAbsorbedRwf: 500 } })));
    expect(withAmount).toContain("One delivery fee, 2 shop pickups");
    expect(withAmount).toContain("Kigali Glow · 4-6 km");
    expect(withAmount).toContain("Inzozi Beauty");
    expect(withAmount).toContain(EXTRA_PICKUPS_COVERED);
    expect(withAmount).toContain(formatRwf(500));
    // The shopper pays one fee: no per-shop fee is printed.
    expect(withAmount).not.toContain(formatRwf(2500));
    expect(withAmount).not.toContain(formatRwf(1500));

    const noAmount = textOf(html(createElement(PickupLegs, { checkout: { deliveryLegs: LEGS, extraStopFeeAbsorbedRwf: 0 } })));
    expect(noAmount).toContain("One delivery fee, 2 shop pickups");
    expect(noAmount).not.toContain(EXTRA_PICKUPS_COVERED);
    expect(noAmount).not.toContain("RWF");
  });

  it("names who sells each line in the order summary of a multi-shop bag", () => {
    const summary = textOf(
      html(createElement(CheckoutSummary, { cart: cart([line({ variantId: "v1", seller: GLOW }), line({ variantId: "v2", seller: OWN })], bag()), deliveryRwf: 2500 })),
    );
    expect(summary.match(/Sold by/g)).toHaveLength(1);
    expect(summary).toContain("Sold by Kigali Glow");
  });

  // The server refuses these bags with a plain validation message and no code of its own, so the
  // page recognises the wording. Each message below is produced by the server's own function.
  function serverMessage(refuse: () => void): string {
    try {
      refuse();
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error("The bag was not refused");
  }

  it("explains a bag whose shops are too far apart", () => {
    const message = serverMessage(() => assertInterVendorSpread([{ lat: -1.95, lng: 30.06 }, { lat: -1.6, lng: 30.4 }], 12));
    const problem = bagProblemFrom(message);
    expect(problem).toMatchObject({ kind: "spread", title: "These shops are too far apart for one delivery" });
    expect(problem!.body).toContain("Save one shop for later");
  });

  it("explains a bag that is too full, or that holds an item needing special handling", () => {
    const full = serverMessage(() => assertBagParcelCapacity([{ quantity: 21, parcelClass: "STANDARD" }], { maxBagTotalUnits: 20, maxBagBulkyItems: 2 }));
    expect(bagProblemFrom(full)).toMatchObject({ kind: "bag", title: "One bag holds up to 20 items, including up to 2 bulky items." });
    const special = serverMessage(() => assertBagParcelCapacity([{ quantity: 1, parcelClass: "SPECIAL_HANDLING" }], { maxBagTotalUnits: 20, maxBagBulkyItems: 2 }));
    expect(bagProblemFrom(special)).toMatchObject({ kind: "bag", title: "Items needing special handling cannot travel in this bag." });
  });

  it("explains a bag with too many shops", () => {
    const sellers = ["a", "b", "c", "d", "e"].map((sellerId) => ({ sellerId, sellerType: "THIRD_PARTY" as const }));
    const problem = bagProblemFrom(serverMessage(() => assertVendorCap(sellers, 4)));
    expect(problem).toMatchObject({ kind: "shops", title: "Too many shops for one delivery" });
    expect(problem!.body).toContain("Choose up to 4 shops");
  });

  it("leaves every other error to the ordinary notice", () => {
    expect(bagProblemFrom("Enter a valid phone number.")).toBeNull();
    expect(bagProblemFrom("Each item needs a positive whole quantity.")).toBeNull();
    expect(bagProblemFrom("")).toBeNull();
  });
});

describe("multi-trip order", () => {
  const TRIP_STATES = ["UNASSIGNED", "ASSIGNED", "COLLECTED", "DELIVERED", "FAILED_ATTEMPT", "RETURNED"];
  const PART_STATES = ["AWAITING_PAYMENT", "PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "CANCELLED_BEFORE_PICKUP", "ON_HOLD"];

  it("puts every trip and every shop's part in words, never a system code", () => {
    for (const status of [...TRIP_STATES.map((state) => tripStatus({ state })), ...PART_STATES.map(shopPartStatus), tripStatus({ state: "SOMETHING_NEW" }), shopPartStatus("SOMETHING_NEW")]) {
      expect(status.label).toMatch(/^[A-Z][a-z]+( [A-Za-z]+)*$/);
      // No underscore and no all-capitals code word ("BeautyBOX" is the shop's own name).
      expect(status.label).not.toMatch(/_|\b[A-Z]{3,}\b/);
      const pill = html(createElement(ProgressPill, { status }));
      expect(pill).toContain("<svg");
      expect(textOf(pill)).toBe(status.label);
    }
    expect(tripStatus({ state: "COLLECTED" })).toMatchObject({ label: "On the way", tone: "onWay", icon: "truck" });
    expect(tripStatus({ state: "DELIVERED" })).toMatchObject({ label: "Delivered", tone: "delivered", icon: "check" });
    expect(tripStatus({ state: "UNASSIGNED" }).label).toBe("Being prepared");
    expect(shopPartStatus("PAID_PENDING_ACCEPT").label).toBe("Waiting for the shop");
    expect(shopPartStatus("CANCELLED_BEFORE_PICKUP")).toMatchObject({ label: "Cancelled", icon: "x" });
  });

  it("says what each trip carries, and when one waits at the hub", () => {
    expect(tripShopsLabel(["Kigali Glow", "BeautyBOX Official"])).toBe("Items from Kigali Glow and BeautyBOX Official");
    expect(tripShopsLabel(["Inzozi Beauty"])).toBe("Items from Inzozi Beauty");
    expect(tripShopsLabel([])).toBe("Items from your order");
    expect(HELD_AT_HUB.title).toBe("Held at BeautyBOX hub");
    expect(multiShopOrderCopy({ vendorSlices: [{}, {}] })).toEqual({ preparing: "The shops in your order are preparing it.", packed: "Packed by each shop in your order" });
  });

  it("writes the deadline in Kigali time, whatever the server's clock", () => {
    // 14:30 UTC is 16:30 in Kigali (UTC+2, no daylight saving).
    expect(formatKigaliDeadline("2026-12-23T14:30:00.000Z")).toBe("Wednesday 23 December at 16:30, Kigali time");
    // Late evening UTC is already the next day in Kigali.
    expect(formatKigaliDeadline("2026-12-23T22:30:00.000Z")).toBe("Thursday 24 December at 00:30, Kigali time");
    expect(formatKigaliDeadline("2026-07-01T07:05:00.000Z")).toBe("Wednesday 1 July at 09:05, Kigali time");
  });
});

describe("F1 shopper choice", () => {
  const PENDING = { state: "PENDING", deadlineAt: "2026-12-23T14:30:00.000Z", remainingProductsRwf: 18500, cancelledShopNames: ["Kigali Glow"] };

  it("says what was cancelled, what is left and by when to choose", () => {
    const copy = shopperChoiceCopy(PENDING, formatRwf);
    expect(copy.title).toBe("Choose what happens to the rest of your order");
    expect(copy.cancelled).toBe("Kigali Glow could not supply its items, so we cancelled them and are refunding you for them.");
    expect(copy.remaining).toBe(`Your other items, worth ${formatRwf(18500)}, can still be delivered.`);
    expect(copy.deadline).toBe("Choose by Wednesday 23 December at 16:30, Kigali time. With no choice by then, we cancel the rest and refund you.");
    expect(copy.deliver).toBe("Deliver remaining items");
    expect(copy.cancel).toBe("Cancel rest of order");
    expect(copy.confirmTitle).toBe("Cancel the rest of this order?");
    expect(copy.confirmBody).toContain(formatRwf(18500));
    expect(copy.confirmBody).toContain("This cannot be undone.");
    expect(copy.confirmKeep).toBe("Keep my order");
  });

  it("copes with several cancelled shops, none named, and no deadline", () => {
    const several = shopperChoiceCopy({ ...PENDING, cancelledShopNames: ["Kigali Glow", "Inzozi Beauty"] }, formatRwf);
    expect(several.cancelled).toBe("Kigali Glow and Inzozi Beauty could not supply their items, so we cancelled them and are refunding you for them.");
    const unnamed = shopperChoiceCopy({ deadlineAt: null, remainingProductsRwf: 0, cancelledShopNames: [] }, formatRwf);
    expect(unnamed.cancelled.startsWith("A shop could not supply its items")).toBe(true);
    expect(unnamed.deadline).toBe("With no choice from you, we cancel the rest and refund you.");
  });

  it("formats the remaining amount with the money formatter it is given", () => {
    const copy = shopperChoiceCopy(PENDING, (amount) => `<${amount}>`);
    expect(copy.remaining).toContain("<18500>");
    expect(copy.confirmBody).toContain("<18500>");
  });

  it("shows the card with both actions while the choice is open", () => {
    const card = html(createElement(ShopperChoice, { orderId: "00000000-0000-4000-8000-0000000000c1", version: 3, choice: PENDING }));
    expect(card).toContain('aria-labelledby="shopper-choice-title"');
    expect(card).toContain('id="shopper-choice-title"');
    const text = textOf(card);
    expect(text).toContain("Choose what happens to the rest of your order");
    expect(text).toContain("Kigali Glow could not supply its items");
    expect(text).toContain(formatRwf(18500));
    expect(text).toContain("Wednesday 23 December at 16:30, Kigali time");
    expect(card.match(/<button/g)).toHaveLength(2);
    expect(text).toContain("Deliver remaining items");
    expect(text).toContain("Cancel rest of order");
    // The confirmation is not on the page until the shopper asks to cancel.
    expect(text).not.toContain("Cancel the rest of this order?");
  });

  it("says what happened once the choice is made or has run out", () => {
    expect(shopperChoiceOutcome("PENDING")).toBeNull();
    expect(shopperChoiceOutcome("DELIVER_REMAINING")).toBe("You chose to have your remaining items delivered.");
    expect(shopperChoiceOutcome("CANCEL_REST")).toBe("You cancelled the rest of this order. We are refunding the remaining items.");
    expect(shopperChoiceOutcome("EXPIRED")).toContain("No choice was made in time");
    for (const state of ["DELIVER_REMAINING", "CANCEL_REST", "EXPIRED"]) {
      const outcome = html(createElement(ShopperChoice, { orderId: "o", version: 3, choice: { ...PENDING, state } }));
      expect(textOf(outcome)).toBe(shopperChoiceOutcome(state));
      expect(outcome).not.toContain("<button");
    }
  });
});

describe("plain-English Kigali copy", () => {
  it("never shows a system word or a raw arrow to a shopper", async () => {
    const fullBag = bag({ thirdPartyShopCount: 5, afterKigaliCutoff: true, cutoffLabel: "16:30" });
    const choice = { state: "PENDING", deadlineAt: "2026-12-23T14:30:00.000Z", remainingProductsRwf: 18500, cancelledShopNames: ["Kigali Glow", "Inzozi Beauty"] };
    const legs = [
      { sellerName: "Kigali Glow", distanceBand: "4-6 km", feeRwf: 2500 },
      { sellerName: "Inzozi Beauty", distanceBand: "0-2 km", feeRwf: 1500 },
    ];
    settings.marketplaceEnabled = true;
    listPublicShops.mockResolvedValue([shop(), shop({ slug: "inzozi-beauty", name: "Inzozi Beauty", openNow: false, nextOpenLabel: "Opens tomorrow at 08:00" })]);
    const openPage = textOf(html(await ShopsPage()));
    settings.marketplaceEnabled = false;
    const closedPage = textOf(html(await ShopsPage()));

    const copy: string[] = [
      openPage,
      closedPage,
      cutoffBanner(fullBag)!,
      closedShopNote(groupLinesByShop([line({ variantId: "v1", seller: INZOZI })])[0]!, bag())!,
      ...Object.values(shopLimitCopy(fullBag)),
      ...[bag({ totalUnits: 16 }), bag({ totalUnits: 20 }), bag({ totalUnits: 21 }), bag({ bulkyUnits: 2 }), bag({ bulkyUnits: 3 })].flatMap((b) => {
        const notice = bagLimitNotice(b)!;
        return [notice.title, notice.body];
      }),
      MARKETPLACE_EMAIL_HELP,
      MARKETPLACE_EMAIL_MISSING,
      MARKETPLACE_EMAIL_INVALID,
      EXTRA_PICKUPS_COVERED,
      textOf(html(createElement(PickupLegs, { checkout: { deliveryLegs: legs, extraStopFeeAbsorbedRwf: 500 } }))),
      ...["These shops are too far apart for one delivery.", "One bag holds up to 20 items, including up to 2 bulky items.", "Choose up to 4 shops in addition to BeautyBOX Official."].flatMap((message) => {
        const problem = bagProblemFrom(message)!;
        return [problem.title, problem.body];
      }),
      ...["UNASSIGNED", "ASSIGNED", "COLLECTED", "DELIVERED", "FAILED_ATTEMPT", "RETURNED"].map((state) => tripStatus({ state }).label),
      ...["AWAITING_PAYMENT", "PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "CANCELLED_BEFORE_PICKUP", "ON_HOLD"].map((state) => shopPartStatus(state).label),
      tripShopsLabel(["Kigali Glow"]),
      HELD_AT_HUB.title,
      HELD_AT_HUB.body,
      ...Object.values(multiShopOrderCopy({ vendorSlices: [{}, {}] })!),
      ...Object.values(shopperChoiceCopy(choice, formatRwf)),
      ...["DELIVER_REMAINING", "CANCEL_REST", "EXPIRED"].map((state) => shopperChoiceOutcome(state)!),
      textOf(html(createElement(ShopperChoice, { orderId: "o", version: 1, choice }))),
      textOf(html(createElement(SoldBy, { seller: soldBy({ name: "Kigali Glow", slug: "kigali-glow", isFirstParty: false })! }))),
    ];
    expect(copy.length).toBeGreaterThan(60);
    for (const text of copy) {
      expect(text.trim()).not.toBe("");
      expect(text).not.toMatch(BANNED);
    }
  });
});
