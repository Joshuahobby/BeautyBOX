import "server-only";
import { sendAlert } from "@/adapters/push/web";
import { currentSettings } from "@/modules/settings/settings";
import { vapid } from "@/modules/settings/mobile";
import type { ClaimedJob, JobOutcome } from "@/modules/jobs/outbox";
import { db, transaction } from "@/server/db";
import { decryptField } from "@/server/crypto";
import { now } from "@/modules/shared/clock";
import { isEvent, type AlertEvent } from "@/pwa/alerts";
import { pushSubscription } from "./push";

export function stillRelevant(event: AlertEvent, state: string, paid: string) {
  switch (event) {
    case "PAYMENT":
      return (
        paid === "PAID" && ["PAID", "PREPARING", "ON_HOLD"].includes(state)
      );
    case "CONFIRMED":
      return paid === "PAID" && ["PAID", "PREPARING"].includes(state);
    default:
      return event === state;
  }
}
export function pushFailure(status: number | undefined, attempts: number) {
  if (status === 404 || status === 410) return "expired";
  if (!status) return "unknown";
  if ((status === 429 || status >= 500) && attempts < 3) return "retry";
  return "stop";
}

export async function handlePushSend(job: ClaimedJob): Promise<JobOutcome> {
  const record = await db().pushDelivery.findUnique({
    where: { id: job.entityId },
    include: {
      enrollment: {
        include: { order: { select: { state: true, paymentState: true } } },
      },
    },
  });
  if (
    !record ||
    !isEvent(record.event) ||
    !["QUEUED", "SENDING"].includes(record.state)
  )
    return { kind: "DONE" };
  const { enrollment: e, event } = record;
  const terminal = event === "CANCELLED" || event === "DELIVERED";
  const finish = async (
    state: "ACCEPTED" | "STOPPED" | "UNKNOWN" | "QUEUED",
    expired = false,
  ) => {
    await transaction(async (tx) => {
      await tx.pushDelivery.update({
        where: { id: record.id },
        data: { state },
      });
      if (expired || (terminal && state !== "QUEUED") || e.expiresAt <= now()) {
        await tx.pushEnrollment.updateMany({
          where: expired ? { deviceHash: e.deviceHash } : { id: e.id },
          data: { subscription: null },
        });
      }
    });
  };
  if (record.state === "SENDING") {
    await finish("UNKNOWN");
    return { kind: "NEEDS_REVIEW", errorCode: "PUSH_UNKNOWN" };
  }
  const credentials = vapid();
  if (
    process.env.SITE_GATE === "on" ||
    !credentials ||
    !e.subscription ||
    e.expiresAt <= now() ||
    !(await currentSettings()).pwaPush ||
    !stillRelevant(event, e.order.state, e.order.paymentState)
  ) {
    await finish("STOPPED");
    return { kind: "DONE" };
  }
  let sub;
  try {
    sub = pushSubscription.safeParse(JSON.parse(decryptField(e.subscription)));
  } catch {
    /* Corrupt or retired ciphertext must never reach the provider. */
  }
  if (!sub?.success) {
    await finish("STOPPED");
    return { kind: "NEEDS_REVIEW", errorCode: "PUSH_INVALID" };
  }
  // Acquire the send intent before leaving the database. A worker crash after
  // this point cannot accidentally redeliver the notification.
  const claim = await db().pushDelivery.updateMany({
    where: {
      id: record.id,
      state: "QUEUED",
      enrollment: { subscription: e.subscription, expiresAt: { gt: now() } },
    },
    data: { state: "SENDING" },
  });
  if (!claim.count) return { kind: "DONE" };
  try {
    const sent = await sendAlert(
      sub.data,
      JSON.stringify({ kind: event, lang: e.locale, orderId: e.orderId }),
      { vapidDetails: credentials, TTL: 300, timeout: 8000, urgency: "normal" },
    );
    if (!sent) {
      await finish("STOPPED");
      return { kind: "DONE" };
    }
  } catch (error) {
    const status =
      error &&
      typeof error === "object" &&
      "statusCode" in error &&
      typeof error.statusCode === "number"
        ? error.statusCode
        : undefined;
    const failure = pushFailure(status, job.attempts);
    if (failure === "retry") {
      await finish("QUEUED");
      return {
        kind: "RETRY",
        afterSeconds: 30 * job.attempts,
        errorCode: "PUSH_TEMPORARY",
      };
    }
    await finish(
      failure === "unknown" ? "UNKNOWN" : "STOPPED",
      failure === "expired",
    );
    if (failure === "expired") return { kind: "DONE" };
    return {
      kind: "NEEDS_REVIEW",
      errorCode: failure === "unknown" ? "PUSH_UNKNOWN" : "PUSH_REJECTED",
    };
  }
  await finish("ACCEPTED");
  return { kind: "DONE" };
}
