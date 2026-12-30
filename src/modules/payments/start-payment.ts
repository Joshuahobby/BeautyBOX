import "server-only";
import { randomUUID } from "node:crypto";
import type { DeliveryQuoteLeg } from "@/generated/prisma/client";
import { transaction, type Tx } from "@/server/db";
import { encryptField } from "@/server/crypto";
import { logEvent } from "@/server/log";
import { addSeconds, now } from "@/modules/shared/clock";
import { DomainError, isDomainError } from "@/modules/shared/errors";
import { sumRwf, toRwf } from "@/modules/shared/money";
import { maskPhone, normalizeRwandaMobile } from "@/modules/shared/phone";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { assertBasketPurchasable, evaluateBasket } from "@/modules/cart/basket";
import { assertSaleFlowOpen, kigaliToday, operatingContext, type OperatingContext } from "@/modules/settings/settings";
import { assertMarketplaceRecipientEmail, assertSnapshotRecipientReady, lockOwnCheckout } from "@/modules/checkout/checkout";
import { assertBagAllowed, bagDeliveryWindow, bagOrigins } from "@/modules/delivery/quote";
import { lockAndPlanTakes, reserveTakes } from "@/modules/inventory/stock";
import { enqueueJob } from "@/modules/jobs/outbox";
import { audit, type Actor } from "@/modules/audit/audit";
import { newOrderReference } from "@/modules/orders/reference";
import { writeRevisionSlices } from "@/modules/orders/vendor-orders";
import { shopsNotTakingOrders } from "@/modules/orders/stopped-shops";
import { claimAtCheckout, endRequestAndAlerts } from "@/modules/customers/claims";
import type { CustomerContext } from "@/modules/customers/identity";
import type { GuestSession } from "@/modules/session/guest-session";
import type { PaymentMethodCode } from "@/adapters/payments/types";
import { enabledPaymentMethods } from "./methods";
import { paymentProviderCode } from "./provider";

// Start-payment transaction (handoff Data-and-State-Model "Start-payment
// transaction"). Everything that must be true before money is requested is checked
// and frozen in ONE database transaction; the provider is called afterwards, outside
// any lock, by the durable outbox job created here.
//
// Lock order used across the payment code: checkout -> cart -> order -> vendor_orders ->
// customer_profile -> order_claims (only while accounts are on, or for an order that was closed
// here) -> attempt -> reservation -> lots (ascending id) -> receipt -> push_enrollments ->
// operations (these two only when somebody else than before pays the order) -> sellers (shared, only
// for a bag with a marketplace shop's goods). Keeping one order avoids deadlocks; shared/locks.ts has
// the whole list.
//
// Phase 2 M3b-1 (DR-184): a quote taken while the marketplace is open has one delivery leg per
// seller of the bag. Such a quote is paid only while the marketplace is still open and every
// leg's dispatch point is exactly as it was quoted; the order then keeps the fee parts, the
// delivery window and the primary seller, and each slice keeps its own leg fee. A quote without
// legs is a Phase 1 quote and is handled as before.

export type PayRequest = {
  expectedRevision: number;
  quoteId: string;
  acceptedTotalRwf: number;
  method: PaymentMethodCode;
  payerPhone: string;
};

export const PAYMENT_INITIATE_KEY = (depositId: string) => `deposit-initiate:${depositId}`;
export const PAYMENT_CHECK_KEY = (depositId: string) => `deposit-check:${depositId}`;
export const RESERVATION_EXPIRY_KEY = (reservationId: string) => `reservation-expiry:${reservationId}`;

