// Shopper-facing marketplace rules and wording (Phase 2 M3b-2, DR-189 and DR-190), kept as plain
// functions so the shop pages, the cart, checkout and the order page say the same thing and the
// rules can be tested without a browser.
//
// Three guards run through all of it:
// - Off switch. With the marketplace off the server sends no marketplace shop, so every function
//   here answers "nothing to show" and the Phase 1 pages render exactly as before.
// - Offline bag. A bag rebuilt offline (src/pwa/storage.ts) has no `marketplace`, and its lines
//   have no `seller` or `parcelClass`. Missing means "not a marketplace bag", never an error.
// - Shop page address. A shop without one (`slug: null`) is named but never linked or saved.

import type { MarketNav } from "@/lib/market-nav";
import { customers } from "@/lib/review-words";
import type { Cart, CartLine, CartMarketplace, Checkout } from "@/lib/types";
import type { OrderSummary } from "@/modules/customers/orders";

const plural = new Intl.PluralRules("en");
const listOf = new Intl.ListFormat("en", { style: "long", type: "conjunction" });

/** "1 item", "3 items": the count with the right word. */
export function countLabel(count: number, one: string, other: string): string {
  return `${count} ${plural.select(count) === "one" ? one : other}`;
}

/** "Kigali Glow", "Kigali Glow and Inzozi", "A, B and C". */
export function nameList(names: readonly string[]): string {
  return listOf.format(names);
}

// ---- Shops ----

function graphemes(text: string): string[] {
  // One user-perceived character at a time, so an accented letter or an emoji is never cut in half.
  if (typeof Intl.Segmenter === "function") {
    return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment);
  }
  return Array.from(text);
}

const LETTER_NUMBER_OR_PICTURE = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;

/**
 * The monogram shown in place of a shop logo: the first character of the shop's first two words.
 * "Kigali Glow" gives "KG", "Élan" gives "É". Empty when the name has no letter, number or emoji.
 */
export function shopInitials(name: string): string {
  const initials: string[] = [];
  for (const word of name.normalize("NFC").trim().split(/\s+/)) {
    const first = graphemes(word).find((grapheme) => LETTER_NUMBER_OR_PICTURE.test(grapheme));
    if (first) initials.push(first.toLocaleUpperCase("en"));
    if (initials.length === 2) break;
  }
  return initials.join("");
}

/** The address of a shop's page. */
export function shopHref(slug: string): string {
  return `/shops/${encodeURIComponent(slug)}`;
}

/** `label` is the short pill text; `note` is when a closed shop opens next ("Opens tomorrow at 08:00"). */
export type ShopStatus = { open: boolean; label: string; note: string | null };

/** Open or closed, in words. */
export function shopStatus(shop: { openNow: boolean; nextOpenLabel: string | null }): ShopStatus {
  if (shop.openNow) return { open: true, label: "Open now", note: null };
  return { open: false, label: "Closed now", note: shop.nextOpenLabel };
}

/** The status on one line: "Open now", "Closed now · Opens tomorrow at 08:00". */
export function shopStatusText(status: ShopStatus): string {
  return status.note ? `${status.label} · ${status.note}` : status.label;
}

/** "New shop" until the shop has a rating; then "4.6 from 12 customers". */
export function ratingLabel(shop: { ratingCount: number; ratingAverage: number | null }): string {
  if (shop.ratingCount <= 0 || shop.ratingAverage === null) return "New shop";
  return `${shop.ratingAverage.toFixed(1)} ${customers(shop.ratingCount)}`;
}

/** The one-tap WhatsApp link that shares a shop's page. `url` is the page's full address. */
export function shareShopHref(shopName: string, url: string): string {
  return `https://wa.me/?text=${encodeURIComponent(`${shopName} on BeautyBOX Kigali: ${url}`)}`;
}

/** The header's category row with "Shops" added while the marketplace is open; the same row otherwise. */
export function navWithShops(nav: MarketNav, marketplaceEnabled: boolean): MarketNav {
  if (!marketplaceEnabled) return nav;
  return { ...nav, entries: [...nav.entries, { id: "shops", label: "Shops", href: "/shops" }] };
}

type Seller = { name: string; slug: string | null; isFirstParty: boolean };

