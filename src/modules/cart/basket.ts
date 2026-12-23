import "server-only";
import { Prisma } from "@/generated/prisma/client";
import type { Db, Tx } from "@/server/db";
import { sha256Hex } from "@/server/crypto";
import { toRwf, multiplyRwf, sumRwf } from "@/modules/shared/money";
import { isPublicProduct, sellableLotCondition, type StockScope } from "@/modules/inventory/eligibility";
import { currentSettings } from "@/modules/settings/settings";
import { DomainError } from "@/modules/shared/errors";
import { now } from "@/modules/shared/clock";
import { liveOffers } from "@/modules/catalog/offers";
import { offerUnitPrice } from "@/lib/offer-price";
import { liveBundles } from "@/modules/catalog/bundles";
import { applyBundles } from "@/lib/bundle-price";
import { ALWAYS_OPEN, shopOpenStates } from "@/modules/shops/hours";
import type { WeeklyHours } from "@/lib/weekly-hours";

// Authoritative evaluation of a cart against current catalog state (FSD CHK-02,
// CHK-04). The browser never supplies prices or availability.

export type LineIssue = "UNAVAILABLE" | "INSUFFICIENT_STOCK" | "PRICE_CHANGED" | "SPECIAL_PARCEL";

export type EvaluatedLine = {
  variantId: string;
  productId: string;
  productSlug: string;
  sku: string;
  title: string;
  attributes: Record<string, string>;
  quantity: number;
  /** What the shopper pays: the live offer price, or the regular price (DR-073). */
  unitPriceRwf: number;
  /** The regular shelf price, before any offer. */
  regularUnitPriceRwf: number;
  /** The live offer applied to this line, if any. */
  offer: { id: string; percentOff: number; campaign: string } | null;
  priceVersion: number;
  seenPriceRwf: number;
  /** DR-075: taken off this line for the units in complete bundle sets (0 when none). */
  bundleSavingRwf: number;
  /** The bundles that gave the saving, with how many of this line's units each took. */
  bundles: { id: string; name: string; units: number }[];
  /** unitPriceRwf × quantity − bundleSavingRwf. */
  lineTotalRwf: number;
  availableQuantity: number;
  parcelClass: "STANDARD" | "BULKY" | "SPECIAL_HANDLING";
  purchasable: boolean; // published, active and visible
  issues: LineIssue[];
  /**
   * Who sells the line and whether that shop is open now in Kigali (M3b-2). Null for a line the
   * shopper can no longer see: an unavailable line says nothing about whose it was.
   */
  seller: LineSeller | null;
};

export type LineSeller = { name: string; slug: string | null; isFirstParty: boolean; openNow: boolean; nextOpenLabel: string | null };

/** What the bag holds, counted over the lines the shopper can see (M3b-2). A hidden line counts for nothing. */
export type BasketMarketplace = {
  hasThirdPartyItems: boolean;
  /** Marketplace shops in the bag; BeautyBOX's own shop is not counted (DR-174 item 3). */
  thirdPartyShopCount: number;
  totalUnits: number;
  bulkyUnits: number;
};

export type EvaluatedBasket = {
  lines: EvaluatedLine[];
  subtotalRwf: number;
  canCheckout: boolean;
  fingerprint: string;
  marketplace: BasketMarketplace;
  /** Internal, for the delivery window: the weekly hours of each marketplace shop counted above (null when a shop has none). */
  thirdPartyShopHours: (WeeklyHours | null)[];
};

