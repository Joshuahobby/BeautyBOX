import "server-only";
import { db, transaction, type Tx } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import {
  isPublicProduct,
  isSellerSellable,
  productVisibilitySelect,
  sellableLotCondition,
  type MarketplaceVisibilitySettings,
  type StockScope,
} from "@/modules/inventory/eligibility";
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  requestHash,
} from "@/modules/idempotency/idempotency";
import { kigaliToday, currentSettings } from "@/modules/settings/settings";
import { currentUnitPrice, evaluateBasket, type LineIssue, type LineSeller } from "./basket";
import { isAfterKigaliCutoff } from "@/lib/kigali-cutoff";
import { CLOCK } from "@/lib/weekly-hours";
import type { GuestSession } from "@/modules/session/guest-session";
import { invalidateEditableCheckout } from "@/modules/checkout/invalidation";

export const MAX_LINE_QUANTITY = 99;

export type CartLineView = {
  variantId: string;
  productSlug: string;
  title: string;
  sku: string;
  attributes: Record<string, string>;
  quantity: number;
  unitPriceRwf: number;
  previousUnitPriceRwf: number | null;
  /** The regular price while a live offer lowers it (DR-073); null otherwise. */
  regularUnitPriceRwf: number | null;
  offerPercentOff: number | null;
  /** DR-075: the bundle saving on this line (0 when none), and the bundles that gave it. */
  bundleSavingRwf: number;
  bundleNames: string[];
  lineTotalRwf: number;
  availableQuantity: number;
  issues: LineIssue[];
  /** M3b-2: who sells the line and whether that shop is open now. Null for a line the shopper can no longer see. */
  seller: LineSeller | null;
  parcelClass: "STANDARD" | "BULKY" | "SPECIAL_HANDLING";
};

/** M3b-2: what the cart page needs to explain a bag from several shops. Lines the shopper cannot see are not counted. */
export type CartMarketplaceView = {
  hasThirdPartyItems: boolean;
  thirdPartyShopCount: number;
  maxVendorsPerOrder: number;
  /** True when the bag has a marketplace shop's goods and the Kigali same-day cutoff has passed. */
  afterKigaliCutoff: boolean;
  /** The cutoff as a Kigali clock time ("16:30") while it applies to this bag; null otherwise. */
  cutoffLabel: string | null;
  totalUnits: number;
  maxBagTotalUnits: number;
  bulkyUnits: number;
  maxBagBulkyItems: number;
};

export type CartView = {
  id: string;
  version: number;
  lines: CartLineView[];
  subtotalRwf: number;
  currency: "RWF";
  expiresAt: string;
  canCheckout: boolean;
  paymentPending: boolean;
  checkoutId: string | null;
  /** DR-099: items Buy Now set aside for this session, or null when there are none. */
  savedForLater: { lineCount: number; itemCount: number } | null;
  marketplace: CartMarketplaceView;
};

export async function scopeFor(tx: Tx | ReturnType<typeof db>) {
  const settings = await currentSettings(tx);
  return {
    marketplaceEnabled: settings.marketplaceEnabled,
    locationId: settings.activeLocationId,
    todayKigali: kigaliToday(now()),
  };
}

async function activeCartFor(
  client: Tx | ReturnType<typeof db>,
  sessionId: string,
) {
  return client.cart.findFirst({
    where: { guestSessionId: sessionId, state: "ACTIVE" },
  });
}

export async function getCartView(session: GuestSession): Promise<CartView> {
  const client = db();
  const cart = await activeCartFor(client, session.id);
  if (!cart) throw notFound();
  return buildView(client, cart.id);
}