/**
 * "Sold by <shop>" for a marketplace shop's product: the shop's name and, when it has a page, the
 * page's address. Null for BeautyBOX's own products and for a product with no seller sent.
 */
export function soldBy(seller: Seller | null | undefined): { name: string; href: string | null } | null {
  if (!seller || seller.isFirstParty) return null;
  return { name: seller.name, href: seller.slug === null ? null : shopHref(seller.slug) };
}

// ---- Cart ----

/** The bag's marketplace facts while it holds a marketplace shop's goods; null for every other bag. */
export function marketplaceBag(cart: Pick<Cart, "marketplace"> | null | undefined): CartMarketplace | null {
  return cart?.marketplace?.hasThirdPartyItems ? cart.marketplace : null;
}

export type ShopGroup = {
  key: string;
  name: string;
  /** The shop's page, or null when it has none (and for lines that are no longer available). */
  href: string | null;
  /** The shop's page address for "Save shop for later"; null when the shop cannot be saved. */
  saveSlug: string | null;
  isFirstParty: boolean;
  status: ShopStatus | null;
  lines: CartLine[];
};

const UNAVAILABLE_GROUP = "Items no longer available";

/**
 * The bag's lines under the shop that sells them, in the order the shops first appear. Lines with
 * no seller (no longer on sale, or a bag rebuilt offline) come last under one plain heading.
 */
export function groupLinesByShop(lines: readonly CartLine[]): ShopGroup[] {
  const groups = new Map<string, ShopGroup>();
  for (const line of lines) {
    const seller = line.seller ?? null;
    const key = seller ? `${seller.isFirstParty ? "own" : "shop"}:${seller.slug ?? seller.name}` : "none";
    let group = groups.get(key);
    if (!group) {
      group = seller
        ? {
            key,
            name: seller.name,
            href: seller.slug === null ? null : shopHref(seller.slug),
            saveSlug: !seller.isFirstParty && seller.slug !== null ? seller.slug : null,
            isFirstParty: seller.isFirstParty,
            status: shopStatus(seller),
            lines: [],
          }
        : { key, name: UNAVAILABLE_GROUP, href: null, saveSlug: null, isFirstParty: false, status: null, lines: [] };
      groups.set(key, group);
    }
    group.lines.push(line);
  }
  const ordered = [...groups.values()];
  return [...ordered.filter((group) => group.key !== "none"), ...ordered.filter((group) => group.key === "none")];
}

/** The marketplace shops in the bag, by name, in the order they first appear. */
export function bagShopNames(lines: readonly CartLine[]): string[] {
  return groupLinesByShop(lines)
    .filter((group) => group.status !== null && !group.isFirstParty)
    .map((group) => group.name);
}

/** The banner once the Kigali same-day cutoff has passed for this bag; null before it. */
export function cutoffBanner(bag: CartMarketplace | null): string | null {
  if (!bag?.afterKigaliCutoff) return null;
  return `After ${bag.cutoffLabel ?? "16:30"} Kigali cutoff — arrives tomorrow morning`;
}

/**
 * The note under a shop that is closed now, shown only before the cutoff: after it the whole bag
 * already arrives tomorrow morning and the cutoff banner says so.
 */
export function closedShopNote(group: Pick<ShopGroup, "name" | "status" | "saveSlug" | "isFirstParty">, bag: CartMarketplace | null): string | null {
  if (!bag || bag.afterKigaliCutoff || group.isFirstParty || !group.status || group.status.open) return null;
  const wait = `${group.name} is closed now, so this order waits until it opens.`;
  return group.saveSlug === null ? wait : `${wait} Save this shop for later to get your other items sooner.`;
}

/** True when the bag holds goods from more marketplace shops than one delivery collects from. */
export function isOverShopLimit(bag: CartMarketplace | null | undefined): boolean {
  return Boolean(bag) && bag!.thirdPartyShopCount > bag!.maxVendorsPerOrder;
}

/** What the shop-limit dialog and the cart notice say. */
export function shopLimitCopy(bag: CartMarketplace): { title: string; body: string } {
  return {
    title: "Too many shops for one delivery",
    body:
      `One delivery collects from up to ${countLabel(bag.maxVendorsPerOrder, "shop", "shops")}, plus BeautyBOX. ` +
      `Your bag has items from ${countLabel(bag.thirdPartyShopCount, "shop", "shops")}. ` +
      "Save a shop for later or remove its items to continue.",
  };
}

