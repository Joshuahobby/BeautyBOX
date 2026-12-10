import "server-only";
import { db, transaction } from "@/server/db";
import { hashToken, newOpaqueToken, sha256Hex } from "@/server/crypto";
import { now, addSeconds } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash, validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { getCartView, setCartLine } from "@/modules/cart/cart";
import { createOrReuseCheckout, updateCheckout, type RecipientInput, type PointInput } from "@/modules/checkout/checkout";
import { requestQuote } from "@/modules/delivery/quote";
import { GUEST_SESSION_TTL_SECONDS } from "@/modules/session/guest-session";
import { audit } from "@/modules/audit/audit";

export type StaffDraftInput = { lines: { variantId: string; quantity: number }[]; recipient: RecipientInput; destination: PointInput; destinationConfirmed: "CUSTOMER_CONFIRMED" };
const scopeFor = (staffId: string) => `staff:${staffId}:manual-checkout`;
const stepKey = (key: string, step: string) => `staff-draft-${sha256Hex(`${key}:${step}`)}`;

/** Prepare a separate checkout without sending a payment prompt. A retry resumes the same draft. */
export async function prepareStaffCheckout(staff: StaffIdentity, input: StaffDraftInput, key: string, requestId: string | null) {
  if (!can(staff.role, "orders.payment")) throw new DomainError("FORBIDDEN", "Your role does not allow payment requests.");
  validateIdempotencyKey(key);
  if (input.lines.length < 1 || input.lines.length > 20 || new Set(input.lines.map((line) => line.variantId)).size !== input.lines.length) throw new DomainError("VALIDATION_ERROR", "Choose between 1 and 20 distinct product options.");
  const sessionId = await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, { scope: scopeFor(staff.staffId), key, requestHash: requestHash("staffManualCheckout", input) });
    if (claim.kind === "REPLAY") return claim.resourceId;
    const at = now();
    const expiresAt = addSeconds(at, GUEST_SESSION_TTL_SECONDS);
    const session = await tx.guestSession.create({ data: { tokenHash: hashToken(newOpaqueToken()), expiresAt, createdAt: at, lastSeenAt: at } });
    await tx.cart.create({ data: { guestSessionId: session.id, expiresAt } });
    await audit(tx, { actor: { type: "STAFF", id: staff.staffId }, entityType: "manual_checkout", entityId: session.id, action: "STAFF_CHECKOUT_STARTED", requestId });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "guest_session", resourceId: session.id, responseStatus: 201 });
    return session.id;
  });
  const sessionRecord = await db().guestSession.findUniqueOrThrow({ where: { id: sessionId } });
  if (sessionRecord.expiresAt <= now()) throw new DomainError("ACTION_NOT_ALLOWED", "This draft has expired. Start a new order.");
  const session = { id: sessionRecord.id, expiresAt: sessionRecord.expiresAt };
  for (let i = 0; i < input.lines.length; i++) {
    const line = input.lines[i]!;
    await setCartLine(session, { ...line, expectedVersion: i + 1 }, stepKey(key, `line-${i}`));
  }
  const cart = await getCartView(session);
  const checkout = await createOrReuseCheckout(session, { cartId: cart.id, expectedCartVersion: input.lines.length + 1 }, stepKey(key, "checkout"));
  const updated = await updateCheckout(session, checkout.id, { expectedRevision: 1, recipient: input.recipient, destination: input.destination, destinationConfirmed: input.destinationConfirmed }, stepKey(key, "recipient"));
  const quote = await requestQuote(session, checkout.id, { expectedRevision: updated.revision }, stepKey(key, "quote"));
  return { checkoutId: checkout.id, revision: updated.revision, quoteId: quote.id, totalRwf: cart.subtotalRwf + quote.amountRwf };
}

/** Resolve only the creating staff member's draft; the opaque guest token is never exposed. */
export async function requestStaffDraftPayment(staff: StaffIdentity, draftKey: string, checkoutId: string, body: import("@/modules/payments/start-payment").PayRequest, paymentKey: string, requestId: string | null) {
  if (!can(staff.role, "orders.payment")) throw new DomainError("FORBIDDEN", "Your role does not allow payment requests.");
  validateIdempotencyKey(draftKey);
  validateIdempotencyKey(paymentKey);
  const record = await db().idempotencyRecord.findUnique({ where: { scope_keyHash: { scope: scopeFor(staff.staffId), keyHash: sha256Hex(draftKey) } } });
  if (!record?.resourceId || record.resourceType !== "guest_session") throw new DomainError("NOT_FOUND", "This order draft is unavailable.");
  const session = await db().guestSession.findUnique({ where: { id: record.resourceId } });
  if (!session || session.expiresAt <= now()) throw new DomainError("ACTION_NOT_ALLOWED", "This draft has expired. Start a new order.");
  const checkout = await db().checkout.findFirst({ where: { id: checkoutId, guestSessionId: session.id } });
  if (!checkout) throw new DomainError("NOT_FOUND", "This order draft is unavailable.");
  const { startPayment } = await import("@/modules/payments/start-payment");
  return startPayment({ id: session.id, expiresAt: session.expiresAt }, checkout.id, body, paymentKey, requestId, { actor: { type: "STAFF", id: staff.staffId }, newOrder: true });
}