export async function buildView(
  client: Tx | ReturnType<typeof db>,
  cartId: string,
): Promise<CartView> {
  const cart = await client.cart.findUniqueOrThrow({ where: { id: cartId } });
  const settings = await currentSettings(client);
  const basket = await evaluateBasket(client, cartId, await scopeFor(client));
  // The cutoff matters only to a bag with a marketplace shop's goods (DR-175). A cutoff setting
  // that is not a clock time is not shown, and the quote refuses it on its own.
  const cutoffLabel = basket.marketplace.hasThirdPartyItems && CLOCK.test(settings.sameDayCutoffKigali) ? settings.sameDayCutoffKigali : null;
  const checkout = await client.checkout.findFirst({
    where: {
      cartId,
      state: { in: ["EDITING", "REVIEWED", "PAYMENT_PENDING"] },
    },
    orderBy: { createdAt: "desc" },
  });
  const paymentPending = checkout?.state === "PAYMENT_PENDING";
  const saved = await client.cartLine.aggregate({
    where: {
      cart: { guestSessionId: cart.guestSessionId, state: "PARKED" },
    },
    _count: { _all: true },
    _sum: { quantity: true },
  });
  return {
    id: cart.id,
    version: cart.version,
    currency: "RWF",
    expiresAt: cart.expiresAt.toISOString(),
    subtotalRwf: basket.subtotalRwf,
    canCheckout: basket.canCheckout && !paymentPending,
    paymentPending,
    checkoutId: checkout?.id ?? null,
    savedForLater:
      saved._count._all > 0
        ? {
            lineCount: saved._count._all,
            itemCount: saved._sum.quantity ?? 0,
          }
        : null,
    marketplace: {
      hasThirdPartyItems: basket.marketplace.hasThirdPartyItems,
      thirdPartyShopCount: basket.marketplace.thirdPartyShopCount,
      maxVendorsPerOrder: settings.maxVendorsPerOrder,
      afterKigaliCutoff: cutoffLabel !== null && isAfterKigaliCutoff(now(), cutoffLabel),
      cutoffLabel,
      totalUnits: basket.marketplace.totalUnits,
      maxBagTotalUnits: settings.maxBagTotalUnits,
      bulkyUnits: basket.marketplace.bulkyUnits,
      maxBagBulkyItems: settings.maxBagBulkyItems,
    },
    lines: basket.lines.map((l) => ({
      variantId: l.variantId,
      productSlug: l.productSlug,
      title: l.title,
      sku: l.sku,
      attributes: l.attributes,
      quantity: l.quantity,
      unitPriceRwf: l.unitPriceRwf,
      regularUnitPriceRwf: l.offer ? l.regularUnitPriceRwf : null,
      offerPercentOff: l.offer?.percentOff ?? null,
      previousUnitPriceRwf: l.issues.includes("PRICE_CHANGED")
        ? l.seenPriceRwf
        : null,
      bundleSavingRwf: l.bundleSavingRwf,
      bundleNames: [...new Set(l.bundles.map((b) => b.name))],
      lineTotalRwf: l.lineTotalRwf,
      availableQuantity: l.availableQuantity,
      issues: l.issues,
      seller: l.seller,
      parcelClass: l.parcelClass,
    })),
  };
}

export async function lockActiveCart(
  tx: Tx,
  sessionId: string,
  expectedVersion: number,
) {
  // Global lock order is checkout -> cart (same as start-payment), so lock the
  // cart's open checkouts first, then the cart itself.
  const candidate = await tx.cart.findFirst({
    where: { guestSessionId: sessionId, state: "ACTIVE" },
    select: { id: true },
  });
  if (!candidate) throw notFound();
  await tx.$queryRaw`
    SELECT id FROM commerce.checkouts
     WHERE cart_id = ${candidate.id}::uuid AND state IN ('EDITING', 'REVIEWED', 'PAYMENT_PENDING')
     ORDER BY id FOR UPDATE`;
  const rows = await tx.$queryRaw<{ id: string; version: number }[]>`
    SELECT id, version FROM commerce.carts
     WHERE id = ${candidate.id}::uuid AND state = 'ACTIVE'
     FOR UPDATE`;
  const cart = rows[0];
  if (!cart) throw notFound();
  if (cart.version !== expectedVersion) {
    throw new DomainError(
      "VERSION_CONFLICT",
      "Your cart changed in another window. We've loaded the latest version.",
    );
  }
  const pending = await tx.checkout.findFirst({
    where: { cartId: cart.id, state: "PAYMENT_PENDING" },
  });
  if (pending) {
    throw new DomainError(
      "PAYMENT_UNRESOLVED",
      "A payment for this cart is still being checked. Your cart can't be changed until it is resolved.",
    );
  }
  return cart;
}

export async function bumpCart(tx: Tx, cartId: string) {
  await tx.cart.update({
    where: { id: cartId },
    data: { version: { increment: 1 }, updatedAt: now() },
  });
  await invalidateEditableCheckout(tx, cartId);
}

function assertLineQuantity(quantity: number) {
  if (
    !Number.isSafeInteger(quantity) ||
    quantity < 1 ||
    quantity > MAX_LINE_QUANTITY
  ) {
    throw new DomainError(
      "VALIDATION_ERROR",
      "Choose a quantity between 1 and 99.",
      {
        fieldErrors: [
          { field: "quantity", message: "Choose a quantity between 1 and 99." },
        ],
      },
    );
  }
}

