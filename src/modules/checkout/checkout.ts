import "server-only";
import { db, transaction, type Tx } from "@/server/db";
import type { Checkout } from "@/generated/prisma/client";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { toRwf, sumRwf, formatRwf } from "@/modules/shared/money";
import { normalizeRwandaMobile } from "@/modules/shared/phone";
import { bandLabelForFee } from "@/modules/delivery/bands";
import { estimateDeliveryWindow } from "@/modules/delivery/window";
import { settingRwf } from "@/modules/shared/money-split";
import { z } from "zod";
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  requestHash,
} from "@/modules/idempotency/idempotency";
import { assertBasketPurchasable, evaluateBasket } from "@/modules/cart/basket";
import { cleanText } from "@/modules/customers/text";
import { currentSettings, kigaliToday } from "@/modules/settings/settings";
import type { GuestSession } from "@/modules/session/guest-session";

export type RecipientInput = {
  name: string;
  phone: string;
  // DR-100: optional. Without one, no receipt or private link can be sent.
  email?: string;
  landmark?: string;
  instructions?: string;
};
export type PointInput = { lat: number; lng: number };

export type CheckoutView = {
  id: string;
  cartId: string;
  revision: number;
  state: Checkout["state"];
  recipient: {
    name: string;
    phone: string;
    email?: string;
    landmark?: string;
    instructions?: string;
  } | null;
  destination: PointInput | null;
  destinationConfirmed: boolean;
  quoteId: string | null;
  productsRwf: number;
  deliveryRwf: number | null;
  totalRwf: number | null;
  expiresAt: string;
  // Additions (docs/CONTRACT-CHANGES.md CC-01): recovery of an existing intent.
  quote: {
    id: string;
    amountRwf: number;
    validUntil: string;
    tariffVersion: number;
    serviceDescription: string;
  } | null;
  orderId: string | null;
  orderReference: string | null;
  activeAttemptId: string | null;
  lastAttempt: { id: string; state: string } | null;
  // Additions (CC-55, M3b-2). While a payment is pending or done they come from the order's frozen snapshot.
  /** The bag has a marketplace shop's goods the shopper can see. */
  hasThirdPartyItems: boolean;
  /** DR-175: such a bag needs the recipient's e-mail before payment. */
  requiresRecipientEmail: boolean;
  /** What the shopper may be told about when the bag arrives; null when no promise is made. */
  estimatedDeliveryWindow: string | null;
  /**
   * One entry per pickup of the quoted bag, dearest first. Null without a quote for this exact
   * bag, and for a quote from one origin (no legs are stored for it).
   */
  deliveryLegs: { sellerName: string; distanceBand: string | null; feeRwf: number }[] | null;
  /** What the extra pickups would cost at the extra-stop rate and BeautyBOX pays instead (DR-174 item 3). */
  extraStopFeeAbsorbedRwf: number;
};

