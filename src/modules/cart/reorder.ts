import "server-only";
import { randomUUID } from "node:crypto";
import { offerUnitPrice } from "@/lib/offer-price";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { orderAccess, type OrderViewer } from "@/modules/orders/access";
import type { GuestSession } from "@/modules/session/guest-session";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { db, transaction } from "@/server/db";
import { evaluateBasket, type EvaluatedLine } from "./basket";
import { buildView, bumpCart, lockActiveCart, MAX_LINE_QUANTITY, scopeFor, type CartView } from "./cart";

// Reorder (Phase 2 M4a, DR-201): puts the items of an earlier order into this browser's cart, at today's
// price and as far as they can be bought now, and says what is different. Items are added to what the cart
// holds already; nothing in it is lowered or removed.

export type ReorderLine = {
  variantId: string; title: string; attributes: Record<string, string>;
  /** Added now; 0 when the cart already held all there is. */
  quantity: number;
  orderedQuantity: number; unitPriceRwf: number; orderedUnitPriceRwf: number;
  /** The bundle saving (DR-075) on as many units as were ordered: now, and on the order. Less than then is PRICE_CHANGED. */
  bundleSavingRwf: number; orderedBundleSavingRwf: number;
};
type ReorderChanges = {
  added: ReorderLine[];
  adjusted: (ReorderLine & { reason: "PRICE_CHANGED" | "FEWER_LEFT" })[];
  skipped: { title: string; reason: "SOLD_OUT" | "NO_LONGER_SOLD" }[];
};
export type ReorderResult = { cart: CartView } & ReorderChanges;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORDER_REORDERED = "ORDER_REORDERED";

/**
 * The bundle saving on `quantity` units of a cart line, which may hold more: its best ones, because the line's
 * bundles come with the highest percentage first (applyBundles).
 */
function savingOn(line: EvaluatedLine, quantity: number, percentOff: ReadonlyMap<string, number>): number {
  let left = quantity;
  let saving = 0;
  for (const bundle of line.bundles) {
    const units = Math.min(left, bundle.units);
    saving += units * Math.max(0, line.unitPriceRwf - offerUnitPrice(line.regularUnitPriceRwf, percentOff.get(bundle.id) ?? 0));
    left -= units;
  }
  return saving;
}

