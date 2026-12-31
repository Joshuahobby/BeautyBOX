import { CLOSE_BASES } from "@/lib/close-basis";
import { z } from "@/lib/validation";
import { MODERATION_NOTE_MAX } from "@/modules/catalog/moderation-checks";
import { RETURN_REQUEST_STATES } from "@/modules/returns/policy";
import { hasSensitiveIdentifier, SENSITIVE_REASON_MESSAGE } from "@/modules/shared/sensitive-text";
import { payRequestInput, recipientSchema, pointSchema } from "./schemas";

// Strict runtime schemas for staff requests (docs/api: ProductDraftInput, inventory and
// membership commands). Domain rules (unique SKU, stock bounds) are enforced again in modules.

const safeInt = (min: number) =>
  z.number().int().min(min).max(Number.MAX_SAFE_INTEGER);

export const productDraftInput = z.strictObject({
  title: z.string().min(1).max(180),
  slug: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(120),
  brand: z.string().min(1).max(120),
  categoryId: z.uuid(),
  description: z.string().max(12000),
  variants: z
    .array(
      z.strictObject({
        id: z.uuid().nullable(),
        sku: z.string().min(2).max(64),
        attributes: z.record(z.string(), z.string().max(80)),
        priceRwf: safeInt(1),
        isActive: z.boolean(),
      }),
    )
    .min(1)
    .max(100),
  media: z
    .array(
      z.strictObject({
        storageKey: z.string().min(3).max(200),
        alt: z.string().max(240),
        variantId: z.uuid().nullable(),
        sortOrder: safeInt(0),
      }),
    )
    .max(20),
  contentReviewed: z.boolean(),
  imageRightsConfirmed: z.boolean(),
  isSynthetic: z.boolean(),
});

export const replaceDraftInput = z.strictObject({
  expectedVersion: safeInt(1),
  draft: productDraftInput,
});

export const publicationInput = z.strictObject({
  expectedVersion: safeInt(1),
  state: z.enum(["PUBLISHED", "DRAFT", "ARCHIVED"]),
  reason: z.string().min(1).max(500),
});

export const bulkActionInput = z.strictObject({
  productIds: z.array(z.string().uuid()).min(1).max(100),
  action: z.enum(["PUBLISH", "ARCHIVE"]),
  reason: z.string().min(1).max(500),
});

export const stockAdjustmentInput = z.strictObject({
  lotId: z.uuid(),
  expectedVersion: safeInt(1),
  quantityDelta: z.number().int().min(-1_000_000).max(1_000_000),
  reason: z.string().min(1).max(500),
  reference: z.string().min(1).max(120),
});

export const importRow = z.strictObject({
  sku: z.string().min(1).max(64),
  expectedVariantId: z.uuid().optional(),
  quantityOnHand: safeInt(0),
  ownership: z.enum(["OWNED", "CONSIGNED"]),
  supplierId: z.uuid().nullable(),
  agreementReference: z.string().max(120).nullable(),
  batchReference: z.string().min(1).max(80),
  expiryDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  unitCostRwf: safeInt(0).nullable(),
});

export const importPreviewInput = z.strictObject({
  rows: z.array(importRow).min(1).max(1000),
});

export const importApplyInput = z.strictObject({
  sourceHash: z.string().min(16).max(128),
  reason: z.string().min(1).max(500),
});

export const setStaffRoleInput = z.strictObject({
  expectedVersion: safeInt(1),
  role: z.enum(["ADMIN", "OPERATIONS", "FINANCE", "SUPPORT"]),
  isActive: z.boolean(),
  reason: z.string().min(1).max(500),
});

export const pageQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

// ---------------------------------------------------------------- orders, refunds, access (I09-I11)

const version = safeInt(1);
const reason = z.string().trim().min(1).max(500);
const isoTime = z.iso.datetime({ offset: true });
/** Which rider trip a trip command acts on (M3b-1, CC-54). Left out, it is the order's first trip. */
const fulfillmentId = z.uuid().optional();