export async function lockOwnCheckout(
  tx: Tx,
  session: GuestSession,
  checkoutId: string,
) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM commerce.checkouts
     WHERE id = ${checkoutId}::uuid AND guest_session_id = ${session.id}::uuid
     FOR UPDATE`;
  if (rows.length === 0) throw notFound();
  return tx.checkout.findUniqueOrThrow({ where: { id: checkoutId } });
}

export async function getCheckoutView(
  session: GuestSession,
  checkoutId: string,
): Promise<CheckoutView> {
  const checkout = await db().checkout.findFirst({
    where: { id: checkoutId, guestSessionId: session.id },
  });
  if (!checkout) throw notFound();
  return buildCheckoutView(checkout);
}

export async function buildCheckoutView(
  checkout: Checkout,
): Promise<CheckoutView> {
  const client = db();
  const settings = await currentSettings(client);
  const basket = await evaluateBasket(client, checkout.cartId, {
    locationId: settings.activeLocationId,
    todayKigali: kigaliToday(now()),
  });
  const quote = checkout.currentQuoteId
    ? await client.deliveryQuote.findUnique({
        where: { id: checkout.currentQuoteId },
      })
    : null;
  const order = await client.order.findUnique({
    where: { checkoutId: checkout.id },
    include: { attempts: { orderBy: { createdAt: "desc" }, take: 1 } },
  });
  const lastAttempt = order?.attempts[0] ?? null;
  const unresolved =
    lastAttempt &&
    (lastAttempt.state === "CREATED" || lastAttempt.state === "PENDING")
      ? lastAttempt
      : null;

  // While a payment is pending the frozen order snapshot is the truth, not the live cart.
  const frozen = checkout.state === "PAYMENT_PENDING" || checkout.state === "CONVERTED";

  // The recipient of an order this browser may no longer open (leaving an account, or a support reissue) is
  // not shown here either. Once its payment failed the checkout is open again, for whoever pays the bag next:
  // without the details (applyVerifiedFailure) and, below, without a word about that order.
  // The receipts are counted only for an order closed like that.
  const closedHere = order?.guestAccessRevokedAt != null;
  if (
    closedHere &&
    (frozen ||
      order.state !== "AWAITING_PAYMENT" ||
      (await client.paymentReceipt.count({ where: { orderId: order.id } })) > 0)
  )
    throw notFound();

  const productsRwf = frozen ? toRwf(order?.productsRwf ?? 0n) : basket.subtotalRwf;
  const deliveryRwf = frozen
    ? toRwf(order?.deliveryRwf ?? 0n)
    : quote && quote.state === "VALID"
      ? toRwf(quote.amountRwf)
      : null;

  // M3b-2 (CC-55). Frozen: the order's own slices, window and quote. Otherwise the live bag, and
  // the legs only of a valid quote for exactly this bag: once a shop is hidden from shoppers the
  // bag's fingerprint changes, so a leg can never name a shop the cart no longer shows.
  const frozenOrder = frozen ? order : null;
  const hasThirdPartyItems = frozenOrder
    ? (await client.vendorOrder.count({
        where: { orderId: frozenOrder.id, snapshotRevision: frozenOrder.snapshotRevision, supersededAt: null, sellerType: "THIRD_PARTY" },
      })) > 0
    : basket.marketplace.hasThirdPartyItems;
  const legQuote = frozenOrder
    ? frozenOrder.deliveryQuoteId === quote?.id
      ? quote
      : await client.deliveryQuote.findUnique({ where: { id: frozenOrder.deliveryQuoteId } })
    : quote && quote.state === "VALID" && quote.basketFingerprint === basket.fingerprint
      ? quote
      : null;
  const legs = legQuote
    ? await client.deliveryQuoteLeg.findMany({
        where: { quoteId: legQuote.id },
        orderBy: [{ legBandFeeRwf: "desc" }, { id: "asc" }],
        // The seller's name only: never its id, its origin or its coordinates.
        select: { legBandFeeRwf: true, seller: { select: { name: true } } },
      })
    : [];
  const extraStops = Math.max(0, legs.length - 1);
  // Charged extra-stop quotes store extraStopRateRwf > 0; never re-compare them against a later live rate.
  const absorbedRwf =
    (legQuote?.extraStopRateRwf ?? 0n) > 0n
      ? 0n
      : BigInt(extraStops) * settingRwf(settings.extraStopDeliveryRwf) - (legQuote?.extraStopFeeRwf ?? 0n);

  return {
    id: checkout.id,
    cartId: checkout.cartId,
    revision: checkout.revision,
    state: checkout.state,
    recipient:
      checkout.recipientName && checkout.recipientPhone
        ? {
            name: checkout.recipientName,
            phone: checkout.recipientPhone,
            ...(checkout.recipientEmail
              ? { email: checkout.recipientEmail }
              : {}),
            ...(checkout.landmark ? { landmark: checkout.landmark } : {}),
            ...(checkout.instructions
              ? { instructions: checkout.instructions }
              : {}),
          }
        : null,
    destination:
      checkout.destinationLat !== null && checkout.destinationLng !== null
        ? {
            lat: Number(checkout.destinationLat),
            lng: Number(checkout.destinationLng),
          }
        : null,
    destinationConfirmed: checkout.destinationConfirmedAt !== null,
    quoteId: quote && quote.state === "VALID" ? quote.id : null,
    productsRwf,
    deliveryRwf,
    totalRwf: deliveryRwf === null ? null : sumRwf([productsRwf, deliveryRwf]),
    expiresAt: checkout.expiresAt.toISOString(),
    quote:
      quote && quote.state === "VALID"
        ? {
            id: quote.id,
            amountRwf: toRwf(quote.amountRwf),
            validUntil: quote.validUntil.toISOString(),
            tariffVersion: quote.tariffVersion,
            serviceDescription: quoteServiceDescription(
              quote.routeProvider,
              toRwf(quote.amountRwf),
              bandLabelForFee(toRwf(quote.amountRwf)),
            ),
          }
        : null,
    orderId: closedHere ? null : (order?.id ?? null),
    orderReference: closedHere ? null : (order?.reference ?? null),
    activeAttemptId: unresolved?.id ?? null,
    lastAttempt: lastAttempt && !closedHere
      ? { id: lastAttempt.id, state: lastAttempt.state }
      : null,
    hasThirdPartyItems,
    requiresRecipientEmail: settings.marketplaceEnabled && hasThirdPartyItems,
    estimatedDeliveryWindow: frozenOrder ? frozenOrder.estimatedDeliveryWindow : liveDeliveryWindow(settings, basket),
    deliveryLegs:
      legs.length > 0
        ? legs.map((leg) => ({
            sellerName: leg.seller.name,
            distanceBand: bandLabelForFee(toRwf(leg.legBandFeeRwf)),
            feeRwf: toRwf(leg.legBandFeeRwf),
          }))
        : null,
    extraStopFeeAbsorbedRwf: absorbedRwf > 0n ? toRwf(absorbedRwf) : 0,
  };
}

/** The delivery window of the live bag, as the quote would decide it now (DR-175). */
function liveDeliveryWindow(
  settings: Parameters<typeof estimateDeliveryWindow>[0]["settings"],
  basket: Pick<Awaited<ReturnType<typeof evaluateBasket>>, "marketplace" | "thirdPartyShopHours">,
): string | null {
  try {
    return estimateDeliveryWindow({
      settings,
      hasThirdPartyShop: basket.marketplace.hasThirdPartyItems,
      shopHours: basket.thirdPartyShopHours,
      at: now(),
    }).label;
  } catch (error) {
    // A cutoff setting that is not a clock time: no window is promised, and the quote refuses the bag.
    if (error instanceof RangeError) return null;
    throw error;
  }
}

export function quoteServiceDescription(
  routeProvider: string,
  amountRwf: number,
  bandLabel: string | null = null,
): string {
  if (routeProvider === "FAKE")
    return "Motorcycle delivery from BeautyBOX (demo tariff and simulated route)";
  if (routeProvider === "BANDS") {
    const band = bandLabel ? ` · Band ${bandLabel}` : "";
    return `Straight-line delivery from Silverback Mall${band} · ${formatRwf(amountRwf)}`;
  }
  return `Motorcycle delivery from BeautyBOX · Route by Google Maps`;
}

export async function createOrReuseCheckout(
  session: GuestSession,
  input: { cartId: string; expectedCartVersion: number },
  idempotencyKey: string,
): Promise<CheckoutView> {
  const checkoutId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:checkout`,
      key: idempotencyKey,
      requestHash: requestHash("createCheckout", input),
    });
    if (claim.kind === "REPLAY") return claim.resourceId;

    const carts = await tx.$queryRaw<
      { id: string; version: number; expires_at: Date }[]
    >`
      SELECT id, version, expires_at FROM commerce.carts
       WHERE id = ${input.cartId}::uuid AND guest_session_id = ${session.id}::uuid AND state = 'ACTIVE'
       FOR UPDATE`;
    const cart = carts[0];
    if (!cart) throw notFound();
    if (cart.version !== input.expectedCartVersion) {
      throw new DomainError(
        "VERSION_CONFLICT",
        "Your cart changed in another window. We've loaded the latest version.",
      );
    }
    let checkout = await tx.checkout.findFirst({
      where: {
        cartId: cart.id,
        state: { in: ["EDITING", "REVIEWED", "PAYMENT_PENDING"] },
      },
      orderBy: { createdAt: "desc" },
    });
    if (!checkout || checkout.state !== "PAYMENT_PENDING") {
      const settings = await currentSettings(tx);
      const basket = await evaluateBasket(tx, cart.id, {
        locationId: settings.activeLocationId,
        todayKigali: kigaliToday(now()),
      });
      assertBasketPurchasable(basket);
      if (
        settings.pwaCart &&
        basket.lines.some((l) => l.issues.includes("PRICE_CHANGED"))
      )
        throw new DomainError(
          "VERSION_CONFLICT",
          "Review and accept changed prices in your cart.",
        );
      // Proceeding from the cart, where changed prices were shown, acknowledges them.
      for (const line of basket.lines.filter((l) =>
        l.issues.includes("PRICE_CHANGED"),
      )) {
        await tx.cartLine.update({
          where: {
            cartId_variantId: { cartId: cart.id, variantId: line.variantId },
          },
          data: { seenPriceRwf: BigInt(line.unitPriceRwf) },
        });
      }
    }
    if (!checkout) {
      checkout = await tx.checkout.create({
        data: {
          cartId: cart.id,
          guestSessionId: session.id,
          expiresAt: cart.expires_at,
        },
      });
    }
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "checkout",
      resourceId: checkout.id,
      responseStatus: 201,
    });
    return checkout.id;
  });
  return getCheckoutView(session, checkoutId);
}