export type BagNotice = { blocking: boolean; title: string; body: string };

const validLimit = (limit: number, least: number) => Number.isSafeInteger(limit) && limit >= least;

/**
 * Guidance on how much one delivery bag carries: a blocking notice once the bag is over a limit,
 * a gentle one from 80% of the item limit or at the bulky-item limit, and nothing below that.
 */
export function bagLimitNotice(bag: CartMarketplace | null): BagNotice | null {
  if (!bag || !validLimit(bag.maxBagTotalUnits, 1) || !validLimit(bag.maxBagBulkyItems, 0)) return null;
  const items = countLabel(bag.maxBagTotalUnits, "item", "items");
  const bulky = countLabel(bag.maxBagBulkyItems, "bulky item", "bulky items");
  const fix = "Lower a quantity, remove an item or save a shop for later to continue.";
  if (bag.totalUnits > bag.maxBagTotalUnits) {
    return { blocking: true, title: `Your bag has ${countLabel(bag.totalUnits, "item", "items")}. One delivery carries up to ${items}.`, body: fix };
  }
  if (bag.bulkyUnits > bag.maxBagBulkyItems) {
    return {
      blocking: true,
      title: `Your bag has ${countLabel(bag.bulkyUnits, "bulky item", "bulky items")}. One delivery carries up to ${bulky}.`,
      body: fix,
    };
  }
  if (bag.maxBagBulkyItems > 0 && bag.bulkyUnits === bag.maxBagBulkyItems) {
    return { blocking: false, title: `Your bag has all the bulky items one delivery carries (${bulky}).`, body: "You can still add smaller items." };
  }
  if (bag.totalUnits === bag.maxBagTotalUnits) {
    return { blocking: false, title: `Your bag is full: ${bag.totalUnits} of ${items}.`, body: "Place this order first, then start another for anything else." };
  }
  if (bag.totalUnits >= Math.ceil(bag.maxBagTotalUnits * 0.8)) {
    const left = bag.maxBagTotalUnits - bag.totalUnits;
    return {
      blocking: false,
      title: `Your bag is nearly full: ${bag.totalUnits} of ${items}.`,
      body: `${countLabel(left, "more item fits", "more items fit")} in this delivery.`,
    };
  }
  return null;
}

/** True when the cart page must stop the shopper before checkout: too many shops, or an overfull bag. */
export function bagBlocksCheckout(bag: CartMarketplace | null): boolean {
  return isOverShopLimit(bag) || Boolean(bagLimitNotice(bag)?.blocking);
}

// ---- Checkout ----

export const MARKETPLACE_EMAIL_HELP = "Required for marketplace orders so we can send your receipt and private tracking link.";
export const MARKETPLACE_EMAIL_MISSING = "Enter your e-mail address. We send your receipt and private tracking link there.";
export const MARKETPLACE_EMAIL_INVALID = "Enter a valid e-mail address, such as name@example.com.";

/**
 * What is wrong with the e-mail address of a marketplace order, or null when it will do. Used
 * only when the address is required; an ordinary order keeps its optional field and wording.
 */
export function recipientEmailIssue(email: string): string | null {
  const value = email.trim();
  if (!value) return MARKETPLACE_EMAIL_MISSING;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? null : MARKETPLACE_EMAIL_INVALID;
}

/** True when this order needs the recipient's e-mail address: it has a marketplace shop's goods. */
export function needsRecipientEmail(
  checkout: Pick<Checkout, "requiresRecipientEmail"> | null | undefined,
  cart: Pick<Cart, "marketplace"> | null | undefined,
): boolean {
  return Boolean(checkout?.requiresRecipientEmail) || marketplaceBag(cart) !== null;
}

type Leg = NonNullable<Checkout["deliveryLegs"]>[number];

/**
 * The shop pickups to list at checkout. A quote can carry one leg even for an ordinary delivery
 * from one place, so the list is shown only for two or more.
 */
export function pickupLegs(checkout: Pick<Checkout, "deliveryLegs"> | null | undefined): Leg[] {
  const legs = checkout?.deliveryLegs ?? [];
  return legs.length > 1 ? legs : [];
}

