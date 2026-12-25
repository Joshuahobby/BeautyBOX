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

/** Where an approved seller product stands in the shop (Staff → Moderation, R17). */
export const SHOP_STATUS_LABEL: Record<string, string> = {
  LIVE: "In the shop",
  WAITING: "Not in the shop yet",
  UNPUBLISHED: "Taken out of the shop by staff",
};

export const SHOP_STATUS_TONE: Record<string, "ok" | "warn" | "danger" | "plain"> = {
  LIVE: "ok",
  WAITING: "warn",
  UNPUBLISHED: "plain",
};

/** Why an approved seller product is not in the shop yet, and what puts it there (R16). */
export const WAITING_FOR_STAFF: Record<string, string> = {
  STOCK: "No stock yet. It goes in the shop on its own when the seller adds stock.",
  PHOTOS: "Its photos are being made ready. It goes in the shop on its own once they are.",
  OTHER: "A publication check still fails. Fix it, then publish the product from Staff → Catalog.",
};

/**
 * What still keeps a seller product out of the shop, as the next step, on the moderation screen. Stock
 * is the seller's to add, not a count at the BeautyBOX shop.
 */
export const MODERATION_BLOCKER_ACTION: Record<string, string> = {
  ...PUBLICATION_CHECK_ACTION,
  NO_VERIFIED_STOCK: "The seller adds stock in the seller app.",
};

/**
 * A seller's own offer or bundle in Staff → Offers and Staff → Bundles (founder, M2c Task 6). Staff can
 * only end it: the seller owns its prices.
 */
export const sellerPromotionLabel = (shopName: string) => `Shop offer · ${shopName}`;

const NO_EMAIL = "No e-mail was sent: the shop has no address to send it to.";
/** What the reviewer hears after a decision (D4): "the seller has been told" only when an e-mail was queued. */
export function moderationDoneMessage(decision: "APPROVE" | "REJECT" | "SUSPEND", sellerNotified: boolean): string {
  const done = { APPROVE: "Product approved.", REJECT: "Product sent back.", SUSPEND: "Product paused." }[decision];
  if (sellerNotified) return decision === "APPROVE" ? `${done} The seller has been told.` : `${done} The seller has been told and can see your note.`;
  return decision === "APPROVE" ? `${done} ${NO_EMAIL}` : `${done} The seller can see your note in the seller app. ${NO_EMAIL}`;
}

// Staff → Reviews (Phase 2 M4b, DR-204).
export const REVIEW_RATING_LABEL: Record<"COUNTED" | "HELD" | "HIDDEN", [string, "ok" | "warn" | "danger" | "plain"]> = {
  COUNTED: ["Stars count", "ok"],
  HELD: ["Stars wait for a check", "warn"],
  HIDDEN: ["Review hidden", "danger"],
};
export const REVIEW_TEXT_LABEL: Record<"NONE" | "PENDING" | "PUBLISHED" | "HIDDEN", [string, "ok" | "warn" | "danger" | "plain"]> = {
  NONE: ["No words", "plain"],
  PENDING: ["Words wait for a check", "warn"],
  PUBLISHED: ["Words public", "ok"],
  HIDDEN: ["Words hidden", "danger"],
};
export const REVIEW_FLAG_LABEL: Record<string, string> = { SELLER: "Written by another seller" };
export const REPORT_REASON_LABEL: Record<string, string> = {
  NOT_ABOUT_PRODUCT: "Not about this product or shop",
  OFFENSIVE: "Offensive",
  PRIVATE_INFORMATION: "Private information",
  LOOKS_FAKE: "Looks fake",
  OTHER: "Something else",
};
