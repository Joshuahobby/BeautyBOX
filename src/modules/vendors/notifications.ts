import "server-only";
import { emailAdapter } from "@/adapters/registry";
import type { EmailSendResult } from "@/adapters/email/types";
import type { VendorNotification } from "@/generated/prisma/client";
import { backoffSeconds, enqueueJob, type ClaimedJob, type JobOutcome } from "@/modules/jobs/outbox";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError } from "@/modules/shared/errors";
import { decryptField, encryptField } from "@/server/crypto";
import { db, type Tx } from "@/server/db";
import { serverEnv } from "@/server/env";
import { isVendorPushEvent, vendorPushJobKey } from "./push";

export const VENDOR_EMAIL_TEMPLATES = {
  VENDOR_ONBOARDING_SUBMITTED: ["Application received", "We received your shop application. We will email you after review."],
  VENDOR_APPROVED: ["Shop approved", "We approved your shop application. Sign in to your vendor account for next steps."],
  VENDOR_REJECTED: ["Shop application update", "We could not approve your application. Sign in to review the feedback."],
  VENDOR_SUSPENDED: ["Shop suspended", "Your shop has been suspended. Please contact BeautyBOX support."],
  VENDOR_RESUMED: ["Shop reinstated", "Your shop suspension has been lifted."],
  VENDOR_MFA_RESET: ["Two-step verification reset", "Your vendor account is in recovery. Contact BeautyBOX support immediately if you did not request this reset."],
  // The shop's pickup address (DR-213). Nothing about the address goes in an e-mail. Draft copy for the
  // founder and legal review. E-mail only, never a push. The reason BeautyBOX gives for a refusal is shown
  // in the seller app only.
  VENDOR_PICKUP_ADDRESS_REQUESTED: ["Pickup address change received", "We received a request to move your shop's pickup address. Your current address stays in use until BeautyBOX confirms the new one. If you did not make this request, contact BeautyBOX support straight away."],
  VENDOR_PICKUP_ADDRESS_APPROVED: ["Pickup address changed", "BeautyBOX confirmed your new pickup address. Sign in to your seller account to see it. If you did not ask for this, contact BeautyBOX support straight away."],
  VENDOR_PICKUP_ADDRESS_REJECTED: ["Pickup address not changed", "BeautyBOX could not confirm the new pickup address. Your current address stays in use. Sign in to your seller account to see why."],
  // A change to the payout account (spec 4.3, point 4). Nothing about the account goes in the e-mail: no
  // number, name or amount. Draft copy for the founder and legal review. E-mail only, never a push.
  VENDOR_PAYOUT_DESTINATION_CHANGED: ["Payout account changed", "The payout account for your shop was changed. Payouts wait 24 hours while BeautyBOX Finance checks the new account. If you did not make this change, contact BeautyBOX support straight away."],
  // The owner pauses or opens the shop (DR-214). The shop's owners and contact address are told, so a stolen
  // sign-in cannot hide the shop quietly. E-mail only, never a push. Draft copy for the founder and legal review.
  VENDOR_SHOP_PAUSED: ["Shop paused", "Your shop is paused. Shoppers cannot see it or order from it. Orders that are already paid go on as usual. Open it again from the Shop tab when you are ready. If you did not pause it, contact BeautyBOX support straight away."],
  VENDOR_SHOP_OPENED: ["Shop open again", "Your shop is open again. Shoppers can see it and order from it. If you did not do this, contact BeautyBOX support straight away."],
  // The owner closes the shop for good (DR-215). The shop's owners and contact address are told, so a stolen sign-in
  // cannot close the shop quietly. E-mail only, never a push. Draft copy for the founder and legal review.
  VENDOR_SHOP_CLOSED: ["Shop closed", "Your shop is closed and shoppers can no longer see it. BeautyBOX pays the balance in your account on the next payout day, and your statements stay available when you sign in. If you did not close it, contact BeautyBOX support straight away."],
  // BeautyBOX gives notice that it will close the shop, withdraws it, or closes the shop (Seller Agreement 11.4, DR-216).
  // The owners and contact address are told. The reason staff write is kept in the audit and is not in the e-mail.
  // The 14 is the agreement's notice period (CLOSE_NOTICE_DAYS; a unit test ties them). E-mail only, never a push.
  // The wording of these three is final: on 31 December 2026 the founder left it to engineering (DR-220).
  VENDOR_CLOSE_NOTICE_GIVEN: ["BeautyBOX will close your shop", "BeautyBOX has given you 14 days' notice that it will close your shop, under section 11.4 of the Seller Agreement. BeautyBOX may close it 14 days after the date of this e-mail. Orders that are already paid are completed or refunded as the agreement says, and BeautyBOX settles the money with you. Please make sure BeautyBOX has the right payout account for you. If you have questions, contact BeautyBOX support."],
  VENDOR_CLOSE_NOTICE_WITHDRAWN: ["Notice withdrawn", "BeautyBOX has withdrawn its notice that it would close your shop. If you have questions, contact BeautyBOX support."],
  VENDOR_SHOP_CLOSED_BY_BEAUTYBOX: ["Shop closed by BeautyBOX", "BeautyBOX has closed your shop under the Seller Agreement, and shoppers can no longer see it. Orders that are already paid are completed or refunded as the agreement says, and BeautyBOX settles the money with you. Your statements stay available when you sign in. If you have questions, contact BeautyBOX support."],
  // BeautyBOX agrees that the owner of a shop it closed may apply for a new shop, or takes that back (DR-224). The
  // reason staff write is kept in the audit and is not in the e-mail. E-mail only, never a push.
  VENDOR_NEW_SHOP_ALLOWED: ["BeautyBOX agrees that you apply for a new shop", "BeautyBOX has agreed that you can apply for a new shop. Sign in to your seller account and open your closed shop's page: it offers \"Apply for a new shop\", or lists what has to be settled first. It is a new application, and BeautyBOX reviews it like any other. If you have questions, contact BeautyBOX support."],
  VENDOR_NEW_SHOP_CONSENT_WITHDRAWN: ["New shop application not open to you", "BeautyBOX has taken back its agreement that you can apply for a new shop. If you have questions, contact BeautyBOX support."],
  // Product decisions (Staff → Moderation, M2c). Draft copy for the founder and legal review. The note
  // a reviewer writes is shown in the seller app only, never in an e-mail or a push. Approval does not
  // always put the product in the shop (no stock, photos not ready: R16), so the e-mail never says it does.
  VENDOR_PRODUCT_APPROVED: ["Product approved", "BeautyBOX approved your product. Sign in to your seller account to see whether it is in the shop yet."],
  VENDOR_PRODUCT_CHANGES_NEEDED: ["Product changes needed", "BeautyBOX asked for changes to your product. Sign in to your seller account to see what to change."],
  VENDOR_PRODUCT_SUSPENDED: ["Product paused", "BeautyBOX paused one of your products. Sign in to your seller account to see why."],
  // Paid orders (M3b-1). Draft copy for the founder and legal review. Nothing about the order goes in
  // the e-mail or the push: no order number, shopper, items, amount or deadline. The seller signs in to see it.
  VENDOR_ORDER_PAID: ["New paid order", "You have a new paid order to accept. Sign in to your seller account to accept it and pack the items."],
  VENDOR_ORDER_SLA_REMINDER: ["Order waiting for you", "A paid order is still waiting for you to accept it. Sign in to your seller account now, or it may be cancelled."],
} as const;
const templates = VENDOR_EMAIL_TEMPLATES;