export async function setCartLine(
  session: GuestSession,
  input: { variantId: string; quantity: number; expectedVersion: number },
  idempotencyKey: string,
): Promise<CartView> {
  assertLineQuantity(input.quantity);
  const cartId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:cart-line`,
      key: idempotencyKey,
      requestHash: requestHash("setCartLine", input),
    });
    if (claim.kind === "REPLAY") return claim.resourceId;

    const cart = await lockActiveCart(tx, session.id, input.expectedVersion);
    await writeValidatedLine(tx, cart.id, input.variantId, input.quantity);
    await bumpCart(tx, cart.id);
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "cart",
      resourceId: cart.id,
      responseStatus: 200,
    });
    return cart.id;
  });
  return buildView(db(), cartId);
}

/** Replace a shade atomically. The old line remains intact on every failure. */
export async function replaceCartLine(
  session: GuestSession,
  input: {
    variantId: string;
    replacementVariantId: string;
    expectedVersion: number;
  },
  idempotencyKey: string,
): Promise<CartView> {
  const cartId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:cart-line-replace`,
      key: idempotencyKey,
      requestHash: requestHash("replaceCartLine", input),
    });
    if (claim.kind === "REPLAY") return claim.resourceId;
    const cart = await lockActiveCart(tx, session.id, input.expectedVersion);
    const source = await tx.cartLine.findUnique({
      where: {
        cartId_variantId: { cartId: cart.id, variantId: input.variantId },
      },
      include: { variant: true },
    });
    if (!source)
      throw new DomainError(
        "VERSION_CONFLICT",
        "This cart item changed. Reload your cart and try again.",
      );
    if (input.variantId !== input.replacementVariantId) {
      const replacement = await tx.variant.findUnique({
        where: { id: input.replacementVariantId },
      });
      if (!replacement || replacement.productId !== source.variant.productId)
        throw new DomainError(
          "VALIDATION_ERROR",
          "Choose an option of the same product.",
          { httpStatus: 422 },
        );
      const existing = await tx.cartLine.findUnique({
        where: {
          cartId_variantId: { cartId: cart.id, variantId: replacement.id },
        },
      });
      const quantity = source.quantity + (existing?.quantity ?? 0);
      const probe = await evaluateProbe(tx, replacement.id, await scopeFor(tx));
      if (
        !probe.visible ||
        quantity > probe.available ||
        quantity > MAX_LINE_QUANTITY
      )
        throw new DomainError(
          "STOCK_CHANGED",
          "That option cannot hold this quantity. Your original item is still in your cart.",
        );
      const replacementPrice = BigInt(await currentUnitPrice(tx, replacement));
      await tx.cartLine.upsert({
        where: {
          cartId_variantId: { cartId: cart.id, variantId: replacement.id },
        },
        create: {
          cartId: cart.id,
          variantId: replacement.id,
          quantity,
          seenPriceRwf: replacementPrice,
        },
        update: {
          quantity,
          seenPriceRwf: replacementPrice,
          updatedAt: now(),
        },
      });
      await tx.cartLine.delete({
        where: {
          cartId_variantId: { cartId: cart.id, variantId: source.variantId },
        },
      });
      await bumpCart(tx, cart.id);
    }
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "cart",
      resourceId: cart.id,
      responseStatus: 200,
    });
    return cart.id;
  });
  return buildView(db(), cartId);
}

export async function removeCartLine(
  session: GuestSession,
  input: { variantId: string; expectedVersion: number },
  idempotencyKey: string,
): Promise<CartView> {
  const cartId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:cart-line-remove`,
      key: idempotencyKey,
      requestHash: requestHash("removeCartLine", input),
    });
    if (claim.kind === "REPLAY") return claim.resourceId;
    const cart = await lockActiveCart(tx, session.id, input.expectedVersion);
    const deleted = await tx.cartLine.deleteMany({
      where: { cartId: cart.id, variantId: input.variantId },
    });
    if (deleted.count > 0) await bumpCart(tx, cart.id);
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "cart",
      resourceId: cart.id,
      responseStatus: 200,
    });
    return cart.id;
  });
  return buildView(db(), cartId);
}

export async function clearCart(
  session: GuestSession,
  input: { expectedVersion: number },
  idempotencyKey: string,
): Promise<CartView> {
  const cartId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:cart-clear`,
      key: idempotencyKey,
      requestHash: requestHash("clearCart", input),
    });
    if (claim.kind === "REPLAY") return claim.resourceId;
    const cart = await lockActiveCart(tx, session.id, input.expectedVersion);
    const deleted = await tx.cartLine.deleteMany({
      where: { cartId: cart.id },
    });
    if (deleted.count > 0) await bumpCart(tx, cart.id);
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "cart",
      resourceId: cart.id,
      responseStatus: 200,
    });
    return cart.id;
  });
  return buildView(db(), cartId);
}

