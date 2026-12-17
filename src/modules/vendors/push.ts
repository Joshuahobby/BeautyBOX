import "server-only";
import { sendAlert } from "@/adapters/push/web";
import { audit, SYSTEM_ACTOR } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey } from "@/modules/idempotency/idempotency";
import type { ClaimedJob, JobOutcome } from "@/modules/jobs/outbox";
import { pushSubscription, type PushSubscriptionInput } from "@/modules/notifications/push-subscription";
import { vapid } from "@/modules/settings/mobile";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { VENDOR_PUSH_COPY, type VendorPushEvent } from "@/pwa/vendor-push-copy";
import { vendorSupportPhone } from "@/pwa/vendor-policy";
import { canonicalJson, decryptField, encryptField, hashToken } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { rateLimit } from "@/server/http/rate-limit";
import type { VendorAppConfig } from "@/server/http/vendor-schemas";
import type { VendorContext } from "./identity";

// Seller push (Phase 2 M2b). Isolated from shopper order alerts: its own tables, its own device hash,
// its own switch (vendorPushEnabled) and the shared VAPID keys; it never reads the shopper pwa*
// switches. Every payload is an entry of VENDOR_PUSH_COPY, verbatim (title, body, /vendor path), so a
// push is zero-PII by construction and the seller worker shows it as sent (ruling R-H4).

/** The events that may be pushed: exactly the approved copy catalogue. Never VENDOR_STEP_UP_OTP or VENDOR_MFA_RESET. */
export const VENDOR_PUSH_EVENTS: ReadonlySet<VendorPushEvent> = new Set(Object.keys(VENDOR_PUSH_COPY) as VendorPushEvent[]);

export function isVendorPushEvent(event: string): event is VendorPushEvent {
  return (VENDOR_PUSH_EVENTS as ReadonlySet<string>).has(event);
}

export const vendorPushJobKey = (notificationId: string) => "vendor-push:" + notificationId;

/** One browser's push endpoint, keyed and prefixed so it never equals the shopper hash of the same browser. */
function vendorDeviceHash(endpoint: string) {
  return hashToken("vendor-push:" + endpoint);
}

const unavailable = () => new DomainError("ACTION_NOT_ALLOWED", "Order alerts are not available yet.");

/** GET /vendor/app: no session, no personal data. The push key only while seller push is on and VAPID is valid. */
export async function vendorAppConfig(): Promise<VendorAppConfig> {
  const settings = await currentSettings();
  const pushKey = settings.vendorPushEnabled ? (vapid()?.publicKey ?? null) : null;
  const phone = vendorSupportPhone((settings.supportContact as { phone?: unknown } | null)?.phone);
  // The public business number answers on WhatsApp and by phone.
  return { pushKey, support: { whatsapp: phone, phone } };
}

/** Active browsers per seller member (ruling R-H8). Enrolling one more stops the least recently seen. */
export const MAX_VENDOR_DEVICES_PER_MEMBER = 5;

