import "server-only";
import { z } from "zod";
import type { DispatchLocation, SellerType, SettingsVersion } from "@/generated/prisma/client";
import { db, transaction, type Db, type Tx } from "@/server/db";
import { serverEnv } from "@/server/env";
import { routingAdapter } from "@/adapters/registry";
import type { GeoPoint } from "@/adapters/routing/types";
import { evaluateKigaliDeliveryWindow } from "@/lib/kigali-cutoff";
import { parseHours, type WeeklyHours } from "@/lib/weekly-hours";
import { addSeconds, now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { settingRwf } from "@/modules/shared/money-split";
import { sha256Hex } from "@/server/crypto";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { assertBasketPurchasable, evaluateBasket } from "@/modules/cart/basket";
import { kigaliToday, operatingContext, type OperatingContext } from "@/modules/settings/settings";
import { assertEditable, lockOwnCheckout, quoteServiceDescription } from "@/modules/checkout/checkout";
import type { GuestSession } from "@/modules/session/guest-session";
import { isInsideCoverage, parseCoverage } from "./coverage";
import { bandForDistanceKm, bandLabelForFee } from "./bands";
import { assertBagParcelCapacity, assertInterVendorSpread, assertVendorCap, planMultiOriginDelivery } from "./marketplace-delivery";
import { deliveryFeeRwf } from "./tariff";

// Server delivery quote (DEL-02..07). The route is fetched outside any database lock;
// the quote is then bound to the exact checkout revision, basket fingerprint, origin
// version and tariff version. Routing failure never produces a guessed fee.
//
// Phase 2 M3b-1 (DR-184), only while settings.marketplaceEnabled is true: a bag may hold goods
// of BeautyBOX and of up to settings.maxVendorsPerOrder marketplace shops. Each seller's goods
// leave from that seller's own dispatch point, so the quote has one leg per seller
// (commerce.delivery_quote_legs), each routed from its own origin. The shopper pays one normal
// delivery fee, the dearest leg's; the extra pickups are BeautyBOX's cost (DR-174 item 3).
// The quote row itself keeps BeautyBOX's active location as its origin, as in Phase 1: the legs
// say where each seller's goods are collected. With the marketplace off nothing here changes:
// one origin, no legs, and the fee part columns stay empty.

export type QuoteView = {
  id: string;
  checkoutId: string;
  checkoutRevision: number;
  amountRwf: number;
  currency: "RWF";
  tariffVersion: number;
  validUntil: string;
  serviceDescription: string;
};

const parcelRulesSchema = z.object({ maxTotalUnits: z.number().int().positive() }).passthrough();

const NOT_SOLD_HERE = "Some items in your basket can't be bought here yet. Remove them to continue.";

/** One seller of a bag and the dispatch point its goods leave from. */
export type BagOrigin = { sellerId: string; sellerType: SellerType; location: DispatchLocation };

const pointOf = (location: Pick<DispatchLocation, "lat" | "lng">): GeoPoint => ({ lat: Number(location.lat), lng: Number(location.lng) });

/**
 * The sellers of a bag, in seller id order, each with its dispatch point. BeautyBOX's goods
 * leave from the active location. A marketplace shop's goods leave from the shop's own active,
 * approved dispatch point (the oldest when it has several); a shop without one cannot be
 * quoted, and neither can a BeautyBOX seller other than the active location's.
 */
export async function bagOrigins(client: Db | Tx, ctx: OperatingContext, productIds: readonly string[]): Promise<BagOrigin[]> {
  const products = await client.product.findMany({
    where: { id: { in: [...productIds] } },
    select: { seller: { select: { id: true, type: true } } },
  });
  const sellers = new Map(products.map((product) => [product.seller.id, product.seller.type]));
  const shopIds = [...sellers].filter(([, type]) => type === "THIRD_PARTY").map(([id]) => id);
  const locations =
    shopIds.length === 0
      ? []
      : await client.dispatchLocation.findMany({
          where: { sellerId: { in: shopIds }, isActive: true, approvalState: "APPROVED" },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
  return [...sellers.keys()].sort().map((sellerId) => {
    const sellerType = sellers.get(sellerId)!;
    if (sellerType === "FIRST_PARTY") {
      if (sellerId !== ctx.location.sellerId) throw new DomainError("ACTION_NOT_ALLOWED", NOT_SOLD_HERE);
      return { sellerId, sellerType, location: ctx.location };
    }
    const location = locations.find((candidate) => candidate.sellerId === sellerId);
    if (!location) {
      throw new DomainError("ACTION_NOT_ALLOWED", "A shop in your basket can't hand over orders right now. Remove its items to continue.");
    }
    return { sellerId, sellerType, location };
  });
}

/**
 * The limits of one bag (DR-184): at most settings.maxVendorsPerOrder marketplace shops
 * (BeautyBOX's own shop is not counted, DR-174 item 3), every pickup within
 * settings.maxInterVendorSpreadKm of every other, and the bag's unit and bulky-item limits.
 */
export function assertBagAllowed(
  settings: Pick<SettingsVersion, "maxVendorsPerOrder" | "maxInterVendorSpreadKm" | "maxBagTotalUnits" | "maxBagBulkyItems">,
  origins: readonly BagOrigin[],
  lines: readonly { quantity: number; parcelClass: "STANDARD" | "BULKY" | "SPECIAL_HANDLING" }[],
): void {
  assertVendorCap(origins, settings.maxVendorsPerOrder);
  assertInterVendorSpread(origins.map((origin) => pointOf(origin.location)), settings.maxInterVendorSpreadKm);
  assertBagParcelCapacity(lines, { maxBagTotalUnits: settings.maxBagTotalUnits, maxBagBulkyItems: settings.maxBagBulkyItems });
}

/**
 * When a bag can be delivered (DR-175): the same day, or the next morning when the bag has a
 * marketplace shop's goods and it is past the Kigali cutoff, a shop is closed or closing soon,
 * or a shop's opening hours are missing. `label` is what the shopper may be told.
 *
 * DR-094: the same-day wording comes only from settings.deliveryPromise. When none is set the
 * label is null: no speed promise is made up.
 */
export function estimateDeliveryWindow(input: {
  settings: Pick<SettingsVersion, "deliveryPromise" | "sameDayCutoffKigali" | "shopClosingBufferMinutes">;
  hasThirdPartyShop: boolean;
  /** The marketplace shops' weekly hours only; null for a shop whose hours are missing or invalid. */
  shopHours: readonly (WeeklyHours | null)[];
  at: Date;
}): { window: "SAME_DAY" | "NEXT_MORNING"; label: string | null; reason: string } {
  const promise = input.settings.deliveryPromise?.trim() || null;
  const result = evaluateKigaliDeliveryWindow({
    now: input.at,
    hasThirdPartyShop: input.hasThirdPartyShop,
    cutoffKigali: input.settings.sameDayCutoffKigali,
    closingBufferMinutes: input.settings.shopClosingBufferMinutes,
    shopHours: input.shopHours,
    // Always passed, so the helper never falls back to its built-in default promise.
    sameDayLabel: promise ?? "",
  });
  return { window: result.window, label: result.window === "SAME_DAY" ? promise : result.label, reason: result.reason };
}

/** estimateDeliveryWindow for a bag's sellers: only the marketplace shops' hours count. */
export function bagDeliveryWindow(
  settings: Pick<SettingsVersion, "deliveryPromise" | "sameDayCutoffKigali" | "shopClosingBufferMinutes">,
  origins: readonly BagOrigin[],
  at: Date,
) {
  const shops = origins.filter((origin) => origin.sellerType === "THIRD_PARTY");
  return estimateDeliveryWindow({ settings, hasThirdPartyShop: shops.length > 0, shopHours: shops.map((shop) => parseHours(shop.location.hours)), at });
}

// DR-174 item 3: the shopper pays one normal delivery fee and BeautyBOX absorbs the extra
// pickups, so the rate charged per extra pickup is 0. settings.extraStopDeliveryRwf is the
// rate that would be charged if that decision changed; no setting switches it on today.
let extraStopFeeAbsorbed = true;

/**
 * Test hook: charge settings.extraStopDeliveryRwf per extra pickup instead of absorbing it.
 * Refused in production: the live shop's fee rule changes only by a recorded decision.
 */
export function setExtraStopFeeAbsorbedForTests(absorbed: boolean): void {
  if (serverEnv().APP_ENV === "production") throw new Error("setExtraStopFeeAbsorbedForTests is a test hook and cannot be used in production");
  extraStopFeeAbsorbed = absorbed;
}

const outsideCoverage = () =>
  new DomainError("OUTSIDE_COVERAGE", "Delivery is not available to this location yet. Choose another location or contact us.");

/** Routes one leg and prices it. A routing failure never produces a guessed fee. */
async function quoteLeg(ctx: OperatingContext, origin: GeoPoint, destination: GeoPoint) {
  const route = await routingAdapter().route(origin, destination);
  if (route.kind === "UNAVAILABLE") {
    throw new DomainError("PROVIDER_UNAVAILABLE", "We couldn't calculate delivery right now. Your basket is saved. Please try again.");
  }
  if (route.kind === "REQUIRES_REVIEW") {
    throw new DomainError(
      "DELIVERY_REQUIRES_STAFF_REVIEW",
      "This delivery distance needs a staff-set fee before we can take payment. Contact us or choose a location within 20 km of the shop.",
      { fieldErrors: [{ field: "destination", message: "Beyond 20 km: the delivery fee needs staff review." }] },
    );
  }
  if (route.kind === "NO_ROUTE" || route.distanceMetres > ctx.tariff.maxDistanceMetres) throw outsideCoverage();

  let feeRwf: number;
  if (routingAdapter().provider === "BANDS") {
    const banded = bandForDistanceKm(route.distanceMetres / 1000);
    if (!banded || banded.band.staffReview) throw outsideCoverage();
    feeRwf = banded.feeRwf;
    // Distance bands keep the straight-line distance on the quote.
  } else {
    feeRwf = deliveryFeeRwf(route.distanceMetres, {
      baseRwf: toRwf(ctx.tariff.baseRwf),
      includedMetres: ctx.tariff.includedMetres,
      extraRwfPerKm: toRwf(ctx.tariff.extraRwfPerKm),
      roundingRwf: toRwf(ctx.tariff.roundingRwf),
    });
  }
  return { distanceMetres: route.distanceMetres, feeRwf, evidenceRef: route.evidenceRef };
}

export async function requestQuote(
  session: GuestSession,
  checkoutId: string,
  input: { expectedRevision: number },
  idempotencyKey: string,
): Promise<QuoteView> {
  const scope = `guest:${session.id}:quote:${checkoutId}`;
  const hash = requestHash("quoteDelivery", input);

  // Replay before calling the route provider again.
  const keyHash = sha256Hex(idempotencyKey);
  const prior = await db().idempotencyRecord.findUnique({ where: { scope_keyHash: { scope, keyHash } } });
  if (prior) {
    if (prior.requestHash !== hash) {
      throw new DomainError("IDEMPOTENCY_CONFLICT", "This request key was already used for a different request.");
    }
    if (prior.resourceId) return quoteView(prior.resourceId);
  }

  const checkout = await db().checkout.findFirst({ where: { id: checkoutId, guestSessionId: session.id } });
  if (!checkout) throw notFound();
  assertEditable(checkout);
  if (checkout.revision !== input.expectedRevision) {
    throw new DomainError("VERSION_CONFLICT", "Your checkout changed in another window. We've reloaded the latest details.");
  }
  if (!checkout.recipientName || checkout.destinationLat === null || checkout.destinationLng === null || !checkout.destinationConfirmedAt) {
    throw new DomainError("VALIDATION_ERROR", "Set and confirm the delivery pin.", {
      fieldErrors: [{ field: "destination", message: "Set and confirm the delivery pin." }],
    });
  }

  const ctx = await operatingContext();
  const basket = await evaluateBasket(db(), checkout.cartId, {
    locationId: ctx.location.id,
    todayKigali: kigaliToday(now()),
  });
  assertBasketPurchasable(basket);
  // The bag's sellers and their dispatch points: several only while the marketplace is open.
  let bag: BagOrigin[] | null = null;
  if (ctx.settings.marketplaceEnabled) {
    bag = await bagOrigins(db(), ctx, basket.lines.map((line) => line.productId));
    assertBagAllowed(ctx.settings, bag, basket.lines);
    // Checked before any quote is stored: a broken cutoff setting must not produce a quote.
    bagDeliveryWindow(ctx.settings, bag, now());
  } else {
    const parcel = parcelRulesSchema.parse(ctx.location.parcelRules);
    const units = basket.lines.reduce((sum, l) => sum + l.quantity, 0);
    if (units > parcel.maxTotalUnits) {
      throw new DomainError("VALIDATION_ERROR", "This order is larger than our standard delivery parcel.", {
        fieldErrors: [{ field: "parcel", message: `Standard delivery carries up to ${parcel.maxTotalUnits} items.` }],
      });
    }
  }

  const destination = { lat: Number(checkout.destinationLat), lng: Number(checkout.destinationLng) };
  if (!isInsideCoverage(destination, parseCoverage(ctx.tariff.coverageRules))) throw outsideCoverage();

  // Every leg is routed from its own origin, outside any database lock. One failed leg fails the quote.
  const origins: BagOrigin[] = bag ?? [{ sellerId: ctx.location.sellerId, sellerType: "FIRST_PARTY", location: ctx.location }];
  const legs = await Promise.all(
    origins.map(async (origin) => ({ ...origin, ...(await quoteLeg(ctx, pointOf(origin.location), destination)) })),
  );
  const extraStopRateRwf = extraStopFeeAbsorbed ? 0n : settingRwf(ctx.settings.extraStopDeliveryRwf);
  const plan = bag
    ? planMultiOriginDelivery(
        legs.map((leg) => ({ sellerId: leg.sellerId, sellerType: leg.sellerType, legBandFeeRwf: BigInt(leg.feeRwf), distanceMetres: leg.distanceMetres })),
        extraStopRateRwf,
      )
    : null;
  // The leg the fee is charged for: the farthest one of a bag, the only one otherwise.
  const primary = plan ? legs.find((leg) => leg.sellerId === plan.primarySellerId)! : legs[0]!;
  const amountRwf = plan ? plan.totalDeliveryRwf : BigInt(primary.feeRwf);
  // Distance is kept only where the routing provider's terms allow it (Decisions §4).
  const retainDistance = routingAdapter().provider === "FAKE" || routingAdapter().provider === "BANDS";

  const quoteId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, { scope, key: idempotencyKey, requestHash: hash });
    if (claim.kind === "REPLAY") return claim.resourceId;
    const locked = await lockOwnCheckout(tx, session, checkoutId);
    assertEditable(locked);
    if (locked.revision !== input.expectedRevision) {
      throw new DomainError("VERSION_CONFLICT", "Your checkout changed in another window. We've reloaded the latest details.");
    }
    await tx.deliveryQuote.updateMany({ where: { checkoutId, state: "VALID" }, data: { state: "SUPERSEDED" } });
    const at = now();
    const quote = await tx.deliveryQuote.create({
      data: {
        checkoutId,
        checkoutRevision: locked.revision,
        basketFingerprint: basket.fingerprint,
        originLocationId: ctx.location.id,
        originVersion: ctx.location.version,
        originLat: ctx.location.lat,
        originLng: ctx.location.lng,
        destinationLat: destination.lat,
        destinationLng: destination.lng,
        distanceMetres: retainDistance ? primary.distanceMetres : null,
        amountRwf,
        ...(plan ? { primaryBandFeeRwf: plan.primaryBandFeeRwf, extraStopFeeRwf: plan.extraStopFeeRwf, extraStopRateRwf } : {}),
        tariffId: ctx.tariff.id,
        tariffVersion: ctx.tariff.version,
        routeProvider: routingAdapter().provider,
        providerEvidenceRef: primary.evidenceRef,
        validUntil: addSeconds(at, ctx.settings.quoteTtlSeconds),
        createdAt: at,
      },
    });
    if (plan) {
      // One leg per seller. The delivery_quote_legs_tenant_guard trigger refuses an origin that is not the seller's own.
      await tx.deliveryQuoteLeg.createMany({
        data: legs.map((leg) => ({
          quoteId: quote.id,
          sellerId: leg.sellerId,
          originLocationId: leg.location.id,
          originVersion: leg.location.version,
          originLat: leg.location.lat,
          originLng: leg.location.lng,
          distanceMetres: retainDistance ? leg.distanceMetres : null,
          legBandFeeRwf: BigInt(leg.feeRwf),
          createdAt: at,
        })),
      });
    }
    await tx.checkout.update({ where: { id: checkoutId }, data: { state: "REVIEWED", currentQuoteId: quote.id } });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "quote", resourceId: quote.id, responseStatus: 200 });
    return quote.id;
  });
  return quoteView(quoteId);
}

async function quoteView(quoteId: string): Promise<QuoteView> {
  const quote = await db().deliveryQuote.findUniqueOrThrow({ where: { id: quoteId } });
  return {
    id: quote.id,
    checkoutId: quote.checkoutId,
    checkoutRevision: quote.checkoutRevision,
    amountRwf: toRwf(quote.amountRwf),
    currency: "RWF",
    tariffVersion: quote.tariffVersion,
    validUntil: quote.validUntil.toISOString(),
    serviceDescription: quoteServiceDescription(quote.routeProvider, toRwf(quote.amountRwf), bandLabelForFee(toRwf(quote.amountRwf))),
  };
}
