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
    const claim = await claimIdempotencyKey(tx, { scope: `vendor:${ctx.sellerId}:${ctx.membershipId}:push-enroll`, key: idempotencyKey, requestHash: hash });
    if (claim.kind === "REPLAY") return;
    const at = now();
    const subscription = encryptField(JSON.stringify(input.subscription));
    // A browser belongs to one seller member at a time. Holding the subscription proves it is this
    // browser, so another member's enrolment of it stops (a shared phone never gets both sellers' alerts).
    await tx.vendorPushEnrollment.updateMany({
      where: { deviceHash, revokedAt: null, NOT: { membershipId: ctx.membershipId } },
      data: { revokedAt: at, subscription: null },
    });
    // One row per member and browser. Re-enrolling sets the new subscription and clears revokedAt in
    // the same update, as the active-subscription CHECK requires.
    const row = await tx.vendorPushEnrollment.upsert({
      where: { membershipId_deviceHash: { membershipId: ctx.membershipId, deviceHash } },
      create: { sellerId: ctx.sellerId, membershipId: ctx.membershipId, deviceHash, subscription, lastSeenAt: at },
      update: { subscription, revokedAt: null, lastSeenAt: at },
      select: { id: true },
    });
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "vendor_push_enrollment", entityId: row.id,
      action: "VENDOR_PUSH_ENROLLED", requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "vendor_push_enrollment", resourceId: row.id, responseStatus: 200 });
  });
  return { enrolled: true };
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
      action: "VENDOR_PUSH_REVOKED", requestId,
    });
  });
}

// ---- VENDOR_PUSH_SEND --------------------------------------------------------------------------

type Attempt = "SENT" | "SKIPPED" | "GONE" | "RETRY" | "REJECTED" | "UNKNOWN" | "INVALID";
const RETRYABLE = (status: number) => status === 429 || status >= 500;
const MAX_ATTEMPTS = 3;

function statusOf(error: unknown): number | undefined {
  return error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : undefined;
}

/**
 * Claims the send to one enrolment before leaving the database, so a re-run never sends twice. A new
 * delivery row is inserted (ON CONFLICT DO NOTHING) as FAILED with no status, meaning "handed to the
 * push service, outcome not yet known"; the outcome replaces it. A row that already exists is sent
 * again only when its last outcome was a temporary failure (429 or 5xx), and only once per attempt.
 */
async function claimDelivery(sellerId: string, enrollmentId: string, notificationId: string): Promise<string | null> {
  const [fresh] = await db().$queryRaw<{ id: string }[]>`
    INSERT INTO commerce.vendor_push_deliveries (seller_id, enrollment_id, notification_intent_id, state)
    VALUES (${sellerId}::uuid, ${enrollmentId}::uuid, ${notificationId}::uuid, 'FAILED')
    ON CONFLICT (enrollment_id, notification_intent_id) DO NOTHING
    RETURNING id`;
  if (fresh) return fresh.id;
  const [again] = await db().$queryRaw<{ id: string }[]>`
    UPDATE commerce.vendor_push_deliveries SET http_status = NULL
     WHERE enrollment_id = ${enrollmentId}::uuid AND notification_intent_id = ${notificationId}::uuid
       AND seller_id = ${sellerId}::uuid AND state = 'FAILED' AND (http_status = 429 OR http_status >= 500)
    RETURNING id`;
  return again?.id ?? null;
}

async function deliver(
  job: ClaimedJob,
  notification: { id: string; sellerId: string },
  enrollment: { id: string; deviceHash: string; subscription: string | null },
  payload: string,
  credentials: NonNullable<ReturnType<typeof vapid>>,
): Promise<Attempt> {
  if (!enrollment.subscription) return "SKIPPED";
  const deliveryId = await claimDelivery(notification.sellerId, enrollment.id, notification.id);
  if (!deliveryId) return "SKIPPED";
  const record = (state: "SENT" | "GONE" | "FAILED", httpStatus: number | null) =>
    db().vendorPushDelivery.update({ where: { id: deliveryId }, data: { state, httpStatus } });

  let subscription: PushSubscriptionInput | null = null;
  try {
    const parsed = pushSubscription.safeParse(JSON.parse(decryptField(enrollment.subscription)));
    subscription = parsed.success ? parsed.data : null;
  } catch {
    /* Corrupt or retired ciphertext never reaches the provider. */
  }
  if (!subscription) {
    await record("FAILED", null);
    return "INVALID";
  }
  try {
    const sent = await sendAlert(subscription, payload, { vapidDetails: credentials, TTL: 3600, timeout: 8000, urgency: "normal" });
    // false: the adapter does not send in this environment (APP_ENV=test), so nothing left the server.
    await record(sent ? "SENT" : "FAILED", null);
    return sent ? "SENT" : "SKIPPED";
  } catch (error) {
    const status = statusOf(error);
    if (status === 404 || status === 410) {
      // The browser dropped the subscription: stop every enrolment of that endpoint and forget it.
      await transaction(async (tx) => {
        await tx.vendorPushDelivery.update({ where: { id: deliveryId }, data: { state: "GONE", httpStatus: status } });
        await tx.vendorPushEnrollment.updateMany({
          where: { deviceHash: enrollment.deviceHash, revokedAt: null },
          data: { revokedAt: now(), subscription: null },
        });
      });
      return "GONE";
    }
    await record("FAILED", status ?? null);
    if (status === undefined) return "UNKNOWN";
    return RETRYABLE(status) && job.attempts < MAX_ATTEMPTS ? "RETRY" : "REJECTED";
  }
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
  const enrollments = await db().vendorPushEnrollment.findMany({
    where: { sellerId: notification.sellerId, revokedAt: null, subscription: { not: null }, membership: { isActive: true } },
    select: { id: true, deviceHash: true, subscription: true },
    orderBy: { createdAt: "asc" },
  });
  const results: Attempt[] = [];
  for (const enrollment of enrollments) results.push(await deliver(job, notification, enrollment, payload, credentials));
  if (results.includes("RETRY")) return { kind: "RETRY", afterSeconds: 30 * job.attempts, errorCode: "PUSH_TEMPORARY" };
  if (results.includes("REJECTED")) return { kind: "NEEDS_REVIEW", errorCode: "PUSH_REJECTED" };
  if (results.includes("INVALID")) return { kind: "NEEDS_REVIEW", errorCode: "PUSH_INVALID" };
  if (results.includes("UNKNOWN")) return { kind: "NEEDS_REVIEW", errorCode: "PUSH_UNKNOWN" };
  return { kind: "DONE" };
}