/**
 * Lines are merged into the target cart: an existing line for the same option keeps
 * the larger total (capped at 99) and the price the shopper last saw on it, so a price
 * that moved while the line was set aside is still shown as a change.
 *
 * Without `onlyVariantIds` every line leaves the source cart (the skipped one is deleted, for
 * its caller to write again). With it, only those options move and every other line stays.
 */
async function mergeLines(
  tx: Tx,
  fromCartId: string,
  toCartId: string,
  skipVariantId: string | null,
  onlyVariantIds?: readonly string[],
) {
  const only = onlyVariantIds ? { variantId: { in: [...onlyVariantIds] } } : {};
  const lines = await tx.cartLine.findMany({ where: { cartId: fromCartId, ...only } });
  let moved = 0;
  for (const line of lines) {
    if (line.variantId === skipVariantId) continue;
    const existing = await tx.cartLine.findUnique({
      where: {
        cartId_variantId: { cartId: toCartId, variantId: line.variantId },
      },
    });
    if (existing) {
      await tx.cartLine.update({
        where: {
          cartId_variantId: { cartId: toCartId, variantId: line.variantId },
        },
        data: {
          quantity: Math.min(
            MAX_LINE_QUANTITY,
            existing.quantity + line.quantity,
          ),
          updatedAt: now(),
        },
      });
    } else {
      await tx.cartLine.create({
        data: {
          cartId: toCartId,
          variantId: line.variantId,
          quantity: line.quantity,
          seenPriceRwf: line.seenPriceRwf,
          addedAt: line.addedAt,
        },
      });
    }
    moved += 1;
  }
  await tx.cartLine.deleteMany({ where: { cartId: fromCartId, ...only } });
  return moved;
}

/** The session's set-aside cart, locked; created on first use (DR-099). */
async function lockParkedCart(
  tx: Tx,
  sessionId: string,
  expiresAt: Date,
  create: boolean,
) {
  // Same lock order as payment conversion: checkout -> cart -> guest session.
  await tx.$queryRaw`SELECT id FROM commerce.guest_sessions WHERE id = ${sessionId}::uuid FOR UPDATE`;
  const parked = await tx.cart.findFirst({
    where: { guestSessionId: sessionId, state: "PARKED" },
  });
  if (parked || !create) return parked;
  return tx.cart.create({
    data: { guestSessionId: sessionId, state: "PARKED", expiresAt },
  });
}

/**
 * DR-099: Buy Now checks out only the chosen option. Every other line in the active cart
 * is set aside for this session; the chosen option is set to the requested quantity. The
 * set-aside lines come back after the order is paid or when the shopper moves them back.
 * Versioned and idempotent; nothing changes on failure.
 */
export async function buyNowCart(
  session: GuestSession,
  input: { variantId: string; quantity: number; expectedVersion: number },
  idempotencyKey: string,
): Promise<CartView> {
  assertLineQuantity(input.quantity);
  const cartId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:cart-buy-now`,
      key: idempotencyKey,
      requestHash: requestHash("buyNowCart", input),
    });
    if (claim.kind === "REPLAY") return claim.resourceId;
    const cart = await lockActiveCart(tx, session.id, input.expectedVersion);
    const others = await tx.cartLine.count({
      where: { cartId: cart.id, variantId: { not: input.variantId } },
    });
    if (others > 0) {
      const active = await tx.cart.findUniqueOrThrow({
        where: { id: cart.id },
      });
      const parked = await lockParkedCart(
        tx,
        session.id,
        active.expiresAt,
        true,
      );
      await mergeLines(tx, cart.id, parked!.id, input.variantId);
    }
    await writeValidatedLine(tx, cart.id, input.variantId, input.quantity);
    await bumpCart(tx, cart.id);
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "cart",
      resourceId: cart.id,
      responseStatus: 200,
    });
    return cart.id;
  });
  return buildView(db(), cartId);
}

/**
 * DR-099: move the lines Buy Now set aside back into the active cart. Versioned and
 * idempotent; a no-op when nothing is set aside.
 */
export async function restoreSavedLines(
  session: GuestSession,
  input: { expectedVersion: number },
  idempotencyKey: string,
): Promise<CartView> {
  const cartId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:cart-restore`,
      key: idempotencyKey,
      requestHash: requestHash("restoreSavedLines", input),
    });
    if (claim.kind === "REPLAY") return claim.resourceId;
    const cart = await lockActiveCart(tx, session.id, input.expectedVersion);
    const parked = await lockParkedCart(tx, session.id, new Date(0), false);
    if (parked) {
      const moved = await mergeLines(tx, parked.id, cart.id, null);
      await tx.cart.update({
        where: { id: parked.id },
        data: { state: "EXPIRED" },
      });
      if (moved > 0) await bumpCart(tx, cart.id);
    }
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "cart",
      resourceId: cart.id,
      responseStatus: 200,
    });
    return cart.id;
  });
  return buildView(db(), cartId);
}