export async function evaluateBasket(client: Db | Tx, cartId: string, scope: StockScope): Promise<EvaluatedBasket> {
  const settings = await currentSettings(client);
  const lines = await client.cartLine.findMany({
    where: { cartId },
    // Only the seller fields the basket shows or decides by: never its contacts or payout account.
    include: {
      variant: {
        include: {
          product: {
            include: { seller: { select: { id: true, name: true, slug: true, type: true, status: true, isActive: true, isPaused: true, visibleToShoppers: true } } },
          },
        },
      },
    },
    orderBy: { addedAt: "asc" },
  });
  const variantIds = lines.map((l) => l.variantId);
  const availability = new Map<string, number>();
  if (variantIds.length > 0) {
    const rows = await client.$queryRaw<{ variant_id: string; available: bigint }[]>`
      SELECT l.variant_id, SUM(l.quantity_on_hand - l.reserved_qty - l.committed_qty) AS available
        FROM commerce.inventory_lots l
       WHERE l.variant_id IN (${Prisma.join(variantIds.map((id) => Prisma.sql`${id}::uuid`))})
         AND ${sellableLotCondition("l", scope)}
       GROUP BY l.variant_id`;
    for (const r of rows) availability.set(r.variant_id, Math.max(0, Number(r.available)));
  }

  const at = now();
  const productIds = lines.map((l) => l.variant.productId);
  const offers = await liveOffers(client, productIds, at, settings);
  const bundles = await liveBundles(client, productIds, at, settings);

  const isVisible = (line: (typeof lines)[number]) => line.variant.isActive && isPublicProduct(line.variant.product, settings);
  // Opening hours are read only for the marketplace shops of lines the shopper can see.
  const shops = new Set(lines.filter((l) => isVisible(l) && l.variant.product.seller.type === "THIRD_PARTY").map((l) => l.variant.product.seller.id));
  const openStates = await shopOpenStates(client, [...shops], at);
  let totalUnits = 0;
  let bulkyUnits = 0;

  const evaluated: EvaluatedLine[] = lines.map((line) => {
    const { variant } = line;
    const { product } = variant;
    const visible = isVisible(line);
    if (!visible) {
      return {
        variantId: variant.id,
        productId: product.id,
        productSlug: "",
        sku: "",
        title: "Unavailable item",
        attributes: {},
        quantity: line.quantity,
        unitPriceRwf: 0,
        regularUnitPriceRwf: 0,
        offer: null,
        priceVersion: 0,
        seenPriceRwf: 0,
        bundleSavingRwf: 0,
        bundles: [],
        lineTotalRwf: 0,
        availableQuantity: 0,
        parcelClass: "STANDARD" as const,
        purchasable: false,
        issues: ["UNAVAILABLE"] as LineIssue[],
        seller: null,
      };
    }
    totalUnits += line.quantity;
    if (variant.parcelClass === "BULKY") bulkyUnits += line.quantity;
    const isFirstParty = product.seller.type === "FIRST_PARTY";
    const open = isFirstParty ? ALWAYS_OPEN : (openStates.get(product.seller.id) ?? ALWAYS_OPEN);
    const regularUnitPriceRwf = toRwf(variant.priceRwf);
    const live = offers.get(product.id) ?? null;
    const unitPriceRwf = live ? offerUnitPrice(regularUnitPriceRwf, live.percentOff) : regularUnitPriceRwf;
    const offer =
      live && unitPriceRwf < regularUnitPriceRwf
        ? { id: live.id, percentOff: live.percentOff, campaign: live.campaign }
        : null;
    const available = availability.get(variant.id) ?? 0;
    const issues: LineIssue[] = [];
    if (available === 0) issues.push("UNAVAILABLE");
    else if (available < line.quantity) issues.push("INSUFFICIENT_STOCK");
    if (toRwf(line.seenPriceRwf) !== unitPriceRwf) issues.push("PRICE_CHANGED");
    // M3b-1 (DR-184): with the marketplace open a bulky item may travel, within the bag limits the
    // delivery quote enforces (settings.maxBagBulkyItems). Special handling never travels. With the
    // marketplace off, only a standard parcel does, as before.
    const parcelBlocked = settings.marketplaceEnabled ? variant.parcelClass === "SPECIAL_HANDLING" : variant.parcelClass !== "STANDARD";
    if (parcelBlocked) issues.push("SPECIAL_PARCEL");
    return {
      variantId: variant.id,
      productId: product.id,
      productSlug: product.slug,
      sku: variant.sku,
      title: product.title,
      attributes: variant.attributes as Record<string, string>,
      quantity: line.quantity,
      unitPriceRwf,
      regularUnitPriceRwf,
      offer,
      priceVersion: variant.priceVersion,
      seenPriceRwf: toRwf(line.seenPriceRwf),
      bundleSavingRwf: 0,
      bundles: [],
      lineTotalRwf: multiplyRwf(unitPriceRwf, line.quantity),
      availableQuantity: available,
      parcelClass: variant.parcelClass,
      purchasable: true,
      issues,
      seller: { name: product.seller.name, slug: product.seller.slug, isFirstParty, openNow: open.openNow, nextOpenLabel: open.nextOpenLabel },
    };
  });

  // Bundles (DR-075) apply only to lines the shopper can buy now.
  const applied = applyBundles(
    evaluated
      .filter((l) => l.purchasable && l.availableQuantity > 0)
      .map((l) => ({
        key: l.variantId,
        productId: l.productId,
        quantity: Math.min(l.quantity, l.availableQuantity),
        unitPriceRwf: l.unitPriceRwf,
        regularUnitPriceRwf: l.regularUnitPriceRwf,
      })),
    bundles,
  );
  for (const line of evaluated) {
    const saving = applied.lines.get(line.variantId);
    if (!saving || saving.savingRwf === 0) continue;
    line.bundleSavingRwf = saving.savingRwf;
    line.bundles = saving.bundles;
    line.lineTotalRwf = multiplyRwf(line.unitPriceRwf, line.quantity) - saving.savingRwf;
  }

  const blocking = evaluated.some((l) => l.issues.some((i) => i !== "PRICE_CHANGED"));
  return {
    lines: evaluated,
    subtotalRwf: sumRwf(evaluated.map((l) => l.lineTotalRwf)),
    canCheckout: evaluated.length > 0 && !blocking,
    fingerprint: basketFingerprint(evaluated),
    marketplace: { hasThirdPartyItems: shops.size > 0, thirdPartyShopCount: shops.size, totalUnits, bulkyUnits },
    thirdPartyShopHours: [...shops].map((sellerId) => openStates.get(sellerId)?.hours ?? null),
  };
}

