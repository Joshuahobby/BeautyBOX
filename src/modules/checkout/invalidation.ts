import "server-only";
import type { Tx } from "@/server/db";
import { now } from "@/modules/shared/clock";

/**
 * Any change to a priced input (basket, recipient, pin) increments the editable
 * checkout's revision and voids its quote, so a stale quote can never be paid
 * (T13). Checkouts with an unresolved payment are frozen and are never touched here;
 * callers reject edits for those before calling this.
 */
export async function invalidateEditableCheckout(tx: Tx, cartId: string): Promise<void> {
  const checkouts = await tx.checkout.findMany({
    where: { cartId, state: { in: ["EDITING", "REVIEWED"] } },
    select: { id: true },
  });
  for (const checkout of checkouts) {
    await tx.checkout.update({
      where: { id: checkout.id },
      data: { revision: { increment: 1 }, state: "EDITING", currentQuoteId: null, updatedAt: now() },
    });
    await tx.deliveryQuote.updateMany({
      where: { checkoutId: checkout.id, state: "VALID" },
      data: { state: "SUPERSEDED" },
    });
  }
}

/**
 * The first editing state again: nobody's recipient, place or quote. The revision always moves on, also when
 * nothing was filled in yet, so an edit, a quote or a payment already on its way for the shopper who left is
 * refused as out of date instead of bringing their details back.
 */
export const WITHOUT_PERSONAL_DETAILS = {
  recipientName: null, recipientPhone: null, recipientEmail: null, landmark: null, instructions: null,
  destinationLat: null, destinationLng: null, destinationConfirmedAt: null,
  currentQuoteId: null, state: "EDITING", revision: { increment: 1 },
} as const;

/**
 * Leaving an account (orders/access.ts): this browser's open checkouts lose the personal details, however they
 * were filled in. The bag stays. One whose payment is being checked is not changed, but it is locked too: the
 * payment then either has its order already, which the caller closes next, or finds a new revision. If that
 * payment fails, applyVerifiedFailure takes the details out. Found through every cart of the guest session, one
 * that "Buy now" set aside too, because carts and checkouts have an index for that and guest_session_id has none.
 */
export async function clearOpenCheckouts(tx: Tx, guestSessionId: string): Promise<void> {
  const locked = await tx.$queryRaw<{ id: string; state: string }[]>`
    SELECT id, state FROM commerce.checkouts
     WHERE cart_id IN (SELECT id FROM commerce.carts WHERE guest_session_id = ${guestSessionId}::uuid) AND state IN ('EDITING', 'REVIEWED', 'PAYMENT_PENDING')
     ORDER BY id FOR UPDATE`;
  const ids = locked.filter((checkout) => checkout.state !== "PAYMENT_PENDING").map((checkout) => checkout.id);
  if (ids.length === 0) return;
  await tx.checkout.updateMany({ where: { id: { in: ids } }, data: { ...WITHOUT_PERSONAL_DETAILS, updatedAt: now() } });
  await tx.deliveryQuote.updateMany({ where: { checkoutId: { in: ids }, state: "VALID" }, data: { state: "SUPERSEDED" } });
}