type Intent = { sellerId: string; recipientEmail: string; dedupeKey: string } & (
  | { eventType: keyof typeof templates }
  | { eventType: "VENDOR_STEP_UP_OTP"; challengeId: string; otp: string }
);

const jobKey = (notificationId: string) => "vendor-email:" + notificationId;

/** True when seller e-mail cannot leave: no provider, not the real one in production, or Customer messages off. */
export async function vendorEmailIsOff() {
  const { provider } = emailAdapter();
  return provider === "DISABLED" ||
    (serverEnv().APP_ENV === "production" && provider !== "RESEND") ||
    !(await currentSettings()).notificationsEnabled;
}

/** The queued send of one notification, for a caller that wants to run it straight away. */
export async function vendorNotificationJobId(tx: Tx, notificationId: string) {
  const job = await tx.outboxJob.findUniqueOrThrow({ where: { uniqueIntentKey: jobKey(notificationId) }, select: { id: true } });
  return job.id;
}

export async function enqueueVendorNotification(tx: Tx, input: Intent) {
  const { sellerId, recipientEmail, eventType, dedupeKey } = input;
  const payload = input.eventType === "VENDOR_STEP_UP_OTP"
    ? { challengeId: input.challengeId, encryptedOtp: encryptField(input.otp) }
    : {};
  await tx.vendorNotification.createMany({
    data: [{ sellerId, recipientEmail, eventType, dedupeKey, payload }], skipDuplicates: true,
  });
  const stored = await tx.vendorNotification.findUniqueOrThrow({
    where: { dedupeKey }, select: { id: true, sellerId: true, eventType: true, recipientEmail: true, payload: true },
  });
  // The same key with the same content is a replay of the first notice. The same key with other
  // content (another seller, event, recipient or step-up challenge) is a caller error: refused as a
  // 409 conflict, and the first notice stays as it was. The code itself is not compared: it is stored
  // encrypted, and one challenge has one code. The challenge is compared while the queued notice still
  // holds it (a settled notice keeps no payload).
  const storedChallenge = (stored.payload as { challengeId?: unknown } | null)?.challengeId;
  const challengeId = input.eventType === "VENDOR_STEP_UP_OTP" ? input.challengeId : undefined;
  if (
    stored.sellerId !== sellerId || stored.eventType !== eventType || stored.recipientEmail !== recipientEmail ||
    (storedChallenge !== undefined && storedChallenge !== challengeId)
  ) {
    throw new DomainError("CONFLICT", "This notice was already queued with other details.");
  }
  const { id } = stored;
  await enqueueJob(tx, { type: "VENDOR_NOTIFICATION_SEND", uniqueIntentKey: jobKey(id), entityId: id });
  // Seller push only for the approved, zero-PII events: never a step-up code or an MFA reset.
  if (isVendorPushEvent(eventType)) await enqueueJob(tx, { type: "VENDOR_PUSH_SEND", uniqueIntentKey: vendorPushJobKey(id), entityId: id });
  return id;
}