export const orderCommandInput = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("DELETE_ORDER"), expectedVersion: version, reason }),
  z.strictObject({ action: z.literal("RESTORE_ORDER"), expectedVersion: version, reason }),
  z.strictObject({
    action: z.literal("EDIT_RECIPIENT"), expectedVersion: version, reason, name: z.string().min(1).max(120), phone: z.string().min(1).max(30), email: z.string().max(254), landmark: z.string().max(240), instructions: z.string().max(500),
  }),
  z.strictObject({
    action: z.literal("START_PREPARATION"),
    expectedVersion: version,
    reason,
  }),
  z.strictObject({
    action: z.literal("ASSIGN_RIDER"),
    expectedVersion: version,
    reason,
    riderReference: z.string().trim().min(1).max(120),
    fulfillmentId,
  }),
  z.strictObject({
    action: z.literal("HAND_OVER"),
    expectedVersion: version,
    reason,
    riderReference: z.string().trim().min(1).max(120),
    occurredAt: isoTime,
    fulfillmentId,
  }),
  z.strictObject({
    action: z.literal("CONFIRM_DELIVERY"),
    expectedVersion: version,
    reason,
    occurredAt: isoTime,
    confirmationReference: z.string().max(200),
    fulfillmentId,
  }),
  z.strictObject({
    action: z.literal("RECORD_FAILED_ATTEMPT"),
    expectedVersion: version,
    reason,
    occurredAt: isoTime,
    custody: z.enum(["RIDER", "BEAUTYBOX", "RECIPIENT"]),
    fulfillmentId,
  }),
  z.strictObject({
    action: z.literal("CANCEL"),
    expectedVersion: version,
    reason,
  }),
  z.strictObject({
    action: z.literal("HOLD"),
    expectedVersion: version,
    reason,
  }),
  z.strictObject({
    action: z.literal("OVERRIDE_DELIVERY_FEE"),
    expectedVersion: version,
    reason,
    deliveryRwf: z.number().int().min(1).max(1_000_000),
  }),
]);

export const staffOrderQuery = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  state: z
    .enum([
      "AWAITING_PAYMENT",
      "PAID",
      "PREPARING",
      "ON_HOLD",
      "DISPATCHED",
      "DELIVERED",
      "CANCELLED",
    ])
    .optional(),
  reference: z.string().trim().max(20).optional(),
  from: isoTime.optional(),
  to: isoTime.optional(),
});

export const refundRequestInput = z.strictObject({
  orderId: z.uuid(),
  receiptId: z.uuid(),
  amountRwf: safeInt(1),
  reason,
});

// CC-53 (part 2): record a customer return (Phase 2 M3a Task 10). `dryRun` computes the refund
// and writes nothing.
export const recordReturnInput = z.strictObject({
  lines: z.array(z.strictObject({ orderLineId: z.uuid(), quantity: safeInt(1) })).min(1).max(100),
  reason: z.enum(["CHANGE_OF_MIND", "FAULTY", "DAMAGED", "WRONG_ITEM", "EXPIRED"]),
  sealed: z.boolean(),
  disposition: z.enum(["RESTOCK", "RETURN_TO_SELLER", "WRITE_OFF"]),
  collectionFeeRwf: safeInt(0),
  note: reason,
  outsideWindowReason: reason.optional(),
  dryRun: z.boolean().optional(),
  // Phase 2 M4b (DR-203): the shopper's open return request that this return answers.
  returnRequestId: z.uuid().optional(),
});