/** One pickup in the shopper's words: the shop, and how far it is when the band is known. */
export function pickupLegLabel(leg: Pick<Leg, "sellerName" | "distanceBand">): string {
  return leg.distanceBand ? `${leg.sellerName} · ${leg.distanceBand}` : leg.sellerName;
}

export const EXTRA_PICKUPS_COVERED = "BeautyBOX covers extra shop pickups";

/** True when the shopper pays one delivery fee and BeautyBOX pays for the extra shop pickups. */
export function coversExtraPickups(checkout: Pick<Checkout, "deliveryLegs" | "extraStopFeeAbsorbedRwf"> | null | undefined): boolean {
  return (checkout?.extraStopFeeAbsorbedRwf ?? 0) > 0;
}

export type BagProblem = { kind: "spread" | "bag" | "shops"; title: string; body: string };

/**
 * A delivery quote refused because of the bag itself, in the shopper's words. The server sends
 * these as plain validation messages with no code of their own (marketplace-delivery.ts), so
 * they are recognised by their wording; anything else is left for the ordinary error notice.
 */
export function bagProblemFrom(message: string): BagProblem | null {
  if (/too far apart/i.test(message)) {
    return {
      kind: "spread",
      title: "These shops are too far apart for one delivery",
      body: "One rider collects from every shop in your bag, and these are too far from each other. Save one shop for later and order it separately.",
    };
  }
  if (/one bag holds|special handling/i.test(message)) {
    return { kind: "bag", title: message, body: "Lower a quantity, remove an item or save a shop for later, then try again." };
  }
  if (/choose up to \d+ shops/i.test(message)) {
    return { kind: "shops", title: "Too many shops for one delivery", body: `${message} Save a shop for later or remove its items, then try again.` };
  }
  return null;
}

// ---- Order ----

export type StatusTone = "pending" | "packed" | "onWay" | "delivered";
export type StatusIcon = "clock" | "package" | "truck" | "check" | "alert" | "x";
export type StatusPill = { tone: StatusTone; icon: StatusIcon; label: string };

/** Where the whole order stands, in the same words on /orders and on the order's own page. */
export function orderStatusPill({ state, paymentState }: { state: OrderSummary["state"]; paymentState: string }): StatusPill {
  switch (state) {
    case "AWAITING_PAYMENT":
      return { tone: "pending", icon: "clock", label: "Waiting for payment" };
    case "PAID":
      // Refunded since, or an exception that staff looks at: not confirmed, and not waiting for money either.
      return paymentState === "PAID"
        ? { tone: "delivered", icon: "check", label: "Order confirmed" }
        : { tone: "pending", icon: "clock", label: "Pending" };
    case "PREPARING":
      return { tone: "packed", icon: "package", label: "Packed" };
    case "ON_HOLD":
      return { tone: "pending", icon: "alert", label: "On hold" };
    case "DISPATCHED":
      return { tone: "onWay", icon: "truck", label: "On the way" };
    case "DELIVERED":
      return { tone: "delivered", icon: "check", label: "Delivered" };
    case "CANCELLED":
      return { tone: "pending", icon: "x", label: "Cancelled" };
  }
}

/** Where one rider trip of the order stands. */
export function tripStatus(trip: { state: string }): StatusPill {
  switch (trip.state) {
    case "DELIVERED":
      return { tone: "delivered", icon: "check", label: "Delivered" };
    case "COLLECTED":
      return { tone: "onWay", icon: "truck", label: "On the way" };
    case "ASSIGNED":
      return { tone: "packed", icon: "package", label: "Rider assigned" };
    case "FAILED_ATTEMPT":
      return { tone: "pending", icon: "alert", label: "Delivery attempt missed" };
    case "RETURNED":
      return { tone: "pending", icon: "alert", label: "Returned to BeautyBOX" };
    default:
      return { tone: "pending", icon: "clock", label: "Being prepared" };
  }
}