/** The stored subscription, or null when the ciphertext is missing, corrupt or no longer valid. */
function storedSubscription(ciphertext: string | null): PushSubscriptionInput | null {
  if (!ciphertext) return null;
  try {
    const parsed = pushSubscription.safeParse(JSON.parse(decryptField(ciphertext)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function enrollVendorDevice(
  ctx: VendorContext,
  input: { subscription: PushSubscriptionInput },
  idempotencyKey: string,
  requestId: string | null,
): Promise<{ enrolled: true }> {
  await rateLimit("vendorPush", ctx.membershipId);
  if (!(await currentSettings()).vendorPushEnabled || !vapid()) throw unavailable();
  const deviceHash = vendorDeviceHash(input.subscription.endpoint);
  // Keyed: the subscription keys must not be guessable from the idempotency table.
  const hash = hashToken("vendor-push-enroll\n" + canonicalJson(input));
  await transaction(async (tx) => {
    // One enrolment of a member at a time, so the device cap below always counts the committed rows
    // (two browsers enrolling at once must not both see room). The membership row is the lock, taken
    // first, as step-up and MFA do; nothing here locks a seller row, so the seller → membership order
    // used elsewhere is kept.
    await tx.$executeRaw`SELECT id FROM commerce.seller_memberships WHERE id = ${ctx.membershipId}::uuid FOR UPDATE`;
    const claim = await claimIdempotencyKey(tx, { scope: `vendor:${ctx.sellerId}:${ctx.membershipId}:push-enroll`, key: idempotencyKey, requestHash: hash });
    if (claim.kind === "REPLAY") return;
    const at = now();
    const actor = { type: "VENDOR" as const, id: ctx.membershipId };
    const stop = async (ids: string[], reason: "MOVED" | "DEVICE_LIMIT") => {
      if (!ids.length) return;
      await tx.vendorPushEnrollment.updateMany({ where: { id: { in: ids }, revokedAt: null }, data: { revokedAt: at, subscription: null } });
      // No endpoint or keys in the audit: the row id and the reason only.
      for (const id of ids)
        await audit(tx, { actor, entityType: "vendor_push_enrollment", entityId: id, action: "VENDOR_PUSH_REVOKED", after: { reason }, requestId });
    };
    // A browser belongs to one seller member at a time, so a shared phone never gets two sellers'
    // alerts. Another member's enrolment of this endpoint moves here only when it holds the same
    // browser secret (keys.auth): knowing someone's endpoint URL alone cannot stop their alerts.
    const elsewhere = await tx.vendorPushEnrollment.findMany({
      where: { deviceHash, revokedAt: null, NOT: { membershipId: ctx.membershipId } },
      select: { id: true, subscription: true },
    });
    await stop(elsewhere.filter((row) => storedSubscription(row.subscription)?.keys.auth === input.subscription.keys.auth).map((row) => row.id), "MOVED");
    // One row per member and browser. Re-enrolling sets the new subscription and clears revokedAt in
    // the same update, as the active-subscription CHECK requires.
    const row = await tx.vendorPushEnrollment.upsert({
      where: { membershipId_deviceHash: { membershipId: ctx.membershipId, deviceHash } },
      create: { sellerId: ctx.sellerId, membershipId: ctx.membershipId, deviceHash, subscription: encryptField(JSON.stringify(input.subscription)), lastSeenAt: at },
      update: { subscription: encryptField(JSON.stringify(input.subscription)), revokedAt: null, lastSeenAt: at },
      select: { id: true },
    });
    await audit(tx, { actor, entityType: "vendor_push_enrollment", entityId: row.id, action: "VENDOR_PUSH_ENROLLED", requestId });
    // R-H8: at most MAX_VENDOR_DEVICES_PER_MEMBER active browsers. The one enrolling now always stays;
    // of the others, the least recently seen stop first, ties broken by creation time, then by id.
    const others = await tx.vendorPushEnrollment.findMany({
      where: { membershipId: ctx.membershipId, revokedAt: null, NOT: { id: row.id } },
      select: { id: true },
      orderBy: [{ lastSeenAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    });
    await stop(others.slice(MAX_VENDOR_DEVICES_PER_MEMBER - 1).map((r) => r.id), "DEVICE_LIMIT");
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "vendor_push_enrollment", resourceId: row.id, responseStatus: 200 });
  });
  return { enrolled: true };
}

/** A confirmed status check moves an enrolment's lastSeenAt at most this often. */
export const VENDOR_DEVICE_SEEN_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Whether this member has an active enrolment for exactly this browser subscription (same endpoint and
 * keys). The seller app shows "on" only when this is true. A confirmed answer also marks that one
 * enrolment as seen, at most once an hour, so the device cap stops the browser least recently in use
 * rather than the one enrolled longest ago. Nothing else changes, and only the signed-in member's own
 * row is ever written.
 */
export async function vendorDeviceEnrolled(ctx: VendorContext, input: { subscription: PushSubscriptionInput }): Promise<{ enrolled: boolean }> {
  await rateLimit("vendorPushStatus", ctx.membershipId);
  const row = await db().vendorPushEnrollment.findUnique({
    where: { membershipId_deviceHash: { membershipId: ctx.membershipId, deviceHash: vendorDeviceHash(input.subscription.endpoint) } },
    select: { id: true, sellerId: true, revokedAt: true, subscription: true, lastSeenAt: true },
  });
  const stored = row && row.sellerId === ctx.sellerId && !row.revokedAt ? storedSubscription(row.subscription) : null;
  const enrolled = !!stored && canonicalJson(stored) === canonicalJson(input.subscription);
  const at = now();
  if (enrolled && row && at.getTime() - row.lastSeenAt.getTime() >= VENDOR_DEVICE_SEEN_INTERVAL_MS) {
    // Conditional on the row still being this member's active enrolment and still due, so two checks
    // at once write once and a revocation in between is never undone.
    await db().vendorPushEnrollment.updateMany({
      where: {
        id: row.id, membershipId: ctx.membershipId, sellerId: ctx.sellerId, revokedAt: null,
        lastSeenAt: { lte: new Date(at.getTime() - VENDOR_DEVICE_SEEN_INTERVAL_MS) },
      },
      data: { lastSeenAt: at },
    });
  }
  return { enrolled };
}

/** Stops this member's enrolment of the browser. Another member's or seller's enrolment is "not found". */
export async function revokeVendorDevice(ctx: VendorContext, input: { endpoint: string }, requestId: string | null): Promise<void> {
  await rateLimit("vendorPush", ctx.membershipId);
  const deviceHash = vendorDeviceHash(input.endpoint);
  await transaction(async (tx) => {
    const row = await tx.vendorPushEnrollment.findUnique({
      where: { membershipId_deviceHash: { membershipId: ctx.membershipId, deviceHash } },
      select: { id: true, sellerId: true, revokedAt: true },
    });
    if (!row || row.sellerId !== ctx.sellerId) throw notFound();
    if (row.revokedAt) return;
    await tx.vendorPushEnrollment.update({ where: { id: row.id }, data: { revokedAt: now(), subscription: null } });
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "vendor_push_enrollment", entityId: row.id,
      action: "VENDOR_PUSH_REVOKED", after: { reason: "SELLER" }, requestId,
    });
  });
}

// ---- VENDOR_PUSH_SEND --------------------------------------------------------------------------

/** Most browsers one notice reaches (most recently seen first), across all of the seller's members. */
export const MAX_VENDOR_PUSH_DEVICES = 25;
/** Sends in flight at once, and the most one send may take before its outcome counts as unknown. */
export const VENDOR_PUSH_CONCURRENCY = 10;
let sendTimeoutMs = 5_000;
/** Worst case of one job's sends: every send hits the timeout. Must stay well under half the 60 s lease. */
export const vendorPushWorstCaseMs = () => Math.ceil(MAX_VENDOR_PUSH_DEVICES / VENDOR_PUSH_CONCURRENCY) * sendTimeoutMs;
/** Test seam: a shorter send timeout, so the bound can be shown with a slow fake adapter. */
export function setVendorPushSendTimeoutForTests(ms: number) {
  sendTimeoutMs = ms;
}

type Attempt = "SENT" | "SKIPPED" | "GONE" | "RETRY" | "REJECTED" | "UNKNOWN" | "INVALID";
/** Temporary: 408 (the push service timed out), 429 (slow down) and 5xx. Sent again on a later attempt, never revoked. */
const RETRYABLE = (status: number) => status === 408 || status === 429 || status >= 500;
const MAX_ATTEMPTS = 3;

function statusOf(error: unknown): number | undefined {
  return error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : undefined;
}

class SendTimeout extends Error {}

/** The send, cut off after sendTimeoutMs whatever the adapter does (its own timeout is the same). */
async function sendWithin(subscription: PushSubscriptionInput, payload: string, credentials: NonNullable<ReturnType<typeof vapid>>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      sendAlert(subscription, payload, { vapidDetails: credentials, TTL: 3600, timeout: sendTimeoutMs, urgency: "normal" }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SendTimeout()), sendTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Claims the send to one enrolment before leaving the database, so a re-run never sends twice. A new
 * delivery row is inserted (ON CONFLICT DO NOTHING) as FAILED with no status, meaning "handed to the
 * push service, outcome not yet known"; the outcome replaces it. When the row already exists, only a
 * temporary failure (408, 429 or 5xx) is sent again, once per attempt; otherwise its earlier outcome is
 * reported and nothing is sent: SENT or GONE as done, FAILED with no status as unknown (a worker
 * stopped mid-send), FAILED with another status as rejected.
 */
async function claimDelivery(sellerId: string, enrollmentId: string, notificationId: string): Promise<{ id: string } | { earlier: Attempt }> {
  const [fresh] = await db().$queryRaw<{ id: string }[]>`
    INSERT INTO commerce.vendor_push_deliveries (seller_id, enrollment_id, notification_intent_id, state)
    VALUES (${sellerId}::uuid, ${enrollmentId}::uuid, ${notificationId}::uuid, 'FAILED')
    ON CONFLICT (enrollment_id, notification_intent_id) DO NOTHING
    RETURNING id`;
  if (fresh) return fresh;
  const [again] = await db().$queryRaw<{ id: string }[]>`
    UPDATE commerce.vendor_push_deliveries SET http_status = NULL
     WHERE enrollment_id = ${enrollmentId}::uuid AND notification_intent_id = ${notificationId}::uuid
       AND seller_id = ${sellerId}::uuid AND state = 'FAILED' AND (http_status IN (408, 429) OR http_status >= 500)
    RETURNING id`;
  if (again) return again;
  const earlier = await db().vendorPushDelivery.findFirst({
    where: { enrollmentId, notificationIntentId: notificationId, sellerId }, select: { state: true, httpStatus: true },
  });
  if (!earlier || earlier.state !== "FAILED") return { earlier: "SKIPPED" };
  return { earlier: earlier.httpStatus === null ? "UNKNOWN" : "REJECTED" };
}

async function deliver(
  job: ClaimedJob,
  notification: { id: string; sellerId: string },
  enrollment: { id: string; deviceHash: string; subscription: string | null },
  payload: string,
  credentials: NonNullable<ReturnType<typeof vapid>>,
): Promise<Attempt> {
  if (!enrollment.subscription) return "SKIPPED";
  const claim = await claimDelivery(notification.sellerId, enrollment.id, notification.id);
  if ("earlier" in claim) return claim.earlier;
  const deliveryId = claim.id;
  /** The outcome, and when the device can never receive again, its enrolment stopped in the same transaction. */
  const record = (state: "SENT" | "GONE" | "FAILED", httpStatus: number | null, stop?: { deviceHash: string } | { id: string }) =>
    transaction(async (tx) => {
      await tx.vendorPushDelivery.update({ where: { id: deliveryId }, data: { state, httpStatus } });
      if (stop) await tx.vendorPushEnrollment.updateMany({ where: { ...stop, revokedAt: null }, data: { revokedAt: now(), subscription: null } });
    });

  const subscription = storedSubscription(enrollment.subscription);
  if (!subscription) {
    // Corrupt or retired ciphertext never reaches the provider, and is never tried again.
    await record("FAILED", null, { id: enrollment.id });
    return "INVALID";
  }
  let sent: boolean;
  try {
    sent = await sendWithin(subscription, payload, credentials);
  } catch (error) {
    // Only the send's own failure is classified here; a database error while recording is thrown to
    // the handler (see inPool), never mistaken for an unknown send outcome.
    if (error instanceof SendTimeout) {
      // The request may still reach the browser: at most once, so never resent; an operator looks.
      await record("FAILED", null);
      return "UNKNOWN";
    }
    const status = statusOf(error);
    if (status === 404 || status === 410) {
      // The browser dropped the subscription: stop every enrolment of that endpoint and forget it.
      await record("GONE", status, { deviceHash: enrollment.deviceHash });
      return "GONE";
    }
    if (status === undefined) {
      await record("FAILED", null);
      return "UNKNOWN";
    }
    if (RETRYABLE(status)) {
      await record("FAILED", status);
      return job.attempts < MAX_ATTEMPTS ? "RETRY" : "REJECTED";
    }
    // Any other 4xx (400, 401, 403, 413…) is permanent for this subscription: stop it, so it is never
    // tried again (a VAPID key change, a malformed or forged endpoint). 404/410 are gone, 408/429 temporary.
    await record("FAILED", status, { id: enrollment.id });
    return "REJECTED";
  }
  // false: the adapter does not send in this environment (APP_ENV=test), so nothing left the server.
  await record(sent ? "SENT" : "FAILED", null);
  return sent ? "SENT" : "SKIPPED";
}

/**
 * Runs `task` over `items` with at most `limit` in flight, keeping the order of results. When one task
 * throws (a database error), no lane starts another item; the tasks already running finish (each send
 * is bounded by the send timeout), and only then is the first error thrown. So nothing is still
 * sending once the handler has returned, and a later retry of the job never overlaps this run.
 */
async function inPool<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let failure: { error: unknown } | null = null;
  const lane = async () => {
    while (!failure && next < items.length) {
      const i = next++;
      try {
        results[i] = await task(items[i]!);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw (failure as { error: unknown }).error;
  return results;
}

export async function handleVendorPushSend(job: ClaimedJob): Promise<JobOutcome> {
  const notification = await db().vendorNotification.findUnique({
    where: { id: job.entityId }, select: { id: true, sellerId: true, eventType: true },
  });
  if (!notification || !isVendorPushEvent(notification.eventType)) return { kind: "DONE" };
  const credentials = vapid();
  if (!credentials || !(await currentSettings()).vendorPushEnabled) {
    // Nothing to do, and not a failure: recorded once, so an operator can see why nothing was sent.
    await transaction((tx) => audit(tx, {
      actor: SYSTEM_ACTOR, entityType: "vendor_notification", entityId: notification.id,
      action: "VENDOR_PUSH_SKIPPED", after: { errorCode: "PUSH_OFF" },
    }));
    return { kind: "DONE" };
  }
  const copy = VENDOR_PUSH_COPY[notification.eventType];
  const payload = JSON.stringify({ title: copy.title, body: copy.body, path: copy.path });
  // Bounded fan-out (R-H8): at most MAX_VENDOR_PUSH_DEVICES browsers, VENDOR_PUSH_CONCURRENCY at a
  // time, each cut off after the send timeout, so one seller can never hold a worker run (and the
  // payment jobs behind it) past half its lease.
  const enrollments = await db().vendorPushEnrollment.findMany({
    where: { sellerId: notification.sellerId, revokedAt: null, subscription: { not: null }, membership: { isActive: true } },
    select: { id: true, deviceHash: true, subscription: true },
    orderBy: [{ lastSeenAt: "desc" }, { id: "asc" }],
    take: MAX_VENDOR_PUSH_DEVICES,
  });
  const results = await inPool(enrollments, VENDOR_PUSH_CONCURRENCY, (enrollment) => deliver(job, notification, enrollment, payload, credentials));
  if (results.includes("RETRY")) return { kind: "RETRY", afterSeconds: 30 * job.attempts, errorCode: "PUSH_TEMPORARY" };
  if (results.includes("REJECTED")) return { kind: "NEEDS_REVIEW", errorCode: "PUSH_REJECTED" };
  if (results.includes("INVALID")) return { kind: "NEEDS_REVIEW", errorCode: "PUSH_INVALID" };
  if (results.includes("UNKNOWN")) return { kind: "NEEDS_REVIEW", errorCode: "PUSH_UNKNOWN" };
  return { kind: "DONE" };
}
