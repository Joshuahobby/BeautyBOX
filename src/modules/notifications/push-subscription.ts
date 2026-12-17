import { z } from "zod";
import { ECDH } from "node:crypto";

// A browser Web Push subscription, as the shopper and seller apps send it. Shared by shopper order
// alerts (push.ts) and seller push (src/modules/vendors/push.ts); no database or settings imports.

// Never let a browser choose an arbitrary HTTP destination for the worker.
export function allowedEndpoint(value: string) {
  try {
    const url = new URL(value);
    if (
      url.href !== value ||
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      url.hash ||
      url.search ||
      url.pathname.length < 2
    )
      return false;
    return (
      url.hostname === "fcm.googleapis.com" ||
      url.hostname === "updates.push.services.mozilla.com" ||
      url.hostname === "web.push.apple.com" ||
      /^[a-z0-9-]+\.notify\.windows\.com$/.test(url.hostname)
    );
  } catch {
    return false;
  }
}
const encoded = (length: number) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/)
    .refine((v) => {
      const data = Buffer.from(v, "base64url");
      if (data.length !== length || data.toString("base64url") !== v)
        return false;
      if (length !== 65) return true;
      try {
        const point = ECDH.convertKey(data, "prime256v1");
        return data[0] === 4 && Buffer.isBuffer(point) && point.equals(data);
      } catch {
        return false;
      }
    });
export const pushSubscription = z.strictObject({
  endpoint: z.string().max(2048).refine(allowedEndpoint),
  keys: z.strictObject({ auth: encoded(16), p256dh: encoded(65) }),
});
export type PushSubscriptionInput = z.infer<typeof pushSubscription>;