const RWANDA_BOUNDS = {
  minLat: -2.9,
  maxLat: -1.0,
  minLng: 28.8,
  maxLng: 30.95,
};

const recipientEmailSchema = z.email().max(254);

export function validateRecipient(input: RecipientInput): {
  name: string;
  phone: string;
  email: string | null;
  landmark: string | null;
  instructions: string | null;
} {
  const fieldErrors: { field: string; message: string }[] = [];
  // Staff and riders read these: nothing invisible, and nothing that turns the reading direction round, stays in them.
  const name = cleanText(input.name);
  if (name.length < 1 || name.length > 120)
    fieldErrors.push({
      field: "recipient.name",
      message: "Enter the recipient's name.",
    });
  const phone = normalizeRwandaMobile(input.phone);
  if (!phone.ok)
    fieldErrors.push({
      field: "recipient.phone",
      message: "Enter a phone number we can use for delivery.",
    });
  // DR-100 (supersedes DR-059(1)): e-mail is optional. A present value must still be a
  // valid address; a blank or missing one becomes null, so no message can be sent.
  const rawEmail = input.email?.trim().toLowerCase() ?? "";
  let email: string | null = null;
  if (rawEmail) {
    if (!recipientEmailSchema.safeParse(rawEmail).success)
      fieldErrors.push({
        field: "recipient.email",
        message: "Enter a valid e-mail address, or leave this blank.",
      });
    else email = rawEmail;
  }
  const landmark = cleanText(input.landmark ?? "") || null;
  const instructions = cleanText(input.instructions ?? "", { lines: true }) || null;
  if (landmark && landmark.length > 240)
    fieldErrors.push({
      field: "recipient.landmark",
      message: "Use 240 characters or fewer.",
    });
  if (instructions && instructions.length > 500) {
    fieldErrors.push({
      field: "recipient.instructions",
      message: "Use 500 characters or fewer.",
    });
  }
  if (fieldErrors.length > 0 || !phone.ok) {
    throw new DomainError(
      "VALIDATION_ERROR",
      "Check the highlighted details.",
      { fieldErrors },
    );
  }
  return { name, phone: phone.e164, email, landmark, instructions };
}

