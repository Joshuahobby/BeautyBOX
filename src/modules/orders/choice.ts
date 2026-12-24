import "server-only";
import { randomUUID } from "node:crypto";
import type { OrderState, ShopperChoiceState } from "@/generated/prisma/client";
import { CLOCK } from "@/lib/weekly-hours";
import { transaction, type Tx } from "@/server/db";
import { SYSTEM_ACTOR, audit, type Actor } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { enqueueJob, rescheduleJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import { toRwf } from "@/modules/shared/money";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { orderAccess, viewerKey, type OrderAccess, type OrderViewer } from "./access";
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
// An order cancelled another way while the choice is open (staff, the shop's last slice, the shop
// acceptance deadline) closes the choice with no answer: cancelOrder sets it back to null.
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An order the choice can no longer change: cancelled, or already with the rider. */
const CLOSED: readonly OrderState[] = ["CANCELLED", "DISPATCHED", "DELIVERED"];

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
 * cancelled, or what remains costs less than its delivery. When that is so, the order's choice
 * opens (PENDING, deadline, PARTIAL_CANCEL_NEEDS_CHOICE audit, ORDER_CHOICE_DEADLINE job).
 * Returns whether the order now waits for the shopper.
 * - A choice that is already open stays as it is, with the same deadline.
 * - A shopper who answered DELIVER_REMAINING agreed to what was left then. When a later cancel
 *   takes more of the order away, they are asked again: PENDING, the earlier answer time cleared,
 *   a new deadline, and the deadline job set to it.
 * - An order whose rest was cancelled (CANCEL_REST, AUTO_CANCELLED), or that is cancelled or
 *   already with the rider, has no choice left to make.
 * Call it with the order locked, after the command's slices are cancelled.
 */
export async function openShopperChoiceIfNeeded(tx: Tx, orderId: string, vendorOrderIds: string[], actor: Actor, requestId: string | null): Promise<boolean> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
  if (CLOSED.includes(order.state)) return false;
  if (order.shopperChoiceState === "CANCEL_REST" || order.shopperChoiceState === "AUTO_CANCELLED") return false;
  const slices = await tx.vendorOrder.findMany({ where: { orderId, snapshotRevision: order.snapshotRevision, supersededAt: null } });
  const cancelledRwf = slices.filter((s) => s.state === "CANCELLED_BEFORE_PICKUP").reduce((n, s) => n + s.subtotalRwf, 0n);
  const remainingSubtotalRwf = slices.filter((s) => s.state !== "CANCELLED_BEFORE_PICKUP").reduce((n, s) => n + s.subtotalRwf, 0n);
  const effectiveDeliveryRwf = order.effectiveDeliveryRwf ?? order.deliveryRwf;
  if (!(cancelledRwf * 2n > order.productsRwf || remainingSubtotalRwf < effectiveDeliveryRwf)) return false;
  if (order.shopperChoiceState === "PENDING") return true;

  // Not asked yet, or asked before and answered DELIVER_REMAINING: this cancel (re)opens the choice.
  const reopened = order.shopperChoiceState === "DELIVER_REMAINING";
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
  // One job per order. The first time the choice opens it is queued here. When it re-opens, the
  // job exists already (finished once the shopper answered, or still set to the earlier deadline),
  // so enqueueJob adds nothing and rescheduleJob sets it to run at the new deadline. A job that is
  // running at this moment waits for this order's lock, then sees PENDING and the new deadline.
  await enqueueJob(tx, { type: "ORDER_CHOICE_DEADLINE", uniqueIntentKey: orderChoiceDeadlineKey(order.id), entityId: order.id, dueAt: deadline });
  if (reopened) await rescheduleJob(tx, orderChoiceDeadlineKey(order.id), deadline);
  return true;
}

export type ShopperChoiceResult = {
  state: OrderState;
  shopperChoiceState: ShopperChoiceState;
  orderCancelled: boolean;
  /** The slices CANCEL_REST cancelled, in id order; empty for DELIVER_REMAINING. */
  cancelled: CancelledSlice[];
};