export async function reorder(
  session: GuestSession, viewer: OrderViewer, orderId: string, input: { expectedVersion: number }, key: string, requestId: string | null = null,
): Promise<ReorderResult> {
  if (!UUID.test(orderId)) throw notFound();
  const { cartId, changes } = await transaction(async (tx) => {
    // Before the idempotency key, so somebody who lost access cannot replay an answer either.
    if (!(await orderAccess(orderId, viewer, tx))) throw notFound();
    const order = await tx.order.findUniqueOrThrow({
      where: { id: orderId }, select: { state: true, snapshotRevision: true, lines: { orderBy: [{ title: "asc" }, { id: "asc" }] } },
    });
    if (order.state === "AWAITING_PAYMENT") {
      // Its items are still in the cart, so adding them again would double it.
      throw new DomainError("ACTION_NOT_ALLOWED", "This order is not paid yet, so it cannot be ordered again.");
    }
    const claim = await claimIdempotencyKey(tx, {
      scope: `guest:${session.id}:reorder:${orderId}`, key, requestHash: requestHash("reorder", { orderId, ...input }),
    });
    if (claim.kind === "REPLAY") {
      const event = await tx.auditEvent.findFirstOrThrow({
        where: { entityType: "order", entityId: orderId, action: ORDER_REORDERED, afterSummary: { path: ["resultId"], equals: claim.resourceId } },
      });
      const { cartId, added, adjusted, skipped } = event.afterSummary as { cartId: string } & ReorderChanges;
      return { cartId, changes: { added, adjusted, skipped } };
    }

    const cart = await lockActiveCart(tx, session.id, input.expectedVersion);
    const ordered = order.lines.filter((line) => line.snapshotRevision === order.snapshotRevision);
    const before = await tx.cartLine.findMany({ where: { cartId: cart.id, variantId: { in: ordered.map((line) => line.variantId) } } });
    const held = new Map(before.map((line) => [line.variantId, line.quantity]));
    const at = now();
    // The lines go in first, so one look at the basket answers for all of them by the cart's own rules.
    await tx.cartLine.createMany({
      data: ordered.filter((line) => !held.has(line.variantId)).map((line, i) => ({
        cartId: cart.id, variantId: line.variantId, quantity: Math.min(MAX_LINE_QUANTITY, line.quantity), seenPriceRwf: line.unitPriceRwf,
        addedAt: new Date(at.getTime() + i), // keeps their order in the cart
      })),
    });
    const stock = await scopeFor(tx);
    const basket = await evaluateBasket(tx, cart.id, stock);

    const changes: ReorderChanges = { added: [], adjusted: [], skipped: [] };
    const taken: { line: (typeof ordered)[number]; quantity: number }[] = [];
    let changed = false;
    for (const line of ordered) {
      const where = { cartId_variantId: { cartId: cart.id, variantId: line.variantId } };
      const had = held.get(line.variantId);
      const today = basket.lines.find((candidate) => candidate.variantId === line.variantId)!;
      const sold = today.purchasable && !today.issues.includes("SPECIAL_PARCEL");
      if (!sold || today.availableQuantity === 0) {
        if (had === undefined) await tx.cartLine.delete({ where });
        // The title is the one on the order. Whether the shop is hidden, paused or closed for good is not said.
        changes.skipped.push({ title: line.title, reason: sold ? "SOLD_OUT" : "NO_LONGER_SOLD" });
        continue;
      }
      const start = had ?? 0;
      const total = Math.max(start, Math.min(start + line.quantity, today.availableQuantity, MAX_LINE_QUANTITY));
      const quantity = total - start;
      if (had === undefined) {
        await tx.cartLine.update({ where, data: { quantity: total, seenPriceRwf: BigInt(today.unitPriceRwf) } });
      } else if (quantity > 0) {
        // The price this line was put in at stays, so the cart still shows a change since then.
        await tx.cartLine.update({ where, data: { quantity: total, updatedAt: at } });
      }
      changed ||= quantity > 0;
      taken.push({ line, quantity });
    }

    // Prices and bundle savings come from the finished cart: a set can be complete only now, or no longer.
    const finished = await evaluateBasket(tx, cart.id, stock);
    const bundleIds = finished.lines.flatMap((line) => line.bundles.map((bundle) => bundle.id));
    const percentOff = new Map((await tx.bundle.findMany({ where: { id: { in: bundleIds } }, select: { id: true, percentOff: true } })).map((b) => [b.id, b.percentOff]));
    for (const { line, quantity } of taken) {
      const today = finished.lines.find((candidate) => candidate.variantId === line.variantId)!;
      const orderedUnitPriceRwf = toRwf(line.unitPriceRwf);
      const result: ReorderLine = {
        variantId: line.variantId, title: today.title, attributes: today.attributes,
        quantity, orderedQuantity: line.quantity, unitPriceRwf: today.unitPriceRwf, orderedUnitPriceRwf,
        bundleSavingRwf: savingOn(today, line.quantity, percentOff), orderedBundleSavingRwf: toRwf(line.bundleSavingRwf),
      };
      if (quantity < line.quantity) changes.adjusted.push({ ...result, reason: "FEWER_LEFT" });
      else if (today.unitPriceRwf !== orderedUnitPriceRwf || result.bundleSavingRwf < result.orderedBundleSavingRwf) changes.adjusted.push({ ...result, reason: "PRICE_CHANGED" });
      else changes.added.push(result);
    }
    if (changed) await bumpCart(tx, cart.id);

    // Kept for a repeat of the same request, which must report the same changes.
    const resultId = randomUUID();
    await audit(tx, {
      actor: { type: "CUSTOMER", id: session.id }, entityType: "order", entityId: orderId,
      action: ORDER_REORDERED, after: { resultId, cartId: cart.id, ...changes }, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "reorder", resourceId: resultId, responseStatus: 200 });
    return { cartId: cart.id, changes };
  });
  return { cart: await buildView(db(), cartId), ...changes };
}