async function render(row: VendorNotification) {
  if (row.eventType !== "VENDOR_STEP_UP_OTP") {
    if (!Object.hasOwn(templates, row.eventType)) return null;
    return templates[row.eventType as keyof typeof templates];
  }
  const { challengeId, encryptedOtp } = row.payload as { challengeId: string; encryptedOtp: string };
  if (!challengeId || !encryptedOtp) return null;
  // The worker may have been offline during a credential or address change.
  const [challenge] = await db().$queryRaw<{ id: string }[]>`
    SELECT c.id FROM commerce.step_up_challenges c
    JOIN commerce.seller_memberships m ON m.seller_id = c.seller_id
      AND m.auth_user_id = c.actor_auth_user_id AND m.credential_epoch = c.credential_epoch
    WHERE c.id = ${challengeId}::uuid AND c.seller_id = ${row.sellerId}::uuid
      AND c.consumed_at IS NULL AND c.attempts < 5 AND c.expires_at > ${now()}
      AND m.is_active AND m.superseded_at IS NULL AND m.mfa_state <> 'RECOVERY_PENDING' AND m.email = ${row.recipientEmail}`;
  if (!challenge) return null;
  return ["Your verification code", `Your BeautyBOX verification code is ${decryptField(encryptedOtp)}. It expires 10 minutes after you requested it. Never share this code.`] as const;
}

const review: JobOutcome = { kind: "NEEDS_REVIEW", errorCode: "SEND_OUTCOME_UNKNOWN" };
const done: JobOutcome = { kind: "DONE" };

export async function handleVendorNotificationSend(job: ClaimedJob): Promise<JobOutcome> {
  const store = db().vendorNotification;
  const id = job.entityId;
  const row = await store.findUnique({ where: { id } });
  if (!row || row.state === "SENT") return done;
  if (row.state === "UNKNOWN") return review;
  if (row.state === "FAILED") return { kind: "NEEDS_REVIEW", errorCode: row.failedReason ?? "EMAIL_FAILED" };
  const sending = { id, state: "SENDING" };
  const unknown = async () => {
    await store.updateMany({
      where: sending, data: { state: "UNKNOWN", failedReason: "SEND_OUTCOME_UNKNOWN", payload: {} },
    });
    return review;
  };
  // A reclaimed lease cannot tell whether the previous worker handed off the message.
  if (row.state === "SENDING") return unknown();

  const adapter = emailAdapter();
  const disabled = await vendorEmailIsOff();
  const message = disabled ? null : await render(row);
  if (!message) {
    const failedReason = disabled ? "EMAIL_DISABLED" : "MESSAGE_UNAVAILABLE";
    await store.updateMany({ where: { id, state: "QUEUED" }, data: { state: "FAILED", failedReason, payload: {} } });
    return done;
  }
  const claim = await store.updateMany({ where: { id, state: "QUEUED" }, data: { state: "SENDING" } });
  if (!claim.count) return review;

  const [subject, text] = message;
  let result: EmailSendResult;
  try {
    result = await adapter.sendTransactional({
      messageIntentId: id, idempotencyKey: `${id}:${job.attempts}`, to: row.recipientEmail,
      subject: "BeautyBOX - " + subject, text, html: `<p>${text}</p>`,
    });
  } catch {
    return unknown();
  }
  if (result.kind === "UNKNOWN") return unknown();
  if (result.kind === "ACCEPTED") {
    const settled = await store.updateMany({
      where: sending, data: { state: "SENT", sentAt: now(), payload: {}, failedReason: null },
    });
    return settled.count ? done : review;
  }
  const retry = job.attempts < 3;
  const settled = await store.updateMany({
    where: sending, data: retry ? { state: "QUEUED" } : { state: "FAILED", failedReason: "EMAIL_FAILED", payload: {} },
  });
  if (!settled.count) return review;
  return retry
    ? { kind: "RETRY", afterSeconds: backoffSeconds(job.attempts, 30, 600), errorCode: "EMAIL_FAILED" }
    : { kind: "NEEDS_REVIEW", errorCode: "EMAIL_FAILED" };
}