/**
 * DR-100: an order snapshot needs the recipient's name, delivery phone and confirmed
 * pin. The e-mail address is optional; without one no confirmation or private link can
 * be sent, and the order stays reachable only from the placing browser (or a link the
 * shopper copies from the order page while its session is live).
 */
export function assertSnapshotRecipientReady(checkout: {
  recipientName: string | null;
  recipientPhone: string | null;
  destinationLat: unknown;
  destinationLng: unknown;
}): void {
  if (
    !checkout.recipientName ||
    !checkout.recipientPhone ||
    checkout.destinationLat === null ||
    checkout.destinationLng === null
  ) {
    throw new DomainError(
      "VALIDATION_ERROR",
      "Recipient name, delivery phone and delivery pin are required.",
    );
  }
}

/**
 * DR-175: an order with a marketplace shop's goods needs the recipient's e-mail address
 * (the order is claimed by an e-mailed code, and its updates are sent there). It stays
 * optional for BeautyBOX's own goods (DR-100).
 */
export function assertMarketplaceRecipientEmail(checkout: {
  recipientEmail: string | null;
}): void {
  if (checkout.recipientEmail) return;
  const message =
    "Enter an e-mail address. It is needed for orders with items from marketplace shops.";
  throw new DomainError("VALIDATION_ERROR", message, {
    // The same field name validateRecipient uses, so the checkout form shows it on the e-mail input.
    fieldErrors: [{ field: "recipient.email", message }],
  });
}

