import "server-only";
import { randomUUID } from "node:crypto";
import type { OrderState, ShopperChoiceState } from "@/generated/prisma/client";
import { CLOCK } from "@/lib/weekly-hours";
import { transaction, type Tx } from "@/server/db";
import { SYSTEM_ACTOR, audit, type Actor } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { enqueueJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import type { GuestSession } from "@/modules/session/guest-session";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import { toRwf } from "@/modules/shared/money";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { clockMs, kigaliDayStart } from "./sla";
import { PARTIAL_CANCEL_NEEDS_CHOICE, cancelRemainingSlices, type CancelledSlice } from "./slice-commands";

// The shopper's choice after a large partial cancel (F1, DR-149). When a cancelled shop's items are
// more than half of the order's products, or what is left costs less than its delivery, the cancelled
// items are still refunded at once, but the rest of the order waits for the shopper:
// - orders.shopper_choice_state = PENDING, with a deadline at the next Kigali same-day cutoff;
// - HAND_OVER is refused while it is PENDING (fulfillment/commands.ts);
// - the shopper (or staff for them) answers DELIVER_REMAINING or CANCEL_REST;
// - with no answer by the deadline, ORDER_CHOICE_DEADLINE cancels the rest (AUTO_CANCELLED).
// The answer and the deadline job both lock the order row first, so exactly one of them decides.
//
// No shopper message is queued here: notifications/handler.ts and email-templates.ts have no
// wording for this event, and a message with no template would only fail. The order page and the
// e-mail are added with their copy; until then Operations reads the PARTIAL_CANCEL_NEEDS_CHOICE audit.

export const SHOPPER_CHOICE_RESPONDED = "ORDER_SHOPPER_CHOICE_RESPONDED";
export const SHOPPER_CHOICE_AUTO_CANCELLED = "ORDER_SHOPPER_CHOICE_AUTO_CANCELLED";

/** The one deadline job of an order's choice (type ORDER_CHOICE_DEADLINE, entity = the order). */
export const orderChoiceDeadlineKey = (orderId: string) => `order-choice-deadline:${orderId}`;

const DAY_MS = 86_400_000;
const MIN_NOTICE_MS = 60 * 60_000;
const DEFAULT_CUTOFF = "16:30";
const AUTO_CANCEL_REASON = "The customer did not choose before the cutoff, so the rest of the order was cancelled.";
const CANCEL_REST_REASON = "The customer chose to cancel the rest of the order.";

const notAllowed = (message: string) => new DomainError("ACTION_NOT_ALLOWED", message);

/**
 * When an unanswered choice opened at `at` runs out: the next same-day cutoff in Kigali that still
 * leaves the shopper at least an hour. Opened within the last hour before today's cutoff, or after
 * it, the deadline is tomorrow's cutoff. A stored cutoff that is not a clock time counts as 16:30.
 */
export function shopperChoiceDeadline(at: Date, cutoffKigali: string): Date {
  const today = kigaliDayStart(at).getTime() + clockMs(CLOCK.test(cutoffKigali) ? cutoffKigali : DEFAULT_CUTOFF);
  return new Date(today - at.getTime() >= MIN_NOTICE_MS ? today : today + DAY_MS);
}

/**
 * F1, evaluated once per command after every slice it cancels: more than half of the products are
 * cancelled, or what remains costs less than its delivery. The first time that is so, the order's
 * choice opens (PENDING, deadline, PARTIAL_CANCEL_NEEDS_CHOICE audit, ORDER_CHOICE_DEADLINE job).
 * Returns whether the order now waits for the shopper. A choice that is already open stays as it is
 * (same deadline); one the shopper already answered is not asked again; a cancelled order has none.
 * Call it with the order locked, after the command's slices are cancelled.
 */
export async function openShopperChoiceIfNeeded(tx: Tx, orderId: string, vendorOrderIds: string[], actor: Actor, requestId: string | null): Promise<boolean> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.state === "CANCELLED") return false;
  const slices = await tx.vendorOrder.findMany({ where: { orderId, snapshotRevision: order.snapshotRevision, supersededAt: null } });
  const cancelledRwf = slices.filter((s) => s.state === "CANCELLED_BEFORE_PICKUP").reduce((n, s) => n + s.subtotalRwf, 0n);
  const remainingSubtotalRwf = slices.filter((s) => s.state !== "CANCELLED_BEFORE_PICKUP").reduce((n, s) => n + s.subtotalRwf, 0n);
  const effectiveDeliveryRwf = order.effectiveDeliveryRwf ?? order.deliveryRwf;
  if (!(cancelledRwf * 2n > order.productsRwf || remainingSubtotalRwf < effectiveDeliveryRwf)) return false;
  if (order.shopperChoiceState !== null) return order.shopperChoiceState === "PENDING";

  const at = now();
  const deadline = shopperChoiceDeadline(at, (await currentSettings(tx)).sameDayCutoffKigali);
  await tx.order.update({ where: { id: order.id }, data: { shopperChoiceState: "PENDING", shopperChoiceDeadlineAt: deadline, shopperChoiceRespondedAt: null } });
  await audit(tx, {
    actor,
    entityType: "order",
    entityId: order.id,
    action: PARTIAL_CANCEL_NEEDS_CHOICE,
    after: {
      vendorOrderIds,
      cancelledRwf: toRwf(cancelledRwf),
      originalProductsRwf: toRwf(order.productsRwf),
      remainingSubtotalRwf: toRwf(remainingSubtotalRwf),
      effectiveDeliveryRwf: toRwf(effectiveDeliveryRwf),
      deadlineAt: deadline.toISOString(),
    },
    requestId,
  });
  await enqueueJob(tx, { type: "ORDER_CHOICE_DEADLINE", uniqueIntentKey: orderChoiceDeadlineKey(order.id), entityId: order.id, dueAt: deadline });
  return true;
}

