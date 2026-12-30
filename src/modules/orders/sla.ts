import "server-only";
import type { Order, SettingsVersion, VendorOrder } from "@/generated/prisma/client";
import type { WeeklyHours } from "@/lib/kigali-cutoff";
import { DAYS, parseHours, type Day } from "@/lib/weekly-hours";
import { db, transaction, type Db, type Tx } from "@/server/db";
import { SYSTEM_ACTOR, audit } from "@/modules/audit/audit";
import { enqueueJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import { noticeAddress } from "@/modules/staff/vendors";
import { enqueueVendorNotification } from "@/modules/vendors/notifications";
import { cancelVendorOrder } from "./slice-commands";

// The shop acceptance SLA (Phase 2 M3b-1, DR-175). A marketplace shop has to accept a paid slice.
// With settings.vendorAcceptSlaMinutes = 30:
// - at 15 open minutes (half of it) the seller is reminded (VENDOR_ORDER_SLA_REMINDER);
// - at 30 open minutes Operations is alerted to call the shop (slaAlertSentAt, VENDOR_SLA_CALL_ALERT);
// - at 60 open minutes (twice it) the slice is cancelled by the system and its refund is owed.
// Only minutes the shop is open count (its dispatch point's weekly hours, Africa/Kigali), so a night
// or a closed Sunday never burns the time. A shop with no usable hours is counted by the wall clock.
//
// vendor_orders.sla_deadline_at holds the cancel deadline. One job runs one stage and queues the
// next one for its exact minute, under its own key, so a wait over a night or a weekend never uses
// up a job's attempts:
//   vendor-order-sla:{slice}          the first check, queued when the slice opens
//   vendor-order-sla:{slice}:nudge    :alert    :cancel

export const VENDOR_SLA_NUDGE = "VENDOR_SLA_NUDGE";
export const VENDOR_SLA_CALL_ALERT = "VENDOR_SLA_CALL_ALERT";
const SLA_CANCEL_REASON = "The shop did not accept the order in time.";

type Stage = "nudge" | "alert" | "cancel";

/** The key of a slice's SLA job: its first check, or one stage. */
export const vendorOrderSlaKey = (vendorOrderId: string, stage?: Stage) => `vendor-order-sla:${vendorOrderId}${stage ? `:${stage}` : ""}`;
/** The seller's "new paid order" notice of a slice, once per slice. */
export const vendorOrderPaidDedupe = (vendorOrderId: string) => `vendor-order-paid:${vendorOrderId}`;
const reminderDedupe = (vendorOrderId: string) => `vendor-order-sla-reminder:${vendorOrderId}`;

// ---- open minutes ------------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

const kigaliClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "Africa/Kigali", weekday: "short", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

/** Where `at` falls in Kigali: the start of its day and the day's place in the week (0 = Monday). */
function kigaliDay(at: Date): { startMs: number; index: number } {
  const parts = kigaliClock.formatToParts(at);
  const read = (type: string) => parts.find((part) => part.type === type)!.value;
  const sinceMidnight = ((Number(read("hour")) * 60 + Number(read("minute"))) * 60 + Number(read("second"))) * 1000 + at.getUTCMilliseconds();
  return { startMs: at.getTime() - sinceMidnight, index: DAYS.indexOf(read("weekday").toLowerCase() as Day) };
}

/** Midnight in Kigali at the start of the day that holds `at`. */
export function kigaliDayStart(at: Date): Date {
  return new Date(kigaliDay(at).startMs);
}

/** "16:30" as milliseconds since midnight. */
export const clockMs = (clock: string) => (Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))) * MINUTE_MS;

/**
 * When the shop is open on the day `offset` days after `first`, or null when it is closed.
 * Kigali has no daylight saving, so its days are exactly 24 hours apart.
 */
function openInterval(week: WeeklyHours, first: { startMs: number; index: number }, offset: number): [number, number] | null {
  const range = week[DAYS[(first.index + offset) % 7]!];
  if (!range) return null;
  const dayStart = first.startMs + offset * DAY_MS;
  return [dayStart + clockMs(range.opens), dayStart + clockMs(range.closes)];
}