export function validateDestination(point: PointInput): PointInput {
  const valid =
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lng) &&
    point.lat >= RWANDA_BOUNDS.minLat &&
    point.lat <= RWANDA_BOUNDS.maxLat &&
    point.lng >= RWANDA_BOUNDS.minLng &&
    point.lng <= RWANDA_BOUNDS.maxLng;
  if (!valid) {
    throw new DomainError(
      "OUTSIDE_COVERAGE",
      "Delivery is not available to this location yet. Choose another location or contact us.",
      {
        fieldErrors: [
          { field: "destination", message: "Choose a delivery pin in Rwanda." },
        ],
      },
    );
  }
  // Six decimal places (~0.1 m) matches the stored precision.
  return {
    lat: Math.round(point.lat * 1e6) / 1e6,
    lng: Math.round(point.lng * 1e6) / 1e6,
  };
}

export async function updateCheckout(
  session: GuestSession,
  checkoutId: string,
  input: {
    expectedRevision: number;
    recipient: RecipientInput;
    destination: PointInput;
    destinationConfirmed: "CUSTOMER_CONFIRMED";
  },
  idempotencyKey: string,
): Promise<CheckoutView> {
  const recipient = validateRecipient(input.recipient);
  const destination = validateDestination(input.destination);
  if (input.destinationConfirmed !== "CUSTOMER_CONFIRMED") {
    throw new DomainError("VALIDATION_ERROR", "Confirm the delivery pin.", {
      fieldErrors: [
        {
          field: "destinationConfirmed",
          message: "Set and confirm the delivery pin.",
        },
      ],
    });
  }
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:checkout-update:${checkoutId}`,
      key: idempotencyKey,
      requestHash: requestHash("updateCheckout", input),
    });
    if (claim.kind === "REPLAY") return;
    const checkout = await lockOwnCheckout(tx, session, checkoutId);
    assertEditable(checkout);
    if (checkout.revision !== input.expectedRevision) {
      throw new DomainError(
        "VERSION_CONFLICT",
        "Your checkout changed in another window. We've reloaded the latest details.",
      );
    }
    const unchanged =
      checkout.recipientName === recipient.name &&
      checkout.recipientPhone === recipient.phone &&
      (checkout.recipientEmail ?? null) === recipient.email &&
      (checkout.landmark ?? null) === recipient.landmark &&
      (checkout.instructions ?? null) === recipient.instructions &&
      checkout.destinationLat !== null &&
      Number(checkout.destinationLat) === destination.lat &&
      Number(checkout.destinationLng) === destination.lng &&
      checkout.destinationConfirmedAt !== null;
    if (!unchanged) {
      await tx.checkout.update({
        where: { id: checkout.id },
        data: {
          recipientName: recipient.name,
          recipientPhone: recipient.phone,
          recipientEmail: recipient.email,
          landmark: recipient.landmark,
          instructions: recipient.instructions,
          destinationLat: destination.lat,
          destinationLng: destination.lng,
          destinationConfirmedAt: now(),
          revision: { increment: 1 },
          state: "EDITING",
          currentQuoteId: null,
        },
      });
      await tx.deliveryQuote.updateMany({
        where: { checkoutId: checkout.id, state: "VALID" },
        data: { state: "SUPERSEDED" },
      });
    }
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "checkout",
      resourceId: checkout.id,
      responseStatus: 200,
    });
  });
  return getCheckoutView(session, checkoutId);
}

export function assertEditable(checkout: Checkout): void {
  if (checkout.state === "PAYMENT_PENDING") {
    throw new DomainError(
      "PAYMENT_UNRESOLVED",
      "A payment for this order is still being checked. Do not pay again.",
    );
  }
  if (checkout.state === "CONVERTED" || checkout.state === "EXPIRED") {
    throw new DomainError("ACTION_NOT_ALLOWED", "This checkout is closed.");
  }
  if (checkout.expiresAt <= now()) {
    throw new DomainError(
      "ACTION_NOT_ALLOWED",
      "This checkout has expired. Return to your cart to start again.",
    );
  }
}
