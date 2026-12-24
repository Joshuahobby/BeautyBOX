import "server-only";
import { z } from "zod";
import { addSeconds, now } from "@/modules/shared/clock";
import { transaction, type Tx } from "@/server/db";
import { encryptField, hashToken } from "@/server/crypto";
import { orderAccess, type OrderViewer } from "@/modules/orders/access";
import { ORDER_SESSION_TTL_SECONDS } from "@/modules/orders/private-links";
import { DomainError, notFound } from "@/modules/shared/errors";
import { currentSettings } from "@/modules/settings/settings";
import { vapid } from "@/modules/settings/mobile";
import { enqueueJob } from "@/modules/jobs/outbox";
import type { AlertEvent } from "@/pwa/alerts";
import { allowedEndpoint, pushSubscription } from "./push-subscription";

// The subscription shape is shared with seller push (src/modules/vendors/push.ts).
export { allowedEndpoint, pushSubscription };
export const alertInput = z.strictObject({
  orderId: z.uuid(),
  locale: z.enum(["en", "fr"]),
  subscription: pushSubscription,
});
type Subscription = z.infer<typeof pushSubscription>;
function deviceHash(sub: Subscription) {
  return hashToken("push:" + sub.endpoint + ":" + sub.keys.auth);
}
const terminal = (state: string) =>
  state === "DELIVERED" || state === "CANCELLED";

export async function enroll(
  viewer: OrderViewer,
  input: z.infer<typeof alertInput>,
  checkOnly = false,
) {
  return transaction(async (tx) => {
    const { orderId, locale, subscription } = input;
    // Serialize late consent with state changes so a past event cannot be re-sent.
    const rows = await tx.$queryRaw<
      { state: string }[]
    >`SELECT state FROM commerce.orders WHERE id=${orderId}::uuid FOR UPDATE`;
    const access = await orderAccess(orderId, viewer, tx);
    if (!access || !rows[0]) throw notFound();
    const identity = { orderId, deviceHash: deviceHash(subscription) };
    if (checkOnly) {
      const current = await tx.pushEnrollment.findUnique({
        where: { orderId_deviceHash: identity },
      });
      return {
        enabled:
          !!current?.subscription &&
          current.expiresAt > now() &&
          !terminal(rows[0].state),
      };
    }
    const settings = await currentSettings(tx);
    if (
      process.env.SITE_GATE === "on" ||
      !settings.pwaPush ||
      !vapid() ||
      terminal(rows[0].state)
    )
      throw new DomainError(
        "ACTION_NOT_ALLOWED",
        "Order alerts are unavailable.",
      );
    const data = {
      locale,
      // An account session lasts longer than a private link, but its alerts do not.
      expiresAt: access.via === "ACCOUNT"
        ? new Date(Math.min(access.expiresAt.getTime(), addSeconds(now(), ORDER_SESSION_TTL_SECONDS).getTime()))
        : access.expiresAt,
      subscription: encryptField(JSON.stringify(subscription)),
    };
    const existing = await tx.pushEnrollment.findUnique({
      where: { orderId_deviceHash: identity },
    });
    if (existing && !existing.subscription) {
      // Retire old queued jobs when the device opts back in.
      await tx.pushDelivery.updateMany({
        where: { enrollmentId: existing.id, state: "QUEUED" },
        data: { state: "STOPPED" },
      });
    }
    await tx.pushEnrollment.upsert({
      where: { orderId_deviceHash: identity },
      create: { ...identity, ...data },
      update: data,
    });
    return { enabled: true };
  });
}
export async function unsubscribe(subscription: Subscription) {
  // Proof of the browser subscription allows withdrawal even after the guest expires.
  // In a transaction only because that runs again after a deadlock (shared/locks.ts).
  await transaction((tx) => tx.pushEnrollment.updateMany({
    where: {
      deviceHash: deviceHash(subscription),
      subscription: { not: null },
    },
    data: { subscription: null },
  }));
  return { enabled: false };
}

export async function queueAlerts(
  tx: Tx,
  orderId: string,
  ...events: AlertEvent[]
) {
  const enrollments = await tx.pushEnrollment.findMany({
    where: { orderId, subscription: { not: null }, expiresAt: { gt: now() } },
    select: { id: true },
  });
  if (!enrollments.length) return;
  if (!(await currentSettings(tx)).pwaPush) {
    if (events.includes("DELIVERED") || events.includes("CANCELLED"))
      await tx.pushEnrollment.updateMany({
        where: { orderId },
        data: { subscription: null },
      });
    return;
  }
  for (const enrollment of enrollments)
    for (const event of events) {
      const key = { enrollmentId: enrollment.id, event };
      const delivery = await tx.pushDelivery.upsert({
        where: { enrollmentId_event: key },
        create: key,
        update: {},
      });
      await enqueueJob(tx, {
        type: "PUSH_SEND",
        entityId: delivery.id,
        uniqueIntentKey: "web-push:" + delivery.id,
      });
    }
}