/**
 * The instant `minutes` open minutes after `start`, by the shop's weekly hours in Africa/Kigali.
 * Counting starts when the shop is next open. Hours that are missing, malformed or closed all week
 * (parseHours) count every minute of the wall clock instead.
 */
export function addOpenMinutes(start: Date, minutes: number, hours: unknown): Date {
  const week = parseHours(hours);
  let left = Math.round(minutes * MINUTE_MS);
  if (!week) return new Date(start.getTime() + left);
  if (left <= 0) return new Date(start.getTime());
  const first = kigaliDay(start);
  const openPerWeek = DAYS.reduce((sum, day) => sum + (week[day] ? clockMs(week[day].closes) - clockMs(week[day].opens) : 0), 0);
  const lastDay = (Math.ceil(left / openPerWeek) + 1) * 7;
  for (let offset = 0; offset <= lastDay; offset++) {
    const open = openInterval(week, first, offset);
    if (!open) continue;
    const from = Math.max(open[0], start.getTime());
    if (from >= open[1]) continue;
    if (left <= open[1] - from) return new Date(from + left);
    left -= open[1] - from;
  }
  // Not reachable: a parsed week has open time in every seven days.
  return new Date(start.getTime() + Math.round(minutes * MINUTE_MS));
}

/**
 * The open minutes from `start` to `end` (negative when `end` is earlier), by the shop's weekly
 * hours in Africa/Kigali, with the same wall-clock fallback as addOpenMinutes.
 */
export function openMinutesBetween(start: Date, end: Date, hours: unknown): number {
  const week = parseHours(hours);
  if (!week) return (end.getTime() - start.getTime()) / MINUTE_MS;
  if (end.getTime() < start.getTime()) {
    const back = openMinutesBetween(end, start, week);
    return back === 0 ? 0 : -back;
  }
  const first = kigaliDay(start);
  let open = 0;
  for (let offset = 0; first.startMs + offset * DAY_MS < end.getTime(); offset++) {
    const interval = openInterval(week, first, offset);
    if (!interval) continue;
    const from = Math.max(interval[0], start.getTime());
    const to = Math.min(interval[1], end.getTime());
    if (to > from) open += to - from;
  }
  return open / MINUTE_MS;
}

// ---- starting the clock ------------------------------------------------------------------------

/** The stages in open minutes: the nudge at half the acceptance time, the cancel at twice it. */
function slaMinutes(settings: Pick<SettingsVersion, "vendorAcceptSlaMinutes">) {
  const callMinutes = settings.vendorAcceptSlaMinutes;
  return { nudgeMinutes: Math.floor(callMinutes / 2), callMinutes, cancelMinutes: callMinutes * 2 };
}

/**
 * The weekly hours of the shop's dispatch point (active and approved), or null when it has none.
 * With several, the oldest one counts, as for the delivery quote and the pickup stops.
 */
