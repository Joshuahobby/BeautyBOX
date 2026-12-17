// Plain-language labels for staff screens (enum values stay in the API).

export const ORDER_STATE_LABEL: Record<string, string> = {
  AWAITING_PAYMENT: "Awaiting payment",
  PAID: "Paid, to prepare",
  PREPARING: "Preparing",
  ON_HOLD: "On hold",
  DISPATCHED: "With rider",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};

export const EXCEPTION_LABEL: Record<string, string> = {
  PAYMENT_MISMATCH: "Payment amount or currency did not match. Finance must review.",
  PAYMENT_NEEDS_REVIEW: "Payment needs finance review.",
  PAYMENT_UNKNOWN: "Payment outcome not yet known.",
  HOLD_STOCK_UNAVAILABLE: "Paid, but stock could not be allocated. Do not dispatch.",
  HOLD_PAYMENT_REVIEW: "On hold for payment review.",
  HOLD_MANUAL: "Put on hold by staff.",
  REFUND_CASE_OPEN: "A refund case is open.",
  REFUND_AMOUNT_MISMATCH: "The provider confirmed a refund for a different amount. Finance must review it.",
  REFUND_NEEDS_REVIEW: "The provider's records for a refund differ from ours. Finance must check the payment with the provider before refunding again.",
  CANCELLATION_REQUESTED: "The customer asked to cancel. Decide before handover.",
  SMS_FAILED: "A message (e-mail or SMS) to the customer could not be sent.",
  SMS_OUTCOME_UNKNOWN: "A message (e-mail or SMS) may or may not have been sent. Check before contacting the customer again.",
};

export const humanize = (value: string) => value.toLowerCase().replaceAll("_", " ");

/** Product publication states as staff see them (Staff → Catalog). */
export const PUBLISH_STATE_LABEL: Record<string, string> = {
  DRAFT: "Draft",
  PUBLISHED: "In the shop",
  ARCHIVED: "Archived",
};

/** Publication checks, short form for the catalog list. */
export const PUBLICATION_CHECK_SHORT: Record<string, string> = {
  MODERATION_REQUIRED: "Seller product not approved",
  SYNTHETIC_RECORD: "Demo/reference record",
  CONTENT_NOT_REVIEWED: "Content not reviewed",
  DESCRIPTION_MISSING: "No description",
  IMAGE_RIGHTS_NOT_CONFIRMED: "Image rights not confirmed",
  NO_APPROVED_PHOTO: "No reviewed photo",
  NO_ACTIVE_VARIANT: "No active variant",
  NO_VERIFIED_STOCK: "No counted stock at the shop",
  CATEGORY_UNPUBLISHED: "Category hidden",
};

/** Publication checks, as the next step to take, for the product screen and bulk results. */
export const PUBLICATION_CHECK_ACTION: Record<string, string> = {
  MODERATION_REQUIRED: "Approve this seller's product in Staff → Moderation first.",
  SYNTHETIC_RECORD: "This is a demo/reference record and can never be published.",
  CONTENT_NOT_REVIEWED: "Confirm the content was reviewed against the packaging.",
  DESCRIPTION_MISSING: "Add a verified description.",
  IMAGE_RIGHTS_NOT_CONFIRMED: "Confirm BeautyBOX has the right to use the photos.",
  NO_APPROVED_PHOTO: "Add at least one photo, then confirm the review and image rights and save.",
  NO_ACTIVE_VARIANT: "Keep at least one active variant.",
  NO_VERIFIED_STOCK: "Count stock held at the shop (Staff → Stock) before publishing.",
  CATEGORY_UNPUBLISHED: "The category is hidden in the shop.",
};

/** Where a seller's product is in Staff → Moderation (Phase 2 M2c). */
export const MODERATION_STATE_LABEL: Record<string, string> = {
  NOT_REQUIRED: "No review needed",
  PENDING_REVIEW: "Waiting for review",
  APPROVED: "Approved",
  REJECTED: "Sent back for changes",
  SUSPENDED: "Paused",
};

export const MODERATION_STATE_TONE: Record<string, "ok" | "warn" | "danger" | "plain"> = {
  NOT_REQUIRED: "plain",
  PENDING_REVIEW: "warn",
  APPROVED: "ok",
  REJECTED: "danger",
  SUSPENDED: "danger",
};