/** Where one shop's part of the order stands. */
export function shopPartStatus(state: string): StatusPill {
  switch (state) {
    case "AWAITING_PAYMENT":
      return { tone: "pending", icon: "clock", label: "Waiting for payment" };
    case "PAID_PENDING_ACCEPT":
      return { tone: "pending", icon: "clock", label: "Waiting for the shop" };
    case "ACCEPTED":
      return { tone: "packed", icon: "package", label: "Shop is packing" };
    case "READY_FOR_PICKUP":
      return { tone: "packed", icon: "package", label: "Ready for the rider" };
    case "PICKED_UP":
      return { tone: "onWay", icon: "truck", label: "Collected by the rider" };
    case "IN_TRANSIT":
      return { tone: "onWay", icon: "truck", label: "On the way" };
    case "DELIVERED":
      return { tone: "delivered", icon: "check", label: "Delivered" };
    case "CANCELLED_BEFORE_PICKUP":
      return { tone: "pending", icon: "x", label: "Cancelled" };
    case "ON_HOLD":
      return { tone: "pending", icon: "alert", label: "On hold" };
    default:
      return { tone: "pending", icon: "clock", label: "In progress" };
  }
}

/** What one rider trip carries: "Items from Glow Kigali and BeautyBOX Official". */
export function tripShopsLabel(shopNames: readonly string[]): string {
  return shopNames.length > 0 ? `Items from ${nameList(shopNames)}` : "Items from your order";
}

export const HELD_AT_HUB = {
  title: "Held at BeautyBOX hub",
  body: "This trip is waiting at the BeautyBOX hub. We send it on to you as soon as it can leave.",
};

/** The wording for an order whose goods come from more than one shop; null for every other order. */
export function multiShopOrderCopy(order: { vendorSlices: readonly unknown[] }): { preparing: string; packed: string } | null {
  if (order.vendorSlices.length <= 1) return null;
  return { preparing: "The shops in your order are preparing it.", packed: "Packed by each shop in your order" };
}

const kigaliDeadline = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Kigali",
  weekday: "long",
  day: "numeric",
  month: "long",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** "Wednesday 23 December at 16:30, Kigali time". */
export function formatKigaliDeadline(iso: string): string {
  const parts = kigaliDeadline.formatToParts(new Date(iso));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("weekday")} ${part("day")} ${part("month")} at ${part("hour")}:${part("minute")}, Kigali time`;
}

type Choice = { deadlineAt: string | null; remainingProductsRwf: number; cancelledShopNames: readonly string[] };

/**
 * The wording of the choice a shopper is asked for after a shop cancels the larger part of an
 * order (F1, DR-186). `money` formats an RWF amount.
 */
export function shopperChoiceCopy(choice: Choice, money: (amountRwf: number) => string) {
  const shops = choice.cancelledShopNames;
  const who = shops.length > 0 ? nameList(shops) : "A shop";
  const remaining = money(choice.remainingProductsRwf);
  return {
    title: "Choose what happens to the rest of your order",
    cancelled: `${who} could not supply ${shops.length > 1 ? "their" : "its"} items, so we cancelled them and are refunding you for them.`,
    remaining: `Your other items, worth ${remaining}, can still be delivered.`,
    deadline: choice.deadlineAt
      ? `Choose by ${formatKigaliDeadline(choice.deadlineAt)}. With no choice by then, we cancel the rest and refund you.`
      : "With no choice from you, we cancel the rest and refund you.",
    deliver: "Deliver remaining items",
    cancel: "Cancel rest of order",
    confirmTitle: "Cancel the rest of this order?",
    confirmBody: `Your remaining items, worth ${remaining}, will not be delivered. We refund them to the mobile money number you paid with. This cannot be undone.`,
    confirmCancel: "Cancel rest of order",
    confirmKeep: "Keep my order",
    changed: "This order changed while you were deciding. We loaded the latest details. Choose again if you are still asked to.",
    failed: "We could not save your choice. Check your connection and try again.",
  };
}

/** The line shown once the choice is made or has run out; null while none was asked or one is open. */
export function shopperChoiceOutcome(state: string): string | null {
  if (state === "DELIVER_REMAINING") return "You chose to have your remaining items delivered.";
  if (state === "CANCEL_REST") return "You cancelled the rest of this order. We are refunding the remaining items.";
  if (state === "EXPIRED") return "No choice was made in time, so we cancelled the rest of this order and are refunding the remaining items.";
  return null;
}