/** Binds a quote to the exact priced basket: variant, quantity, charged price (so an offer
 * starting or ending invalidates the quote), bundle saving (likewise for bundles, DR-075),
 * price version and parcel class. */
export function basketFingerprint(
  lines: (Pick<EvaluatedLine, "variantId" | "quantity" | "unitPriceRwf" | "priceVersion" | "parcelClass"> &
    Partial<Pick<EvaluatedLine, "bundleSavingRwf">>)[],
): string {
  const canonical = [...lines]
    .sort((a, b) => (a.variantId < b.variantId ? -1 : 1))
    .map(
      (l) =>
        `${l.variantId}:${l.quantity}:${l.unitPriceRwf}:${l.priceVersion}:${l.parcelClass}` +
        (l.bundleSavingRwf ? `:b${l.bundleSavingRwf}` : ""),
    )
    .join("|");
  return sha256Hex(canonical);
}

/** Shared guard so cart, checkout, quote and payment report the same, specific reason. */
export function assertBasketPurchasable(basket: EvaluatedBasket): void {
  if (basket.canCheckout) return;
  if (basket.lines.length === 0) {
    throw new DomainError("VALIDATION_ERROR", "Your cart is empty.", { fieldErrors: [{ field: "cart", message: "Your cart is empty." }] });
  }
  const stockIssue = basket.lines.some((l) => l.issues.includes("UNAVAILABLE") || l.issues.includes("INSUFFICIENT_STOCK"));
  if (!stockIssue && basket.lines.some((l) => l.issues.includes("SPECIAL_PARCEL"))) {
    throw new DomainError("VALIDATION_ERROR", "Some items in your cart need special delivery that isn't available yet.", {
      fieldErrors: [{ field: "parcel", message: "Remove items that need special delivery to continue." }],
    });
  }
  throw new DomainError("STOCK_CHANGED", "The available quantity changed. Review your basket to continue.");
}

/** The price a shopper pays for one variant now (live offer applied), for the cart's
 * "seen price" so an offer price added to the cart is not reported as a price change. */
export async function currentUnitPrice(
  client: Db | Tx,
  variant: { productId: string; priceRwf: bigint | number },
): Promise<number> {
  const regular = toRwf(variant.priceRwf);
  const live = (await liveOffers(client, [variant.productId], now())).get(variant.productId);
  return live ? offerUnitPrice(regular, live.percentOff) : regular;
}