/**
 * M3b-2 (CC-55): set one shop's lines aside, for example a shop that is closed now, so the rest
 * of the bag can be bought. Every line of that shop the shopper can see moves from the active cart
 * into this session's saved cart in one transaction (merged with what is already saved, each line
 * capped at 99); "Move back to cart" (restoreSavedLines) brings them back. Versioned and
 * idempotent; nothing changes on failure.
 *
 * NOT_FOUND, with no difference between them: a slug nobody has, a shop shoppers cannot see, and
 * a shop with no line in this cart. A line the shopper can no longer see is never moved, so
 * saving a shop tells nothing about whose an unavailable line was.
 */
export async function saveShopForLater(
  session: GuestSession,
  input: { expectedVersion: number; sellerSlug: string },
  idempotencyKey: string,
): Promise<CartView> {
  const cartId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:cart-save-shop`,
      key: idempotencyKey,
      requestHash: requestHash("saveShopForLater", input),
    });
    if (claim.kind === "REPLAY") return claim.resourceId;
    // Lock order: checkout -> cart, then the guest session for the saved cart (DR-011).
    const cart = await lockActiveCart(tx, session.id, input.expectedVersion);
    const settings = await currentSettings(tx);
    const seller = await tx.seller.findUnique({
      where: { slug: input.sellerSlug },
      select: { id: true, type: true, status: true, isActive: true, isPaused: true, visibleToShoppers: true },
    });
    if (!seller || !isSellerSellable(seller, settings)) throw notFound();
    const lines = await tx.cartLine.findMany({
      where: { cartId: cart.id, variant: { product: { sellerId: seller.id } } },
      select: { variantId: true, variant: { select: { isActive: true, product: { select: productVisibilitySelect } } } },
    });
    const variantIds = lines.filter((line) => line.variant.isActive && isPublicProduct(line.variant.product, settings)).map((line) => line.variantId);
    if (variantIds.length === 0) throw notFound();
    const active = await tx.cart.findUniqueOrThrow({ where: { id: cart.id } });
    const parked = await lockParkedCart(tx, session.id, active.expiresAt, true);
    await mergeLines(tx, cart.id, parked!.id, null, variantIds);
    await bumpCart(tx, cart.id);
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "cart",
      resourceId: cart.id,
      responseStatus: 200,
    });
    return cart.id;
  });
  return buildView(db(), cartId);
}

/**
 * Set one line to an exact quantity after the same visibility, stock and price checks the
 * shop applies everywhere. Reducing an existing line is always allowed.
 */
async function writeValidatedLine(
  tx: Tx,
  cartId: string,
  variantId: string,
  quantity: number,
  acceptedPrice?: number,
) {
  const scope = await scopeFor(tx);
  const variant = await tx.variant.findUnique({
    where: { id: variantId },
    include: { product: true },
  });
  if (!variant)
    throw new DomainError("VALIDATION_ERROR", "This item is unavailable.", {
      httpStatus: 422,
    });

  const existing = await tx.cartLine.findUnique({
    where: { cartId_variantId: { cartId: cartId, variantId: variant.id } },
  });
  // Evaluate availability through the same rules as the basket.
  const probe = await evaluateProbe(tx, variant.id, scope);
  if (!probe.visible) {
    throw new DomainError(
      "STOCK_CHANGED",
      "This item is no longer available.",
      {
        fieldErrors: [
          {
            field: "variantId",
            message: "This item is no longer available.",
          },
        ],
      },
    );
  }
  const reducing = existing !== null && quantity < existing.quantity;
  if (!reducing && quantity > probe.available) {
    const message =
      probe.available === 0
        ? "This item is out of stock."
        : `The available quantity changed. Only ${probe.available} can be added right now.`;
    throw new DomainError("STOCK_CHANGED", message, {
      fieldErrors: [{ field: "quantity", message }],
    });
  }

  // The shopper has seen the current price (offer applied, DR-073).
  const seenPriceRwf = BigInt(await currentUnitPrice(tx, variant));
  if (acceptedPrice !== undefined && BigInt(acceptedPrice) !== seenPriceRwf)
    throw new DomainError("VERSION_CONFLICT", "The price changed during sync.");
  await tx.cartLine.upsert({
    where: { cartId_variantId: { cartId: cartId, variantId: variant.id } },
    create: {
      cartId: cartId,
      variantId: variant.id,
      quantity: quantity,
      seenPriceRwf,
    },
    update: {
      quantity: quantity,
      seenPriceRwf,
      updatedAt: now(),
    },
  });
}

async function evaluateProbe(
  tx: Tx,
  variantId: string,
  scope: StockScope & MarketplaceVisibilitySettings,
) {
  const variant = await tx.variant.findUniqueOrThrow({
    where: { id: variantId },
    include: { product: { include: { seller: true } } },
  });
  const visible = variant.isActive && isPublicProduct(variant.product, scope);
  if (!visible) return { visible: false, available: 0 };
  const rows = await tx.$queryRaw<{ available: bigint | null }[]>`
    SELECT SUM(l.quantity_on_hand - l.reserved_qty - l.committed_qty) AS available
      FROM commerce.inventory_lots l
     WHERE l.variant_id = ${variantId}::uuid AND ${sellableLotCondition("l", scope)}`;
  return {
    visible: true,
    available: Math.max(0, Number(rows[0]?.available ?? 0)),
  };
}

// Roll back the idempotency claim as well as the write when the shopper must
// review current stock or prices. A stale body must never become an acceptance.
class ReviewRequired extends Error {
  constructor(
    readonly review:
      | { reason: "stock"; remote: number; available: number }
      | { reason: "price"; remote: number; price: number },
  ) {
    super("Review the current offer.");
  }
}

export async function syncCartLine(
  session: GuestSession,
  input: {
    cartId: string;
    variantId: string;
    quantity: number;
    expectedVersion: number;
    seenPrice: number;
  },
  key: string,
) {
  try {
    await transaction(async (tx) => {
      const settings = await currentSettings(tx);
      if (!settings.pwaCart)
        throw new DomainError("ACTION_NOT_ALLOWED", "Offline sync is paused.");
      const claim = await claimIdempotencyKey(tx, {
        scope: `guest:${session.id}:cart-sync`,
        key,
        requestHash: requestHash("syncCartLine", input),
      });
      if (claim.kind === "REPLAY") return;
      const cart = await lockActiveCart(tx, session.id, input.expectedVersion);
      if (cart.id !== input.cartId)
        throw new DomainError("VERSION_CONFLICT", "The active cart changed.");
      const { variantId, quantity } = input;
      const where = { cartId: cart.id, variantId };
      if (quantity > 0) {
        const remote =
          (await tx.cartLine.findUnique({ where: { cartId_variantId: where } }))
            ?.quantity ?? 0;
        const variant = await tx.variant.findUnique({
          where: { id: variantId },
        });
        const probe = variant
          ? await evaluateProbe(tx, variantId, await scopeFor(tx))
          : null;
        if (!variant || !probe?.visible || probe.available < quantity) {
          throw new ReviewRequired({
            reason: "stock",
            remote,
            available: probe?.available ?? 0,
          });
        }
        const price = await currentUnitPrice(tx, variant);
        if (price !== input.seenPrice)
          throw new ReviewRequired({ reason: "price", remote, price });
        await writeValidatedLine(
          tx,
          cart.id,
          variantId,
          quantity,
          input.seenPrice,
        );
      } else {
        await tx.cartLine.deleteMany({ where });
      }
      await bumpCart(tx, cart.id);
      await completeIdempotencyKey(tx, claim.recordId, {
        resourceId: cart.id,
        resourceType: "cart",
        responseStatus: 200,
      });
    });
    return { cart: await getCartView(session) };
  } catch (error) {
    if (!(error instanceof ReviewRequired)) throw error;
    return { cart: await getCartView(session), review: error.review };
  }
}