async function shopHours(client: Db | Tx, sellerId: string): Promise<unknown> {
  const location = await client.dispatchLocation.findFirst({
    where: { sellerId, isActive: true, approvalState: "APPROVED" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { hours: true },
  });
  return location?.hours ?? null;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Queues one zero-PII seller notice (e-mail, and push where enrolled) to the shop's notice address:
 * its owner's sign-in e-mail, else the shop's contact e-mail. A shop with no usable address gets
 * none; a notice already queued under the key is left as it is. Returns whether one is queued.
 */
async function queueSellerNotice(tx: Tx, sellerId: string, eventType: "VENDOR_ORDER_PAID" | "VENDOR_ORDER_SLA_REMINDER", dedupeKey: string): Promise<boolean> {
  if ((await tx.vendorNotification.count({ where: { dedupeKey } })) > 0) return true;
  const seller = await tx.seller.findUnique({ where: { id: sellerId }, select: { id: true, contactEmail: true } });
  const recipientEmail = seller ? ((await noticeAddress(tx, seller)) ?? "").trim() : "";
  if (!EMAIL.test(recipientEmail)) return false;
  await enqueueVendorNotification(tx, { sellerId, recipientEmail, eventType, dedupeKey });
  return true;
}

/**
 * Starts the acceptance clock of a shop slice that has just become PAID_PENDING_ACCEPT, and returns
 * the cancel deadline for the caller to write to vendor_orders.sla_deadline_at. Queues the slice's
 * first SLA check, due at the nudge minute, and its "new paid order" seller notice. Every write is
 * keyed on the slice, so calling it again adds nothing. Call it with the order and its slices locked.
 */
export async function startVendorOrderSla(
  tx: Tx,
  slice: Pick<VendorOrder, "id" | "sellerId">,
  startedAt: Date,
  settings: Pick<SettingsVersion, "vendorAcceptSlaMinutes">,
): Promise<Date> {
  const hours = await shopHours(tx, slice.sellerId);
  const { nudgeMinutes, cancelMinutes } = slaMinutes(settings);
  await enqueueJob(tx, {
    type: "VENDOR_ORDER_SLA_CHECK",
    uniqueIntentKey: vendorOrderSlaKey(slice.id),
    entityId: slice.id,
    dueAt: addOpenMinutes(startedAt, nudgeMinutes, hours),
    payload: { startedAt: startedAt.toISOString() },
  });
  await queueSellerNotice(tx, slice.sellerId, "VENDOR_ORDER_PAID", vendorOrderPaidDedupe(slice.id));
  return addOpenMinutes(startedAt, cancelMinutes, hours);
}

// ---- the job -----------------------------------------------------------------------------------

type Plan =
  | { step: "NONE" }
  | { step: "WAIT"; stage: Stage; dueAt: Date; deadline: Date }
  | { step: "NUDGE"; alertAt: Date; deadline: Date; openMinutesLeft: number }
  | { step: "ALERT"; deadline: Date; openMinutesLeft: number }
  | { step: "CANCEL" };

const DONE: JobOutcome = { kind: "DONE" };

function startedAtOf(payload: unknown): Date | null {
  const value = payload && typeof payload === "object" ? (payload as Record<string, unknown>).startedAt : null;
  if (typeof value !== "string") return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * The cancel deadline of a slice. The first check of a slice that no stage has touched works it out
 * again from where the clock started (the time in the job, else the order's payment), so a deadline
 * written by whoever opened the slice, or none at all, ends up as the open-minutes cancel deadline.
 * After that the stored deadline stands.
 */
function deadlineOf(job: ClaimedJob, slice: VendorOrder, order: Order, cancelMinutes: number, hours: unknown, at: Date): Date {
  const untouched = slice.slaNudgeSentAt === null && slice.slaAlertSentAt === null;
  const firstCheck = job.uniqueIntentKey === vendorOrderSlaKey(slice.id);
  if (slice.slaDeadlineAt !== null && !(firstCheck && untouched)) return slice.slaDeadlineAt;
  return addOpenMinutes(startedAtOf(job.payload) ?? order.paidAt ?? at, cancelMinutes, hours);
}

/** What this check has to do now. Nothing once the slice is no longer waiting to be accepted. */
function planCheck(job: ClaimedJob, slice: VendorOrder, order: Order, settings: SettingsVersion, hours: unknown, at: Date): Plan {
  const waiting =
    slice.state === "PAID_PENDING_ACCEPT" && slice.supersededAt === null && slice.cancelledAt === null &&
    slice.snapshotRevision === order.snapshotRevision && order.state !== "CANCELLED";
  if (!waiting) return { step: "NONE" };
  const { nudgeMinutes, callMinutes, cancelMinutes } = slaMinutes(settings);
  const deadline = deadlineOf(job, slice, order, cancelMinutes, hours, at);
  const remaining = openMinutesBetween(at, deadline, hours);
  /** The instant at which `left` open minutes remain before the deadline. */
  const when = (left: number) => addOpenMinutes(at, remaining - left, hours);
  if (remaining > cancelMinutes - nudgeMinutes) return { step: "WAIT", stage: "nudge", dueAt: when(cancelMinutes - nudgeMinutes), deadline };
  if (slice.slaNudgeSentAt === null) {
    return { step: "NUDGE", alertAt: remaining > cancelMinutes - callMinutes ? when(cancelMinutes - callMinutes) : at, deadline, openMinutesLeft: remaining };
  }
  if (remaining > cancelMinutes - callMinutes) return { step: "WAIT", stage: "alert", dueAt: when(cancelMinutes - callMinutes), deadline };
  if (slice.slaAlertSentAt === null) return { step: "ALERT", deadline, openMinutesLeft: remaining };
  if (remaining > 0) return { step: "WAIT", stage: "cancel", dueAt: deadline, deadline };
  return { step: "CANCEL" };
}

/**
 * Queues a stage for its minute. True when that stage has a job that will run; false when its job
 * exists but has finished (the shop's hours changed after it ran), so the caller keeps its own job.
 */
async function armStage(tx: Tx, sliceId: string, stage: Stage, dueAt: Date): Promise<boolean> {
  const uniqueIntentKey = vendorOrderSlaKey(sliceId, stage);
  await enqueueJob(tx, { type: "VENDOR_ORDER_SLA_CHECK", uniqueIntentKey, entityId: sliceId, dueAt });
  const queued = await tx.outboxJob.findUnique({ where: { uniqueIntentKey }, select: { state: true } });
  return queued !== null && queued.state !== "SUCCEEDED" && queued.state !== "NEEDS_REVIEW";
}

/**
 * Whether the order's payment is still unfinished, read as it stands now: the order is awaiting
 * payment, or one of its attempts is CREATED or PENDING. That is the one reason cancelVendorOrder
 * refuses a slice for a while only (ruling R10).
 */
export async function paymentUnfinished(orderId: string): Promise<boolean> {
  const order = await db().order.findUnique({ where: { id: orderId }, select: { state: true } });
  if (order?.state === "AWAITING_PAYMENT") return true;
  return (await db().paymentAttempt.count({ where: { orderId, state: { in: ["CREATED", "PENDING"] } } })) > 0;
}

/**
 * VENDOR_ORDER_SLA_CHECK: one stage of a shop slice's acceptance SLA (entity = the slice). Every
 * decision is taken from the slice as it stands, so a duplicate, late or early job is safe:
 * - not waiting to be accepted any more (accepted, cancelled, superseded, order cancelled): done;
 * - before a stage's minute: that stage is queued for its minute (its own job waits for it);
 * - the nudge and the call alert are each written once, under the order lock, with the next stage;
 * - at the deadline the slice is cancelled through cancelVendorOrder as the system. The order's
 *   version is read before the slice, so an accept (or any other change) that lands in between
 *   makes the cancel fail with VERSION_CONFLICT; the job retries shortly and then finds the slice
 *   accepted. Exactly one of them wins;
 * - on a split order whose first trip has left (DISPATCHED), a slice still waiting at its shop for
 *   a later trip is cancelled like any other; if every other trip is already delivered, the order
 *   becomes DELIVERED with it (slice-commands.ts);
 * - a cancel refused because the payment is unfinished (ruling R10) is tried again; a cancel
 *   refused for good (the slice's pickup already collected or its trip gone, an order already
 *   delivered, a dispatched order with no pickup stop for the slice) goes to Operations at once
 *   (NEEDS_REVIEW, VENDOR_SLA_CANCEL_REFUSED), never after hours of retries.
 */
export async function handleVendorOrderSlaCheck(job: ClaimedJob): Promise<JobOutcome> {
  const sliceId = job.entityId;
  const ref = await db().vendorOrder.findUnique({ where: { id: sliceId }, select: { orderId: true, sellerId: true } });
  if (!ref) return DONE;
  const settings = await currentSettings();
  const hours = await shopHours(db(), ref.sellerId);
  // The order first, then the slice: see the note on the version above.
  const order = await db().order.findUnique({ where: { id: ref.orderId } });
  const slice = await db().vendorOrder.findUnique({ where: { id: sliceId } });
  if (!order || !slice) return DONE;
  const seen = planCheck(job, slice, order, settings, hours, now());
  if (seen.step === "NONE") return DONE;

  if (seen.step === "CANCEL") {
    try {
      await cancelVendorOrder(
        SYSTEM_ACTOR,
        { orderId: order.id, vendorOrderId: slice.id, expectedVersion: order.version, reason: SLA_CANCEL_REASON },
        `vendor-order-sla-cancel:${slice.id}`,
        null,
      );
      return DONE;
    } catch (error) {
      if (error instanceof DomainError && error.code === "VERSION_CONFLICT") return { kind: "RETRY", afterSeconds: 5, errorCode: "VERSION_CONFLICT" };
      if (error instanceof DomainError && error.code === "ACTION_NOT_ALLOWED") {
        // Only an unfinished payment clears by itself, so only that is looked at again. Every other
        // refusal stands until someone acts: Operations sees it now.
        return (await paymentUnfinished(order.id))
          ? { kind: "RETRY", afterSeconds: 300, errorCode: "VENDOR_SLA_CANCEL_REFUSED" }
          : { kind: "NEEDS_REVIEW", errorCode: "VENDOR_SLA_CANCEL_REFUSED" };
      }
      throw error;
    }
  }

  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const locked = await lockOrderAggregate(tx, ref.orderId);
    const current = await tx.vendorOrder.findUniqueOrThrow({ where: { id: sliceId } });
    const at = now();
    const plan = planCheck(job, current, locked, settings, hours, at);
    if (plan.step === "NONE") return DONE;
    // The deadline passed while this job waited for the lock: the next run cancels.
    if (plan.step === "CANCEL") return { kind: "RETRY", afterSeconds: 1 };

    // The marks are bookkeeping for this job and for Operations. They leave the order's version
    // alone, so a seller's accept that read the order just before is not turned away by them.
    const deadlineChanged = current.slaDeadlineAt?.getTime() !== plan.deadline.getTime();
    if (plan.step === "WAIT") {
      if (deadlineChanged) await tx.vendorOrder.update({ where: { id: sliceId }, data: { slaDeadlineAt: plan.deadline } });
      const armed = await armStage(tx, sliceId, plan.stage, plan.dueAt);
      if (armed && job.uniqueIntentKey !== vendorOrderSlaKey(sliceId, plan.stage)) return DONE;
      return { kind: "RETRY", afterSeconds: Math.max(1, Math.ceil((plan.dueAt.getTime() - at.getTime()) / 1000)), errorCode: "SLA_NOT_DUE" };
    }
    const summary = { orderId: locked.id, slaDeadlineAt: plan.deadline.toISOString(), openMinutesLeft: Math.round(plan.openMinutesLeft) };
    if (plan.step === "NUDGE") {
      await tx.vendorOrder.update({ where: { id: sliceId }, data: { slaDeadlineAt: plan.deadline, slaNudgeSentAt: at, updatedAt: at } });
      const noticeQueued = await queueSellerNotice(tx, current.sellerId, "VENDOR_ORDER_SLA_REMINDER", reminderDedupe(sliceId));
      await audit(tx, { actor: SYSTEM_ACTOR, entityType: "vendor_order", entityId: sliceId, action: VENDOR_SLA_NUDGE, after: { ...summary, noticeQueued } });
      await armStage(tx, sliceId, "alert", plan.alertAt);
      return DONE;
    }
    await tx.vendorOrder.update({ where: { id: sliceId }, data: { slaDeadlineAt: plan.deadline, slaAlertSentAt: at, updatedAt: at } });
    await audit(tx, { actor: SYSTEM_ACTOR, entityType: "vendor_order", entityId: sliceId, action: VENDOR_SLA_CALL_ALERT, after: summary });
    await armStage(tx, sliceId, "cancel", plan.deadline);
    return DONE;
  });
}