export type ShopperChoiceResult = {
  state: OrderState;
  shopperChoiceState: ShopperChoiceState;
  orderCancelled: boolean;
  /** The slices CANCEL_REST cancelled, in id order; empty for DELIVER_REMAINING. */
  cancelled: CancelledSlice[];
};

const CLOSED: readonly OrderState[] = ["CANCELLED", "DISPATCHED", "DELIVERED"];

/**
 * The shopper's answer to an open choice. The order's own guest session may answer, and staff with
 * orders.cancel may answer for the shopper. DELIVER_REMAINING lets the remaining items be handed to
 * the rider. CANCEL_REST cancels every remaining slice and the order in this transaction; each slice
 * gets its refund obligation, so the whole receipt is owed back. Refused when no choice is open, and
 * when the order is already cancelled or with the rider. A replay with the same key returns the
 * first answer.
 */
export async function respondToShopperChoice(
  actor: GuestSession | StaffIdentity,
  input: { orderId: string; expectedVersion: number; choice: "DELIVER_REMAINING" | "CANCEL_REST"; reason?: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<ShopperChoiceResult> {
  const staff = "staffId" in actor ? actor : null;
  const by: Actor = staff ? { type: "STAFF", id: staff.staffId } : { type: "CUSTOMER", id: (actor as GuestSession).id };
  if (staff && !can(staff.role, "orders.cancel")) throw new DomainError("FORBIDDEN", "Your role does not allow this action.");
  const reason = input.reason?.trim().slice(0, 500) || null;
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    // Whose order it is comes first (a plain read): a shopper asking about another order learns
    // nothing about it, and takes no lock.
    const ref = await tx.order.findUnique({ where: { id: input.orderId }, select: { guestSessionId: true } });
    if (!ref || (!staff && ref.guestSessionId !== by.id)) throw notFound();
    const claim = await claimIdempotencyKey(tx, {
      scope: `${by.type.toLowerCase()}:${by.id}:shopper-choice:${input.orderId}`,
      key: idempotencyKey,
      requestHash: requestHash("respondToShopperChoice", input),
    });
    if (claim.kind === "REPLAY") {
      const event = await tx.auditEvent.findFirstOrThrow({
        where: { entityType: "order", entityId: input.orderId, action: SHOPPER_CHOICE_RESPONDED, afterSummary: { path: ["resultId"], equals: claim.resourceId } },
      });
      const { state, shopperChoiceState, orderCancelled, cancelled } = event.afterSummary as ShopperChoiceResult;
      return { state, shopperChoiceState, orderCancelled, cancelled };
    }
    const order = await lockOrderAggregate(tx, input.orderId);
    if (order.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", "This order changed since you opened it. Reload to see its current state.");
    if (order.shopperChoiceState !== "PENDING") throw notAllowed("This order is not waiting for a choice.");
    if (CLOSED.includes(order.state)) throw notAllowed("This order can no longer be changed.");

    const cancelled = input.choice === "CANCEL_REST" ? await cancelRemainingSlices(tx, order, reason ?? CANCEL_REST_REASON, by, requestId) : [];
    const updated = await tx.order.update({
      where: { id: order.id },
      data: { shopperChoiceState: input.choice, shopperChoiceRespondedAt: now(), version: { increment: 1 } },
    });
    const result: ShopperChoiceResult = { state: updated.state, shopperChoiceState: input.choice, orderCancelled: updated.state === "CANCELLED", cancelled };
    const resultId = randomUUID();
    await audit(tx, {
      actor: by,
      entityType: "order",
      entityId: order.id,
      action: SHOPPER_CHOICE_RESPONDED,
      before: { state: order.state, shopperChoiceState: order.shopperChoiceState },
      after: { resultId, ...result },
      reason,
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "shopper_choice", resourceId: resultId, responseStatus: 200 });
    return result;
  });
}

/**
 * ORDER_CHOICE_DEADLINE (entity = the order). With the choice still PENDING at its deadline, every
 * remaining slice and the order are cancelled as the system (AUTO_CANCELLED), each with its refund
 * obligation. Woken before the deadline it waits for it. A choice already answered, or an order
 * already cancelled or with the rider, needs nothing. If the rest cannot be cancelled (a rider has
 * already collected something), the job is left for Operations to decide.
 */
export async function handleOrderChoiceDeadline(job: ClaimedJob): Promise<JobOutcome> {
  const orderId = job.entityId;
  try {
    return await transaction(async (tx): Promise<JobOutcome> => {
      await setCommandTimeouts(tx);
      if ((await tx.order.count({ where: { id: orderId } })) === 0) return { kind: "DONE" };
      const order = await lockOrderAggregate(tx, orderId);
      if (order.shopperChoiceState !== "PENDING" || CLOSED.includes(order.state)) return { kind: "DONE" };
      const at = now();
      const deadline = order.shopperChoiceDeadlineAt;
      if (deadline && at.getTime() < deadline.getTime()) {
        return { kind: "RETRY", afterSeconds: Math.max(1, Math.ceil((deadline.getTime() - at.getTime()) / 1000)), errorCode: "ORDER_CHOICE_NOT_DUE" };
      }
      const cancelled = await cancelRemainingSlices(tx, order, AUTO_CANCEL_REASON, SYSTEM_ACTOR, null);
      const updated = await tx.order.update({
        where: { id: order.id },
        data: { shopperChoiceState: "AUTO_CANCELLED", shopperChoiceRespondedAt: at, version: { increment: 1 } },
      });
      await audit(tx, {
        actor: SYSTEM_ACTOR,
        entityType: "order",
        entityId: order.id,
        action: SHOPPER_CHOICE_AUTO_CANCELLED,
        before: { state: order.state, shopperChoiceState: order.shopperChoiceState },
        after: { state: updated.state, shopperChoiceState: "AUTO_CANCELLED", deadlineAt: deadline?.toISOString() ?? null, cancelled },
        reason: AUTO_CANCEL_REASON,
      });
      return { kind: "DONE" };
    });
  } catch (error) {
    if (error instanceof DomainError && error.code === "ACTION_NOT_ALLOWED") return { kind: "NEEDS_REVIEW", errorCode: "ORDER_CHOICE_AUTO_CANCEL_REFUSED" };
    throw error;
  }
}