export async function startPayment(
  session: GuestSession,
  checkoutId: string,
  body: PayRequest,
  idempotencyKey: string,
  requestId: string | null,
  staffIntent?: { actor: Actor; orderId: string; expectedVersion: number; leftByShopper: boolean } | { actor: Actor; newOrder: true },
  /** Who is signed in. Asked only while shopper accounts are on, so checkout costs nothing more while they are off. */
  signedInCustomer?: () => Promise<CustomerContext | null>,
): Promise<{ attemptId: string; replayed: boolean }> {
  const payer = normalizeRwandaMobile(body.payerPhone);
  if (!payer.ok) {
    throw new DomainError("VALIDATION_ERROR", "Enter the mobile money number that will approve this payment.", {
      fieldErrors: [{ field: "payerPhone", message: "Enter the mobile money number that will approve this payment." }],
    });
  }
  // Provider/config reads happen outside the transaction (no HTTP while holding locks);
  // the gates themselves are applied after the idempotency claim, so an identical retry
  // of an accepted intent always replays it even if checkout was paused in between.
  const methods = await enabledPaymentMethods();
  const ctx = await operatingContext();
  // Null while accounts are off and for a payment staff ask for: those leave the order's claim alone.
  const saveFor = signedInCustomer && !staffIntent && ctx.settings.shopperAccountsEnabled
    ? { customer: await customerOrGuest(signedInCustomer, requestId) }
    : null;

  return transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:start-payment:${checkoutId}`,
      key: idempotencyKey,
      requestHash: requestHash("startPayment", { checkoutId, ...body, payerPhone: payer.e164, ...(staffIntent ? { staffId: staffIntent.actor.id, ...("newOrder" in staffIntent ? { newOrder: true } : { orderId: staffIntent.orderId, orderVersion: staffIntent.expectedVersion }) } : {}) }),
    });
    if (claim.kind === "REPLAY") return { attemptId: claim.resourceId, replayed: true };

    assertSaleFlowOpen(ctx);
    if (methods.temporarilyUnavailable && methods.methods.length === 0) {
      throw new DomainError("PROVIDER_UNAVAILABLE", "Mobile money payment is temporarily unavailable. Your basket is saved.");
    }
    if (!methods.methods.includes(body.method)) {
      throw new DomainError("VALIDATION_ERROR", "Choose an available mobile money network.", {
        fieldErrors: [{ field: "method", message: "Choose an available mobile money network." }],
      });
    }

    // 1. Checkout: one unresolved attempt per checkout, current revision only.
    const checkout = await lockOwnCheckout(tx, session, checkoutId);
    if (checkout.state === "PAYMENT_PENDING") {
      throw new DomainError("PAYMENT_UNRESOLVED", "A payment for this order is still being checked. Do not pay again.");
    }
    if (checkout.state === "CONVERTED") throw new DomainError("ACTION_NOT_ALLOWED", "This order is already paid.");
    if (checkout.state === "EXPIRED" || checkout.expiresAt <= now()) {
      throw new DomainError("ACTION_NOT_ALLOWED", "This checkout has expired. Return to your cart to start again.");
    }
    if (checkout.revision !== body.expectedRevision) {
      throw new DomainError("VERSION_CONFLICT", "Your checkout changed in another window. We've reloaded the latest details.");
    }

    if (staffIntent) {
      const rows = await tx.$queryRaw<{ id: string; version: number; archived_at: Date | null }[]>`SELECT id, version, archived_at FROM commerce.orders WHERE checkout_id = ${checkout.id}::uuid FOR UPDATE`;
      const existing = rows[0];
      if ("newOrder" in staffIntent) {
        if (existing) throw new DomainError("ACTION_NOT_ALLOWED", "This draft already has an order. Open that order to request another payment.");
      } else {
        if (!existing || existing.id !== staffIntent.orderId || existing.archived_at) throw new DomainError("ACTION_NOT_ALLOWED", "This order is unavailable for payment.");
        if (staffIntent.leftByShopper) throw leftByShopper();
        if (existing.version !== staffIntent.expectedVersion) throw new DomainError("VERSION_CONFLICT", "This order changed. Reload before requesting payment.");
      }
    }

    // 2. Quote: the current, unexpired quote for this exact revision, origin and tariff.
    const quote = checkout.currentQuoteId ? await tx.deliveryQuote.findUnique({ where: { id: checkout.currentQuoteId } }) : null;
    if (!quote || quote.id !== body.quoteId || quote.checkoutRevision !== checkout.revision || quote.state !== "VALID") {
      throw new DomainError("QUOTE_INVALID", "Your delivery charge needs updating. Review the new total before paying.");
    }
    if (quote.validUntil <= now()) {
      throw new DomainError("QUOTE_EXPIRED", "Delivery fee needs updating. Recalculate before paying.");
    }
    if (quote.tariffId !== ctx.tariff.id || quote.tariffVersion !== ctx.tariff.version || quote.originLocationId !== ctx.location.id || quote.originVersion !== ctx.location.version) {
      throw quoteChanged();
    }
    // A multi-origin quote: still sellable only with the marketplace open, and every leg's dispatch point unchanged.
    const legs = await tx.deliveryQuoteLeg.findMany({ where: { quoteId: quote.id } });
    if (legs.length > 0) {
      if (!ctx.settings.marketplaceEnabled) throw quoteChanged();
      await assertLegOriginsCurrent(tx, ctx, legs);
    }

    // 3. Basket: lock the cart, revalidate prices/publication/stock; must match the quote.
    await tx.$queryRaw`SELECT id FROM commerce.carts WHERE id = ${checkout.cartId}::uuid FOR UPDATE`;
    const scope = { locationId: ctx.location.id, todayKigali: kigaliToday(now()) };
    const basket = await evaluateBasket(tx, checkout.cartId, scope);
    assertBasketPurchasable(basket);
    if (basket.fingerprint !== quote.basketFingerprint) {
      throw new DomainError("QUOTE_INVALID", "Your basket changed. Review the new total before paying.");
    }
    const marketplace = await marketplaceBag(tx, { ctx, checkout, legs, basket });

    // 4. Server-derived money. The client's figure only confirms what was reviewed.
    const productsRwf = basket.subtotalRwf;
    const deliveryRwf = toRwf(quote.amountRwf);
    const totalRwf = sumRwf([productsRwf, deliveryRwf]);
    if (body.acceptedTotalRwf !== totalRwf) {
      throw new DomainError("QUOTE_INVALID", "Your total changed. Review the new total before paying.");
    }

    // 5. Order with a fresh immutable snapshot for this payment intent.
    const { order, nextPayer } = await upsertOrderSnapshot(tx, {
      session,
      checkout,
      quote,
      ctx,
      basket,
      productsRwf,
      deliveryRwf,
      totalRwf,
      marketplace,
      saveFor,
      payingHere: !staffIntent,
      requestId,
    });

    // 6. One attempt with a fresh provider deposit id, persisted before any provider call.
    const at = now();
    const depositId = randomUUID();
    const attempt = await tx.paymentAttempt.create({
      data: {
        orderId: order.id,
        provider: paymentProviderCode(),
        providerDepositId: depositId,
        orderSnapshotRevision: order.snapshotRevision,
        amountRwf: BigInt(totalRwf),
        method: body.method,
        payerPhoneEncrypted: encryptField(payer.e164),
        payerPhoneMasked: maskPhone(payer.e164),
        state: "CREATED",
        nextCheckAt: addSeconds(at, 5),
        createdAt: at,
      },
    });

    // 7. All-or-nothing stock reservation against sellable lots.
    const reservation = await tx.reservation.create({
      data: {
        checkoutId: checkout.id,
        orderId: order.id,
        paymentAttemptId: attempt.id,
        expiresAt: addSeconds(at, ctx.settings.reservationTtlSeconds),
        createdAt: at,
      },
    });
    const lines = await tx.orderLine.findMany({ where: { orderId: order.id, snapshotRevision: order.snapshotRevision } });
    const takes = await lockAndPlanTakes(
      tx,
      lines.map((l) => ({ orderLineId: l.id, variantId: l.variantId, quantity: l.quantity })),
      scope,
    );
    if (!takes) {
      throw new DomainError("STOCK_CHANGED", "The available quantity changed. Review your basket to continue.");
    }
    const actor: Actor = staffIntent?.actor ?? { type: "CUSTOMER", id: null };
    await reserveTakes(tx, { takes, reservationId: reservation.id, orderId: order.id, actor });

    // 8. Durable intents: initiate the deposit, keep checking it, expire the reservation.
    await enqueueJob(tx, { type: "PAYMENT_INITIATE", uniqueIntentKey: PAYMENT_INITIATE_KEY(depositId), entityId: attempt.id, dueAt: at });
    await enqueueJob(tx, { type: "PAYMENT_CHECK", uniqueIntentKey: PAYMENT_CHECK_KEY(depositId), entityId: attempt.id, dueAt: addSeconds(at, 5) });
    await enqueueJob(tx, {
      type: "RESERVATION_EXPIRY",
      uniqueIntentKey: RESERVATION_EXPIRY_KEY(reservation.id),
      entityId: reservation.id,
      dueAt: reservation.expiresAt,
    });

    // 9. Freeze: the quote is used, the checkout cannot change while payment is pending.
    await tx.deliveryQuote.update({ where: { id: quote.id }, data: { state: "USED", usedAt: at } });
    await tx.checkout.update({ where: { id: checkout.id }, data: { state: "PAYMENT_PENDING" } });
    await tx.order.update({ where: { id: order.id }, data: { paymentState: "PENDING", version: { increment: 1 } } });
    // Late, after the lots: alert enrolments and operations come at the end of the lock order.
    if (nextPayer) await endRequestAndAlerts(tx, order.id, "PAID_BY_SOMEBODY_ELSE", saveFor?.customer?.customerId ?? null, requestId);

    // 10. The shops, last (DR-011, DR-219). The basket check above read them without a lock, so a shop
    // closed, suspended or paused a moment ago could still slip through it. Each shop of the bag is now
    // held as it is until this commits, and read again: one that no longer takes orders refuses the
    // payment before any money is asked for, as a basket whose stock changed is refused. Whoever changes
    // the shop waits for this payment and then sees it, or this payment sees the change.
    if (marketplace) await assertShopsTakeOrders(tx, order.id, order.snapshotRevision);

    await audit(tx, {
      actor,
      entityType: "order",
      entityId: order.id,
      action: "PAYMENT_STARTED",
      after: { attemptId: attempt.id, amountRwf: totalRwf, method: body.method, snapshotRevision: order.snapshotRevision },
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "payment_attempt", resourceId: attempt.id, responseStatus: 202 });
    return { attemptId: attempt.id, replayed: false };
  });
}

/** Refuses the payment when a marketplace shop of this revision of the order no longer takes new orders (step 10). */
async function assertShopsTakeOrders(tx: Tx, orderId: string, snapshotRevision: number): Promise<void> {
  const slices = await tx.vendorOrder.findMany({
    where: { orderId, snapshotRevision, supersededAt: null, sellerType: "THIRD_PARTY" },
    select: { sellerId: true },
  });
  const stopped = await shopsNotTakingOrders(tx, slices.map((slice) => slice.sellerId));
  if (stopped.length > 0) throw new DomainError("STOCK_CHANGED", "The available quantity changed. Review your basket to continue.");
}

/** An account is optional at checkout, so a failed lookup never stops a payment: it goes on as a guest's. */
async function customerOrGuest(signedInCustomer: () => Promise<CustomerContext | null>, requestId: string | null): Promise<CustomerContext | null> {
  try {
    return await signedInCustomer();
  } catch (error) {
    logEvent("warn", "checkout_account_lookup_failed", { requestId, code: isDomainError(error) ? error.code : "UNEXPECTED" });
    return null;
  }
}

/**
 * Staff read this on the order page, and as the answer to "Get a new quote" from a page opened before the
 * sign-out. "Request payment" from such a page gets VERSION_CONFLICT instead: the sign-out moved the checkout on.
 */
export const CUSTOMER_SIGNED_OUT =
  "The customer signed out on the device where this order was placed, so payment can no longer be requested here. Create a new checkout instead.";

/**
 * The shopper left their account in the browser that placed the order (orders/access.ts). Its checkout is the
 * next person's now, so staff may not put their details or their total on this order.
 */
export const leftByShopper = () =>
  new DomainError("ACTION_NOT_ALLOWED", CUSTOMER_SIGNED_OUT);

const quoteChanged = () => new DomainError("QUOTE_INVALID", "Your delivery charge changed. Review the new total before paying.");

/** What a multi-origin quote adds to the order snapshot. Null for a Phase 1 (single-origin) quote. */
type MarketplaceSnapshot = {
  legs: DeliveryQuoteLeg[];
  primarySellerId: string;
  estimatedDeliveryWindow: string | null;
};

/**
 * Every leg's dispatch point must still be what was quoted: the same seller's, the same version,
 * active, and for a marketplace shop still approved. BeautyBOX's own leg must be the active
 * location at its current version. Anything else means the fee or the pickup changed.
 */
async function assertLegOriginsCurrent(tx: Tx, ctx: OperatingContext, legs: readonly DeliveryQuoteLeg[]): Promise<void> {
  const locations = await tx.dispatchLocation.findMany({
    where: { id: { in: legs.map((leg) => leg.originLocationId) } },
    select: { id: true, sellerId: true, version: true, isActive: true, approvalState: true, seller: { select: { type: true } } },
  });
  for (const leg of legs) {
    const location = locations.find((candidate) => candidate.id === leg.originLocationId);
    const current =
      location !== undefined &&
      location.sellerId === leg.sellerId &&
      location.version === leg.originVersion &&
      location.isActive &&
      (location.seller.type === "THIRD_PARTY"
        ? location.approvalState === "APPROVED"
        : location.id === ctx.location.id && location.version === ctx.location.version);
    if (!current) throw quoteChanged();
  }
}

/**
 * The leg the delivery fee is charged for, chosen as planMultiOriginDelivery chose it when the
 * quote was made: the farthest leg, then the lower seller id. A quote from a routing provider whose
 * terms do not let the distance be stored (Google) has legs without one; there the leg with the
 * highest band fee stands in for the farthest (a longer leg never costs less), then the lower
 * seller id.
 */
function primaryLeg(legs: readonly DeliveryQuoteLeg[]): DeliveryQuoteLeg {
  const bySellerId = (a: DeliveryQuoteLeg, b: DeliveryQuoteLeg) => (a.sellerId < b.sellerId ? -1 : a.sellerId > b.sellerId ? 1 : 0);
  const distancesKept = legs.every((leg) => leg.distanceMetres !== null);
  return [...legs].sort((a, b) =>
    distancesKept
      ? b.distanceMetres! - a.distanceMetres! || bySellerId(a, b)
      : (a.legBandFeeRwf === b.legBandFeeRwf ? 0 : a.legBandFeeRwf > b.legBandFeeRwf ? -1 : 1) || bySellerId(a, b),
  )[0]!;
}

/**
 * The marketplace checks on the revalidated basket (step 3).
 *
 * A quote with legs: the basket's sellers and their dispatch points must be exactly the legs',
 * the bag limits must still hold under the current settings, and a bag with a marketplace shop's
 * goods needs the recipient's e-mail (DR-175). Returns what the order snapshot keeps.
 *
 * A quote without legs is a Phase 1 quote: with the marketplace open it may still pay for
 * BeautyBOX's own goods (for example a staff-set delivery fee), never for a shop's.
 */
async function marketplaceBag(
  tx: Tx,
  input: {
    ctx: OperatingContext;
    checkout: { recipientEmail: string | null };
    legs: DeliveryQuoteLeg[];
    basket: Awaited<ReturnType<typeof evaluateBasket>>;
  },
): Promise<MarketplaceSnapshot | null> {
  const { ctx, legs, basket } = input;
  const productIds = basket.lines.map((line) => line.productId);
  if (legs.length === 0) {
    if (ctx.settings.marketplaceEnabled) {
      const otherSellers = await tx.product.count({ where: { id: { in: productIds }, sellerId: { not: ctx.location.sellerId } } });
      if (otherSellers > 0) throw quoteChanged();
    }
    return null;
  }
  let origins: Awaited<ReturnType<typeof bagOrigins>>;
  try {
    origins = await bagOrigins(tx, ctx, productIds);
    assertBagAllowed(ctx.settings, origins, basket.lines);
  } catch (error) {
    // A limit or a shop changed since the quote: the shopper reviews a new quote, which explains why.
    if (isDomainError(error)) throw quoteChanged();
    throw error;
  }
  const asQuoted =
    origins.length === legs.length &&
    origins.every((origin) => legs.some((leg) => leg.sellerId === origin.sellerId && leg.originLocationId === origin.location.id));
  if (!asQuoted) throw quoteChanged();
  if (origins.some((origin) => origin.sellerType === "THIRD_PARTY")) assertMarketplaceRecipientEmail(input.checkout);
  return {
    legs,
    primarySellerId: primaryLeg(legs).sellerId,
    // Evaluated again now: the cutoff may have passed since the quote.
    estimatedDeliveryWindow: bagDeliveryWindow(ctx.settings, origins, now()).label,
  };
}

async function upsertOrderSnapshot(
  tx: Tx,
  input: {
    session: GuestSession;
    checkout: Awaited<ReturnType<typeof lockOwnCheckout>>;
    quote: NonNullable<Awaited<ReturnType<Tx["deliveryQuote"]["findUnique"]>>>;
    ctx: Awaited<ReturnType<typeof operatingContext>>;
    basket: Awaited<ReturnType<typeof evaluateBasket>>;
    productsRwf: number;
    deliveryRwf: number;
    totalRwf: number;
    marketplace: MarketplaceSnapshot | null;
    saveFor: { customer: CustomerContext | null } | null;
    /** The shopper pays in the browser that holds the checkout; false when staff ask for the payment. */
    payingHere: boolean;
    requestId: string | null;
  },
) {
  const { checkout, quote, ctx, basket, marketplace } = input;
  assertSnapshotRecipientReady(checkout);
  const existingRows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM commerce.orders WHERE checkout_id = ${checkout.id}::uuid FOR UPDATE`;
  // After assertSnapshotRecipientReady, recipientName, recipientPhone, destinationLat, destinationLng are guaranteed non-null.
  // recipientEmail may be null (DR-100: optional).
  const snapshot = {
    recipientName: checkout.recipientName!,
    recipientPhone: checkout.recipientPhone!,
    recipientEmail: checkout.recipientEmail,
    landmark: checkout.landmark,
    instructions: checkout.instructions,
    destinationLat: checkout.destinationLat!,
    destinationLng: checkout.destinationLng!,
    originLocationId: ctx.location.id,
    originVersion: ctx.location.version,
    originLabel: ctx.location.label,
    originLat: ctx.location.lat,
    originLng: ctx.location.lng,
    deliveryQuoteId: quote.id,
    tariffVersion: quote.tariffVersion,
    distanceMetres: quote.distanceMetres,
    productsRwf: BigInt(input.productsRwf),
    deliveryRwf: BigInt(input.deliveryRwf),
    totalRwf: BigInt(input.totalRwf),
  };
  const existing = existingRows.length === 0 ? null : await tx.order.findUniqueOrThrow({ where: { id: existingRows[0]!.id } });
  // Staff set this order's delivery fee (OVERRIDE_DELIVERY_FEE) and this is still the quote that
  // carries it: the order stays marked as overridden. Any other quote is a fresh one, priced by the
  // tariff again, so the mark is cleared.
  const overridden = existing !== null && existing.isDeliveryOverridden && existing.deliveryQuoteId === quote.id;
  // M3b-1: the fee parts exactly as quoted (0 for an absorbed extra-stop fee), the delivery window
  // and the seller whose leg the fee is charged for. A staff-set fee is one whole fee: it is the
  // primary part and there is no extra-stop part or rate. orders.effective_delivery_rwf follows
  // delivery_rwf through its trigger. A Phase 1 quote leaves all of these as they are.
  const firstPartyOnly = {
    primarySellerId: ctx.location.sellerId,
    primaryDeliveryRwf: null,
    extraStopDeliveryRwf: null,
    extraStopRateRwfSnapshot: null,
    estimatedDeliveryWindow: null,
  };
  const deliveryParts = marketplace
    ? {
        primarySellerId: marketplace.primarySellerId,
        primaryDeliveryRwf: overridden ? quote.amountRwf : quote.primaryBandFeeRwf,
        extraStopDeliveryRwf: overridden ? 0n : quote.extraStopFeeRwf,
        extraStopRateRwfSnapshot: overridden ? 0n : quote.extraStopRateRwf,
        estimatedDeliveryWindow: marketplace.estimatedDeliveryWindow,
      }
    : null;
  const dataOrigin = basket.lines.length > 0 ? await basketDataOrigin(tx, basket.lines.map((l) => l.productId)) : "SYNTHETIC_DEMO";

  let order;
  // Closed here when somebody left their account (endSavedOrderAccess): whoever pays now may follow the order.
  // A support reissue is never undone: it needs a verified payment, refused below.
  const reopened = input.payingHere && existing !== null && existing.guestAccessRevokedAt !== null;
  if (existing === null) {
    order = await tx.order.create({
      data: {
        reference: newOrderReference(),
        sellerId: ctx.location.sellerId,
        primarySellerId: ctx.location.sellerId,
        checkoutId: checkout.id,
        guestSessionId: input.session.id,
        snapshotRevision: 1,
        dataOrigin,
        ...snapshot,
        ...deliveryParts,
      },
    });
  } else {
    // Only an unpaid order whose previous attempts all failed verifiably may take a new intent.
    if (existing.state !== "AWAITING_PAYMENT") {
      throw new DomainError("ACTION_NOT_ALLOWED", "This order can no longer be paid.");
    }
    const unresolved = await tx.paymentAttempt.count({ where: { orderId: existing.id, state: { in: ["CREATED", "PENDING"] } } });
    const receipts = await tx.paymentReceipt.count({ where: { orderId: existing.id } });
    if (unresolved > 0) throw new DomainError("PAYMENT_UNRESOLVED", "A payment for this order is still being checked. Do not pay again.");
    if (receipts > 0) throw new DomainError("ACTION_NOT_ALLOWED", "This order already has a payment. Contact support.");
    // A new revision replaces an earlier multi-origin revision's parts, also when it is a Phase 1 quote.
    const parts = deliveryParts ?? (existing.primaryDeliveryRwf !== null ? firstPartyOnly : {});
    order = await tx.order.update({
      where: { id: existing.id },
      data: { ...snapshot, ...parts, ...(reopened ? { guestAccessRevokedAt: null } : {}), isDeliveryOverridden: overridden, dataOrigin, snapshotRevision: { increment: 1 }, version: { increment: 1 } },
    });
  }

  for (const line of basket.lines) {
    await tx.orderLine.create({
      data: {
        orderId: order.id,
        snapshotRevision: order.snapshotRevision,
        variantId: line.variantId,
        sku: line.sku,
        title: line.title,
        attributes: line.attributes,
        unitPriceRwf: BigInt(line.unitPriceRwf),
        quantity: line.quantity,
        bundleSavingRwf: BigInt(line.bundleSavingRwf),
        lineTotalRwf: BigInt(line.lineTotalRwf),
      },
    });
  }
  // Phase 2 M2a: this revision's Vendor Order slices; earlier revisions' slices are superseded.
  await writeRevisionSlices(tx, {
    orderId: order.id,
    orderReference: order.reference,
    snapshotRevision: order.snapshotRevision,
    orderSellerId: ctx.location.sellerId,
    ...(marketplace
      ? { allowMultiSeller: true, legDeliveryRwf: new Map(marketplace.legs.map((leg) => [leg.sellerId, leg.legBandFeeRwf])) }
      : {}),
  });
  // Phase 2 M4a (DR-200): an order placed while signed in is saved to that account, and a retry
  // by somebody else ends the first account's claim. Never a reason to refuse payment. An order that was closed
  // here loses an earlier claim also while accounts are off: it would show the payer's details once they are on.
  const claimOf = input.saveFor || reopened ? await claimAtCheckout(tx, order.id, input.saveFor?.customer ?? null, input.requestId) : "NOBODY";
  // Somebody else than before pays: an earlier claim ended, or the order was closed here and is not the payer's own.
  return { order, nextPayer: claimOf === "SOMEBODY_ELSE" || (reopened && claimOf !== "PAYER") };
}

async function basketDataOrigin(tx: Tx, productIds: string[]) {
  const products = await tx.product.findMany({ where: { id: { in: productIds } }, select: { dataOrigin: true } });
  return products.every((p) => p.dataOrigin === "VERIFIED") ? ("VERIFIED" as const) : ("SYNTHETIC_DEMO" as const);
}
