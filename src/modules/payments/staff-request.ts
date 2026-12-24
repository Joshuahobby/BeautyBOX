import "server-only";
import { db, transaction } from "@/server/db";
import { sha256Hex } from "@/server/crypto";
import { now } from "@/modules/shared/clock";
import { sumRwf, toRwf } from "@/modules/shared/money";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { DomainError, notFound } from "@/modules/shared/errors";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash, validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { evaluateBasket } from "@/modules/cart/basket";
import { kigaliToday, operatingContext } from "@/modules/settings/settings";
import { requestQuote } from "@/modules/delivery/quote";
import { audit } from "@/modules/audit/audit";
import { leftByShopper, startPayment, type PayRequest } from "./start-payment";

/** Staff ask the customer's mobile-money account to approve; this never records payment as paid. */
export async function requestStaffPayment(staff: StaffIdentity, orderId: string, expectedVersion: number, body: PayRequest, key: string, requestId: string | null) {
  if (!can(staff.role, "orders.payment")) throw new DomainError("FORBIDDEN", "Your role does not allow payment requests.");
  const order = await db().order.findUnique({ where: { id: orderId }, include: { guestSession: true } });
  if (!order) throw notFound();
  if (order.guestSession.expiresAt <= now()) throw new DomainError("ACTION_NOT_ALLOWED", "This checkout has expired. Create a new checkout before requesting payment.");
  return startPayment({ id: order.guestSessionId, expiresAt: order.guestSession.expiresAt }, order.checkoutId, body, key, requestId, {
    actor: { type: "STAFF", id: staff.staffId }, orderId, expectedVersion,
    // A sign-out after this read moves the checkout's revision on, which startPayment then refuses.
    leftByShopper: order.guestAccessRevokedAt !== null,
  });
}

/**
 * Whether staff can prompt this order now, and with which reviewed figures.
 * READY: a valid quote for the current checkout revision and basket; the total is the
 * cart's current subtotal plus that quote, exactly what startPayment will charge.
 * NEEDS_QUOTE: the order is unpaid and its checkout is editable, but the quote is missing,
 * expired, for an older revision or for a basket that has since changed (for example after
 * a verified payment failure, which clears the quote). CUSTOMER_SIGNED_OUT: the order is
 * unpaid, but the shopper left their account in the browser that placed it, so its checkout is no longer
 * theirs. UNAVAILABLE: no prompt is possible.
 */
export type StaffPaymentReadiness =
  | { kind: "READY"; expectedRevision: number; quoteId: string; totalRwf: number }
  | { kind: "NEEDS_QUOTE" }
  | { kind: "CUSTOMER_SIGNED_OUT" }
  | { kind: "UNAVAILABLE" };

async function loadPayable(orderId: string) {
  return db().order.findUnique({
    where: { id: orderId },
    include: {
      checkout: true,
      guestSession: true,
      attempts: { where: { state: { in: ["CREATED", "PENDING"] } }, select: { id: true } },
      receipts: { select: { id: true }, take: 1 },
    },
  });
}
type Payable = NonNullable<Awaited<ReturnType<typeof loadPayable>>>;
/** A quote can be (re)calculated only while the checkout is editable, never while a payment is pending. */
const editable = (state: Payable["checkout"]["state"]) => state === "EDITING" || state === "REVIEWED";

function payableNow(order: Payable, at: Date) {
  return order.state === "AWAITING_PAYMENT" && !order.archivedAt && order.attempts.length === 0 && order.receipts.length === 0 && order.guestSession.expiresAt > at && order.checkout.expiresAt > at;
}

export async function staffPaymentReadiness(orderId: string): Promise<StaffPaymentReadiness> {
  const order = await loadPayable(orderId);
  const at = now();
  if (!order || !payableNow(order, at)) return { kind: "UNAVAILABLE" };
  if (order.guestAccessRevokedAt) return { kind: "CUSTOMER_SIGNED_OUT" };
  const { checkout } = order;
  if (!editable(checkout.state)) return { kind: "UNAVAILABLE" };
  const quote = checkout.currentQuoteId ? await db().deliveryQuote.findUnique({ where: { id: checkout.currentQuoteId } }) : null;
  if (!quote || quote.state !== "VALID" || quote.validUntil <= at || quote.checkoutRevision !== checkout.revision) return { kind: "NEEDS_QUOTE" };
  const ctx = await operatingContext();
  const basket = await evaluateBasket(db(), checkout.cartId, { locationId: ctx.location.id, todayKigali: kigaliToday(at) });
  if (basket.fingerprint !== quote.basketFingerprint) return { kind: "NEEDS_QUOTE" };
  return { kind: "READY", expectedRevision: checkout.revision, quoteId: quote.id, totalRwf: sumRwf([basket.subtotalRwf, toRwf(quote.amountRwf)]) };
}

/**
 * Recalculate delivery for an unpaid order's saved pin and basket so staff can prompt again.
 * A staff-created order has no customer browser to re-review in, so without this a single
 * declined or missed prompt would leave it unpayable. Contacts nobody and charges nothing.
 * Version-checked and idempotent: a retry with the same key returns the same quote.
 */
export async function requoteStaffOrder(staff: StaffIdentity, orderId: string, expectedVersion: number, key: string, requestId: string | null) {
  if (!can(staff.role, "orders.payment")) throw new DomainError("FORBIDDEN", "Your role does not allow payment requests.");
  validateIdempotencyKey(key);
  const order = await loadPayable(orderId);
  if (!order) throw notFound();
  if (order.version !== expectedVersion) throw new DomainError("VERSION_CONFLICT", "This order changed. Reload before getting a new quote.");
  if (order.guestAccessRevokedAt) throw leftByShopper();
  if (!payableNow(order, now()) || !editable(order.checkout.state)) throw new DomainError("ACTION_NOT_ALLOWED", "This order cannot be quoted for payment now.");
  const session = { id: order.guestSessionId, expiresAt: order.guestSession.expiresAt };
  const quoteKey = `staff-requote-${sha256Hex(`${staff.staffId}:${orderId}:${key}`)}`;
  const quote = await requestQuote(session, order.checkoutId, { expectedRevision: order.checkout.revision }, quoteKey);
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, { scope: `staff:${staff.staffId}:requote:${orderId}`, key, requestHash: requestHash("staffRequote", { orderId, expectedVersion }) });
    if (claim.kind === "REPLAY") return;
    await audit(tx, { actor: { type: "STAFF", id: staff.staffId }, entityType: "order", entityId: orderId, action: "ORDER_REQUOTED", after: { quoteId: quote.id, deliveryRwf: quote.amountRwf, checkoutRevision: quote.checkoutRevision }, requestId });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "delivery_quote", resourceId: quote.id, responseStatus: 200 });
  });
  const readiness = await staffPaymentReadiness(orderId);
  if (readiness.kind !== "READY") throw new DomainError("QUOTE_INVALID", "The basket changed while quoting. Get a new quote again.");
  return { ...readiness, deliveryRwf: quote.amountRwf, validUntil: quote.validUntil };
}