/** GET /staff/return-requests (M4b). */
export const staffReturnRequestQuery = z.strictObject({
  state: z.enum(RETURN_REQUEST_STATES).optional(),
  orderId: z.uuid().optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

/** POST /staff/return-requests/{requestId}/decision (M4b). The module cleans the message, then limits it to 300 characters. */
export const returnDecisionInput = z.strictObject({
  decision: z.enum(["APPROVE", "DECLINE", "CLOSE"]),
  message: z.string().max(1000),
  expectedVersion: version,
});

export const refundDecisionInput = z.strictObject({
  expectedVersion: version,
  decision: z.enum(["APPROVE", "REJECT"]),
  reason,
});

/** CC-18: finance resolves a refund flagged NEEDS_REVIEW. */
export const refundReviewInput = z.strictObject({
  expectedVersion: version,
  outcome: z.enum(["AS_RECORDED", "PAID_BY_PROVIDER"]),
  providerReference: z.string().trim().max(200).nullable().optional(),
  paidAmountRwf: z
    .number()
    .int()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .nullable()
    .optional(),
  reason,
});

export const reasonInput = z.strictObject({ reason });

export const accessReissueInput = z.strictObject({
  expectedVersion: version,
  verificationCaseReference: z.string().trim().min(1).max(120),
  reason,
});

export const uuidPageQuery = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

// ---------------------------------------------------------------- media (contract createMediaUploadIntent / finalizeMedia)

export const mediaIntentInput = z.strictObject({
  purpose: z.enum(["PRODUCT_PHOTO", "PRIVATE_EVIDENCE"]),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  sizeBytes: z.number().int().min(1).max(10_000_000),
});

export const mediaFinalizeInput = z.strictObject({ alt: z.string().max(240) });

// ---------------------------------------------------------------- suppliers and settings (contract supplier/settings operations)

export const supplierCreateInput = z.strictObject({
  name: z.string().max(160),
  agreementReference: z.string().max(120),
});

export const supplierEditInput = z.strictObject({
  expectedVersion: safeInt(1),
  name: z.string().max(160),
  agreementReference: z.string().max(120),
  isActive: z.boolean(),
  reason: z.string().max(500),
});

export const settlementInput = z.strictObject({
  expectedVersion: safeInt(1),
  manualReference: z.string().min(1).max(120),
  reason: z.string().max(500),
});

export const obligationQuery = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  supplierId: z.uuid().optional(),
  state: z.enum(["OPEN", "SETTLED"]).optional(),
});

const nonNegative = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const settingsInput = z.strictObject({
  version: safeInt(1).optional(),
  origin: z
    .strictObject({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .nullable(),
  originLabel: z.string().max(120).nullable(),
  supportPhone: z
    .string()
    .regex(/^\+2507[0-9]{8}$/, "Use +2507XXXXXXXX")
    .nullable(),
  supportEmail: z.email().max(200).nullable(),
  dispatchHours: z.string().max(200).nullable(),
  deliveryPromise: z.string().max(300).nullable(),
  coverageGeoJson: z.record(z.string(), z.unknown()).nullable(),
  tariff: z
    .strictObject({
      baseRwf: nonNegative,
      includedMetres: nonNegative.max(100_000),
      extraRwfPerKm: nonNegative,
      roundingRwf: z.number().int().min(1).max(100_000),
      version: safeInt(1).optional(),
      approved: z.boolean(),
    })
    .nullable(),
  checkoutEnabled: z.boolean(),
  livePaymentsEnabled: z.boolean(),
  // CC-24: customer order messages (e-mail, or SMS when e-mail is off). Optional on input;
  // when left out, the current value is kept.
  pwaInstall: z.boolean().optional(),
  pwaBrowse: z.boolean().optional(),
  pwaCart: z.boolean().optional(),
  pwaRecovery: z.boolean().optional(),
  pwaPush: z.boolean().optional(),
  notificationsEnabled: z.boolean().optional(),
  publicationBlocks: z.array(z.string().max(60)).max(50).optional(),
  parcelLimits: z
    .strictObject({
      maxWeightGrams: z.number().int().min(1).max(100_000).nullable(),
      maxItems: z.number().int().min(1).max(500),
      allowedClasses: z.array(z.string().max(30)).min(1).max(5),
    })
    .nullable(),
  quoteTtlSeconds: z.number().int().min(60).max(3600),
  originApproved: z.boolean(),
  policiesApproved: z.boolean(),
  // CC-44: the Neza pilot. Each field is optional; when left out, the current value is kept.
  nezaEnabled: z.boolean().optional(),
  nezaProfile: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,62}$/).nullable().optional(),
  nezaCurrency: z.string().regex(/^[A-Z]{3}$/, "Use a three-letter currency code").nullable().optional(),
  nezaAllowanceMicros: nonNegative.nullable().optional(),
  // CC-56: lets Neza talk about marketplace shops. Optional; left out, the current value is kept.
  nezaMarketplaceEnabled: z.boolean().optional(),
  // CC-49: vendor sign-up and the marketplace switch. Each is optional; when left out, the current
  // value is kept, so an older settings editor never closes or opens either by accident.
  vendorSignupEnabled: z.boolean().optional(),
  marketplaceEnabled: z.boolean().optional(),
  // CC-51: seller app notifications. Optional; left out, the current value is kept.
  vendorPushEnabled: z.boolean().optional(),
  // Phase 2 M4a: optional shopper accounts. Left out, the current value is kept.
  shopperAccountsEnabled: z.boolean().optional(),
  // Phase 2 M4b: return requests and verified reviews. Left out, the current values are kept.
  returnRequestsEnabled: z.boolean().optional(),
  reviewsEnabled: z.boolean().optional(),
});

