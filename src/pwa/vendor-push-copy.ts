// Every approved seller push, shared by the seller worker and the server sender (browser-safe: no
// server imports). A push is zero-PII by construction: fixed English copy reusing the seller e-mail's
// subject and first sentence for the same event, and a fixed /vendor path with no query string.
// VENDOR_STEP_UP_OTP and VENDOR_MFA_RESET are never pushed.

export type VendorPushCopy = { readonly title: string; readonly body: string; readonly path: string };

export const VENDOR_PUSH_COPY = {
  VENDOR_ONBOARDING_SUBMITTED: { title: "Application received", body: "We received your shop application.", path: "/vendor" },
  VENDOR_APPROVED: { title: "Shop approved", body: "We approved your shop application.", path: "/vendor" },
  VENDOR_REJECTED: { title: "Shop application update", body: "We could not approve your application.", path: "/vendor" },
  VENDOR_SUSPENDED: { title: "Shop suspended", body: "Your shop has been suspended.", path: "/vendor" },
  VENDOR_RESUMED: { title: "Shop reinstated", body: "Your shop suspension has been lifted.", path: "/vendor" },
  VENDOR_PRODUCT_APPROVED: { title: "Product approved", body: "BeautyBOX approved your product.", path: "/vendor" },
  VENDOR_PRODUCT_CHANGES_NEEDED: { title: "Product changes needed", body: "BeautyBOX asked for changes to your product.", path: "/vendor" },
  VENDOR_PRODUCT_SUSPENDED: { title: "Product paused", body: "BeautyBOX paused one of your products.", path: "/vendor" },
  VENDOR_ORDER_PAID: { title: "New paid order", body: "You have a new paid order to accept.", path: "/vendor" },
  VENDOR_ORDER_SLA_REMINDER: { title: "Order waiting for you", body: "A paid order is still waiting for you to accept it.", path: "/vendor" },
} as const satisfies Record<string, VendorPushCopy>;

export type VendorPushEvent = keyof typeof VENDOR_PUSH_COPY;

/** Shown for any push that is not exactly an approved entry, so the payload's own text never shows. */
export const VENDOR_PUSH_GENERIC: VendorPushCopy = {
  title: "BeautyBOX Seller",
  body: "You have a new update. Open the app to see it.",
  path: "/vendor",
};

const approved: readonly VendorPushCopy[] = Object.values(VENDOR_PUSH_COPY);

/** The approved entry whose title, body and path all match the payload exactly, or the generic one. */
export function approvedVendorPush(value: unknown): VendorPushCopy {
  if (!value || typeof value !== "object") return VENDOR_PUSH_GENERIC;
  const { title, body, path } = value as Record<string, unknown>;
  return approved.find((entry) => entry.title === title && entry.body === body && entry.path === path) ?? VENDOR_PUSH_GENERIC;
}

/** A tap opens only an approved path; anything else opens /vendor. */
export function approvedVendorPushPath(value: unknown): string {
  return approved.some((entry) => entry.path === value) ? (value as string) : VENDOR_PUSH_GENERIC.path;
}