/**
 * The shopper's answer to an open choice. Whoever may see the order privately may answer: the guest
 * session that placed it, until a support reissue cuts it off, an order session from a private
 * tracking link, or the account the order is saved to (orderAccess, RF-22, DR-200). Staff with
 * orders.cancel may answer for the shopper. Anyone
 * else gets NOT_FOUND, like an order that does not exist. The shopper's access is checked before
 * any lock and again under the order lock, which a reissue also takes, so an answer racing a
 * reissue is refused once the reissue has committed.
 *
 * DELIVER_REMAINING lets the remaining items be handed to the rider. CANCEL_REST cancels every
 * remaining slice and the order in this transaction; each slice gets its refund obligation, so the
 * whole receipt is owed back. Refused when no choice is open, and when the order is already
 * cancelled or with the rider. A replay with the same key returns the first answer.
 */
export async function respondToShopperChoice(
  actor: OrderViewer | StaffIdentity,
  input: { orderId: string; expectedVersion: number; choice: "DELIVER_REMAINING" | "CANCEL_REST"; reason?: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<ShopperChoiceResult> {
  const staff = "staffId" in actor ? actor : null;
  const viewer = "staffId" in actor ? null : actor;
  if (staff && !can(staff.role, "orders.cancel")) throw new DomainError("FORBIDDEN", "Your role does not allow this action.");
  /** The shopper as an audit actor: the guest session or account that grants access, else no id (never a token). */
  const shopper = (via: OrderAccess["via"]): Actor => ({
    type: "CUSTOMER", id: (via === "GUEST" ? viewer?.guestSession?.id : via === "ACCOUNT" ? viewer?.customer?.customerId : null) ?? null,
  });
  const reason = input.reason?.trim().slice(0, 500) || null;
  // An id that is not a UUID names no order: answered as NOT_FOUND, never as a database cast error.
  if (!UUID.test(input.orderId)) throw notFound();
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    // Whose order it is comes first (plain reads): a shopper asking about another order, or one
    // whose access was revoked, learns nothing about it and takes no lock. Before the idempotency
    // key too, so a replay by someone who has since lost access is refused.
    if (viewer) {
      if (!(await orderAccess(input.orderId, viewer, tx))) throw notFound();
    } else if ((await tx.order.count({ where: { id: input.orderId } })) === 0) {
      throw notFound();
    }
    const claim = await claimIdempotencyKey(tx, {
      scope: `${staff ? `staff:${staff.staffId}` : viewerKey(viewer!)}:shopper-choice:${input.orderId}`,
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
    // Again under the order lock: a support reissue (revokeOrderAccess) writes the order row, so
    // one that committed while this command waited is seen here and the answer is refused.
    const access = viewer ? await orderAccess(input.orderId, viewer, tx) : null;
    if (viewer && !access) throw notFound();
    const by: Actor = staff ? { type: "STAFF", id: staff.staffId } : shopper(access!.via);
    if (order.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", "This order changed since you opened it. Reload to see its current state.");
    if (order.shopperChoiceState !== "PENDING") throw notAllowed("This order is not waiting for a choice.");
    if (CLOSED.includes(order.state)) throw notAllowed("This order can no longer be changed.");

    const cancelled = input.choice === "CANCEL_REST" ? await cancelRemainingSlices(tx, order, reason ?? CANCEL_REST_REASON, by, requestId) : [];
    // Written after the cancel: cancelOrder closes a choice it finds PENDING (state and deadline
    // set to null), so the answer and the deadline it was given under are stored here, last.
    const updated = await tx.order.update({
      where: { id: order.id },
      data: { shopperChoiceState: input.choice, shopperChoiceDeadlineAt: order.shopperChoiceDeadlineAt, shopperChoiceRespondedAt: now(), version: { increment: 1 } },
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
      // Written after the cancel, for the same reason as in respondToShopperChoice: the outcome
      // and the deadline that passed are stored last, over what cancelOrder cleared.
      const updated = await tx.order.update({
        where: { id: order.id },
        data: { shopperChoiceState: "AUTO_CANCELLED", shopperChoiceDeadlineAt: deadline, shopperChoiceRespondedAt: at, version: { increment: 1 } },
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