export const settingsUpdateInput = z.strictObject({
  expectedVersion: safeInt(1),
  settings: settingsInput,
  reason: z.string().max(500),
});

/** Staff must affirm the customer requested the prompt. */
export const staffPayRequestInput = payRequestInput.extend({ expectedVersion: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), customerConfirmed: z.literal(true) });

export const staffDraftInput = z.strictObject({ lines: z.array(z.strictObject({ variantId: z.uuid(), quantity: z.number().int().min(1).max(99) })).min(1).max(20), recipient: recipientSchema, destination: pointSchema, destinationConfirmed: z.literal("CUSTOMER_CONFIRMED") });
export const staffDraftPayInput = payRequestInput.extend({ draftKey: z.string().min(16).max(128), checkoutId: z.uuid(), customerConfirmed: z.literal(true) });

/** Re-quote an unpaid order's saved pin and basket before another staff prompt. */
export const staffRequoteInput = z.strictObject({ expectedVersion: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) });

// ---- Staff vendor review (CC-49) -------------------------------------------------------------

const SELLER_STATUSES = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "SUSPENDED", "CLOSED"] as const;
const staffReason = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((value) => !hasSensitiveIdentifier(value), { message: SENSITIVE_REASON_MESSAGE });

export const staffVendorQuery = z.strictObject({
  status: z.enum(SELLER_STATUSES).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

export const staffVendorDecisionInput = z.strictObject({
  expectedVersion: safeInt(1),
  decision: z.enum(["APPROVE", "REJECT", "SUSPEND", "RESUME"]),
  reason: staffReason,
  // Required to APPROVE: each document on the reviewer's screen and the digest of its pages.
  documents: z.array(z.strictObject({ docId: z.uuid(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })).max(10).optional(),
});
export type StaffVendorDecisionInput = z.infer<typeof staffVendorDecisionInput>;

// BeautyBOX closes a shop for good (Seller Agreement 11.4, DR-216). The word CLOSE is typed, so a click cannot do it.
export const staffVendorCloseInput = z.strictObject({
  expectedVersion: safeInt(1),
  basis: z.enum(CLOSE_BASES),
  reason: staffReason,
  confirm: z.literal("CLOSE"),
});
export type StaffVendorCloseInput = z.infer<typeof staffVendorCloseInput>;

// Notice that BeautyBOX will close a shop (14 days), or the withdrawing of it (DR-216).
export const staffVendorCloseNoticeInput = z.strictObject({
  expectedVersion: safeInt(1),
  action: z.enum(["GIVE", "WITHDRAW"]),
  reason: staffReason,
});
export type StaffVendorCloseNoticeInput = z.infer<typeof staffVendorCloseNoticeInput>;

// BeautyBOX agrees that the owner of a shop it closed may apply for a new shop, or takes that back (DR-224).
export const staffVendorNewShopConsentInput = z.strictObject({
  expectedVersion: safeInt(1),
  action: z.enum(["ALLOW", "WITHDRAW"]),
  reason: staffReason,
});
export type StaffVendorNewShopConsentInput = z.infer<typeof staffVendorNewShopConsentInput>;

// A shop's request to move its pickup address (DR-213): confirm it or send it back with a reason.
export const staffPickupAddressDecisionInput = z.strictObject({
  expectedVersion: safeInt(1),
  decision: z.enum(["APPROVE", "REJECT"]),
  reason: staffReason,
});
export type StaffPickupAddressDecisionInput = z.infer<typeof staffPickupAddressDecisionInput>;

export const staffVendorCommercialInput = z
  .strictObject({
    expectedVersion: safeInt(1),
    reason: staffReason,
    commissionBpsOverride: z.number().int().min(0).max(5000).nullable().optional(),
    trustedAutoPublish: z.boolean().optional(),
    fastPayoutEnabled: z.boolean().optional(),
  })
  .refine(
    (input) =>
      input.commissionBpsOverride !== undefined ||
      input.trustedAutoPublish !== undefined ||
      input.fastPayoutEnabled !== undefined,
    {
      message: "Change at least one commercial setting.",
      path: ["commissionBpsOverride"],
    },
  );
export type StaffVendorCommercialInput = z.infer<typeof staffVendorCommercialInput>;

export const staffVendorMfaResetInput = z.strictObject({ reason: staffReason });

/** `meta=1|true` answers JSON; otherwise one verified page image (`page` 1..10, default 1). */
export const staffVendorKycQuery = z.strictObject({
  meta: z.enum(["1", "true"]).optional(),
  page: z.string().regex(/^(?:[1-9]|10)$/).optional(),
});

// ---- Staff moderation of seller products (Phase 2 M2c) ----------------------------------------

export const staffModerationQuery = z.strictObject({
  state: z.enum(["PENDING_REVIEW", "APPROVED", "REJECTED", "SUSPENDED"]).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

export const staffModerationDecisionInput = z
  .strictObject({
    expectedVersion: safeInt(1),
    decision: z.enum(["APPROVE", "REJECT", "SUSPEND"]),
    // One answer per check on the reviewer's screen; an unknown check is refused.
    checks: z.strictObject({
      LABEL_PHOTO: z.boolean().optional(),
      NO_BANNED_INGREDIENTS: z.boolean().optional(),
      NO_MEDICAL_CLAIMS: z.boolean().optional(),
    }),
    // Shown to the seller. Required to reject or pause, at most 500 characters and free of sensitive
    // details: decideModeration checks all three with a message for each (T4), so the route only caps
    // the size it reads.
    note: z.string().trim().max(MODERATION_NOTE_MAX * 4).optional(),
    // Required for SUSPEND and refused for APPROVE/REJECT: when true, clears the shop's
    // trustedAutoPublish flag in the same transaction.
    fdaConcern: z.boolean().optional(),
  })
  .superRefine((input, ctx) => {
    if (input.decision === "SUSPEND" && typeof input.fdaConcern !== "boolean") {
      ctx.addIssue({
        code: "custom",
        path: ["fdaConcern"],
        message: "Say whether this pause is for a Rwanda FDA reason.",
      });
    }
    if (input.decision !== "SUSPEND" && input.fdaConcern !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["fdaConcern"],
        message: "Rwanda FDA pause flag applies only when pausing a product.",
      });
    }
  });
export type StaffModerationDecisionInput = z.infer<typeof staffModerationDecisionInput>;

/** GET /staff/reviews and POST /staff/reviews/{reviewId}/decision (Phase 2 M4b, DR-204). */
export const staffReviewQuery = z.strictObject({
  filter: z.enum(["WAITING", "REPORTED", "ALL"]).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
export const staffReviewDecisionInput = z.strictObject({
  decision: z.enum(["PUBLISH_TEXT", "HIDE_TEXT", "HIDE_REVIEW", "RESTORE", "KEEP"]),
  reason: z.string().max(500),
  expectedVersion: safeInt(1),
});

// ---- Marketplace engine: payouts, pickups, split trips and holds (Phase 2 M3b-1, CC-54) --------
//
// Every body is strict (an unknown field is a 422). A reason staff type is refused when it holds a
// phone number or a similar identifier; the modules check that again.

const PAYOUT_STATES = ["DRAFT", "PROCESSING", "PAID", "NEEDS_REVIEW", "FAILED", "CANCELLED"] as const;

/** GET /staff/payouts. */
export const staffPayoutQuery = z.strictObject({
  state: z.enum(PAYOUT_STATES).optional(),
  sellerId: z.uuid().optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
export type StaffPayoutQuery = z.infer<typeof staffPayoutQuery>;

/** POST /staff/payouts. Without an amount the whole matured balance is reserved. */
export const payoutReserveInput = z.strictObject({ sellerId: z.uuid(), amountRwf: safeInt(1).optional() });

/** POST /staff/payouts/{payoutId}/approve. The note is for an administrator approving their own payout. */
export const payoutApproveInput = z.strictObject({ expectedVersion: version, soloApprovalNote: staffReason.optional() });

/** POST /staff/payouts/{payoutId}/resolve. PAID also needs the transfer reference (PAYOUT_REFERENCE_REQUIRED). */
export const payoutResolveInput = z.strictObject({
  expectedVersion: version,
  outcome: z.enum(["PAID", "FAILED", "NEEDS_REVIEW", "CANCELLED"]),
  providerReference: z.string().trim().max(120).optional(),
  note: staffReason,
});

/** POST /staff/refund-obligations/{obligationId}/payment. */
export const directRefundInput = z.strictObject({ reference: z.string().trim().min(1).max(120), note: staffReason });

/** POST /staff/refunds/{refundId}/mismatch. */
export const refundMismatchInput = z.strictObject({
  expectedVersion: version,
  resolution: z.enum(["ACCEPT_PROVIDER_AMOUNT", "RECORD_EXTRA_SHORTFALL", "MARK_UNDER_REVIEW_COMPLETE"]),
  resolvedAmountRwf: safeInt(0).optional(),
  reference: z.string().trim().min(1).max(120),
  reason: staffReason,
});

/** POST /staff/vendors/{sellerId}/payout-destination/verify. */
export const payoutDestinationVerifyInput = z.strictObject({
  expectedVersion: version,
  expectedDestinationVersion: safeInt(0),
  reason: staffReason,
});

/** POST /staff/vendors/{sellerId}/visibility. */
export const sellerVisibilityInput = z.strictObject({ expectedVersion: version, visible: z.boolean(), reason: staffReason });

/** POST /staff/orders/{orderId}/stops/override: Operations confirms a pickup without the shop's code. */
export const stopOverrideInput = z.strictObject({ vendorOrderId: z.uuid(), expectedOrderVersion: version, reason });

/** POST /staff/orders/{orderId}/split: these shops' pickups move to a new rider trip. */
export const splitTripInput = z.strictObject({
  expectedOrderVersion: version,
  vendorOrderIds: z.array(z.uuid()).min(1).max(20).refine((ids) => new Set(ids).size === ids.length),
  reason,
});

/** POST /staff/orders/{orderId}/held-at-hub. */
export const heldAtHubInput = z.strictObject({ fulfillmentId: z.uuid(), held: z.boolean(), reason });

/** POST /staff/orders/{orderId}/complaint-hold. */
export const complaintHoldInput = z.strictObject({ paused: z.boolean(), reason });

/** POST /staff/orders/{orderId}/cancel-suspended-slice. The reason is shown to the shop, so it takes no identifiers. */
export const cancelSuspendedSliceInput = z.strictObject({ vendorOrderId: z.uuid(), expectedVersion: version, reason: staffReason });
