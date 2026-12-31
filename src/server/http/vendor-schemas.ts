import { z } from "@/lib/validation";
import { MAX_PRODUCT_PHOTOS } from "@/lib/vendor-product-form";
import { CLOCK, DAYS } from "@/lib/weekly-hours";
import { normalizeRwandaMobile } from "@/modules/shared/phone";
import { allowedEndpoint, pushSubscription } from "@/modules/notifications/push-subscription";

// Request bodies for /api/v1/vendor (CC-49). Every object is strict: a field the vendor may
// not set (status, commission, trust flags, seller id, review note, storage keys, proofs...)
// is an "unrecognized keys" failure, which the HTTP layer answers with 422. Nothing here
// names a seller: the shop always comes from the signed-in membership.

export const AGREEMENT_VERSION = "2026-12-v1";

const MAX_UPLOAD_BYTES = 10_000_000;

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));

const password = z
  .string()
  .min(12, "Use at least 12 characters.")
  .refine((value) => Buffer.byteLength(value, "utf8") <= 72, "Use at most 72 bytes.")
  .refine((value) => /\p{L}/u.test(value) && /\d/.test(value), "Use letters and a digit.")
  .refine((value) => new Set(value.toLowerCase()).size >= 6, "Use more different characters.");

export const vendorSignupInput = z
  .strictObject({
    email,
    password,
    displayName: z.string().trim().min(2).max(80),
    turnstileToken: z.string().min(1).max(2048),
  })
  .superRefine((value, ctx) => {
    const local = value.email.split("@")[0] ?? "";
    if (local.length >= 4 && value.password.toLowerCase().includes(local)) {
      ctx.addIssue({ code: "custom", path: ["password"], message: "Do not use your e-mail name in the password." });
    }
  });

/** POST /vendor/oauth/intent: what the Google sign-in is for, and the security check's one-use token. */
export const vendorOAuthIntentInput = z.strictObject({
  purpose: z.enum(["signin", "signup"]),
  turnstileToken: z.string().min(1).max(2048),
});
export type VendorOAuthIntentInput = z.infer<typeof vendorOAuthIntentInput>;

const rwandaPhone = z
  .string()
  .transform((value, ctx) => {
    const phone = normalizeRwandaMobile(value);
    if (!phone.ok) {
      ctx.addIssue({ code: "custom", message: "Enter a Rwanda mobile number." });
      return z.NEVER;
    }
    return phone.e164;
  });

const tin = z
  .string()
  .transform((value) => value.replace(/\s+/g, ""))
  .pipe(z.string().regex(/^\d{9}$/));

const clock = z.string().regex(CLOCK, "Use a time such as 08:00.");
/** One day at the dispatch point; null means closed. */
const openingDay = z
  .strictObject({ opens: clock, closes: clock })
  .refine((day) => day.opens < day.closes, { message: "Closing time must be after opening time.", path: ["closes"] })
  .nullable();
const weeklyHours = z
  .strictObject({
    timezone: z.literal("Africa/Kigali"),
    mon: openingDay, tue: openingDay, wed: openingDay, thu: openingDay, fri: openingDay, sat: openingDay, sun: openingDay,
  })
  .refine((week) => DAYS.some((day) => week[day]), "Choose at least one day you are open.");

const dispatch = z.strictObject({
  label: z.string().trim().min(2).max(80),
  addressText: z.string().trim().min(5).max(240),
  // Rwanda's bounding box. The service area itself is checked against the active tariff at submit.
  lat: z.number().min(-2.9).max(-1.0),
  lng: z.number().min(28.8).max(31.0),
  hours: weeklyHours,
});

/** Where riders collect the shop's orders: the part of the dispatch point a seller may ask to move. Hours are not part of it. */
export const pickupAddress = dispatch.pick({ label: true, addressText: true, lat: true, lng: true });
export type PickupAddress = z.infer<typeof pickupAddress>;

const payoutBase = { accountHolderName: z.string().trim().min(2).max(100) };
const payout = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("MTN_MOMO_RWA"), destination: rwandaPhone, ...payoutBase }),
  z.strictObject({ method: z.literal("AIRTEL_RWA"), destination: rwandaPhone, ...payoutBase }),
  z.strictObject({
    method: z.literal("BANK_TRANSFER"),
    destination: z
      .string()
      .transform((value) => value.replace(/[\s-]/g, ""))
      .pipe(z.string().regex(/^[A-Za-z0-9]{6,34}$/)),
    ...payoutBase,
  }),
]);

const uploadRef = z.uuid().nullable();

export const vendorOnboardingDraftInput = z.strictObject({
  expectedVersion: z.number().int().min(1),
  // A precondition, never the identity: the shop always comes from the session. A screen opened for
  // another account is refused with 409 ACCOUNT_CHANGED and nothing is written (CC-51).
  expectedSellerId: z.uuid().optional(),
  // A save made while the seller types. It is counted apart from Save and continue (CC-51).
  autosave: z.boolean().optional(),
  // Idempotency key of this tab's in-flight autosave, when a final save overtakes it.
  supersedes: z.string().regex(/^[A-Za-z0-9_:.\-]{16,128}$/).optional(),
  onboardingStep: z.number().int().min(1).max(4),
  shopName: z.string().trim().min(2).max(80).optional(),
  bio: z.string().trim().max(600).nullable().optional(),
  neighborhood: z.string().trim().min(2).max(80).optional(),
  entityType: z.enum(["REGISTERED_BUSINESS", "INDIVIDUAL"]).optional(),
  contactPhone: rwandaPhone.optional(),
  // As written on the National ID, passport or RDB certificate.
  kycHolderName: z.string().trim().min(2).max(100).optional(),
  businessTin: tin.nullable().optional(),
  dispatch: dispatch.optional(),
  payout: payout.optional(),
  logoUploadId: uploadRef.optional(),
  bannerUploadId: uploadRef.optional(),
});
export type VendorOnboardingDraftInput = z.infer<typeof vendorOnboardingDraftInput>;

export const vendorSubmitInput = z.strictObject({
  expectedSellerId: z.uuid().optional(),
  expectedVersion: z.number().int().min(1),
  challengeId: z.uuid(),
  otp: z.string().regex(/^\d{6}$/),
  turnstileToken: z.string().min(1).max(2048),
  agreementVersion: z.literal(AGREEMENT_VERSION),
  agreementAccepted: z.literal(true),
});
export type VendorSubmitInput = z.infer<typeof vendorSubmitInput>;

export const vendorMediaIntentInput = z.strictObject({
  expectedSellerId: z.uuid().optional(),
  purpose: z.enum(["SHOP_BRANDING", "PRODUCT_PHOTO"]),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  sizeBytes: z.number().int().min(1).max(MAX_UPLOAD_BYTES),
});

// PostgreSQL text and JSONB cannot store NUL or unpaired UTF-16 surrogates.
const productString = z.string().refine(value => !value.includes("\0") && !/\p{Cs}/u.test(value));

export const vendorEndPromotionInput = z.strictObject({ expectedSellerId: z.uuid().optional() });
const dates = { startsAt: z.iso.datetime({ offset: true }), endsAt: z.iso.datetime({ offset: true }) };
const discount = {
  percentOff: z.number().int().min(1).max(90),
  previewConfirmed: z.boolean().optional(),
};
const offer = z.strictObject({ ...discount, ...dates, productId: z.uuid().toLowerCase() });
const bundle = z.strictObject({
  ...discount, ...dates, endsAt: dates.endsAt.optional(), name: productString.trim().min(1).max(80),
  productIds: z.array(z.uuid().toLowerCase()).min(2).max(6).refine(ids => new Set(ids).size === ids.length),
});
const proof = { stepUp: z.strictObject({ challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/) }).optional() };
export const vendorOfferInput = offer.extend({ ...vendorEndPromotionInput.shape, ...proof });
export const vendorBundleInput = bundle.extend({ ...vendorEndPromotionInput.shape, ...proof });
export type VendorOfferInput = z.infer<typeof vendorOfferInput>;
export type VendorBundleInput = z.infer<typeof vendorBundleInput>;
export const onboardingStepUpInput = vendorEndPromotionInput.extend({ action: z.literal("VENDOR_ONBOARDING_SUBMIT") });
// A seller asks to move the shop's pickup address (DR-213). The code is tied to the exact new address and the
// version of the location it was asked against.
const pickupEdit = { expectedVersion: z.int32().positive(), address: pickupAddress };
export const vendorPickupAddressStepUpInput = vendorEndPromotionInput.extend({ action: z.literal("VENDOR_PICKUP_ADDRESS"), ...pickupEdit });
export const vendorPickupAddressInput = vendorEndPromotionInput.extend({
  ...pickupEdit, stepUp: z.strictObject({ challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/) }),
});
export const vendorPickupAddressCancelInput = vendorEndPromotionInput.extend({ changeId: z.uuid(), expectedVersion: z.int32().positive() });
export type VendorPickupAddressInput = z.infer<typeof vendorPickupAddressInput>;
// The owner pauses the shop or opens it again (DR-214). Versioned against the shop.
export const vendorShopStatusInput = vendorEndPromotionInput.extend({ expectedVersion: z.int32().positive(), state: z.enum(["OPEN", "PAUSED"]) });
export type VendorShopStatusInput = z.infer<typeof vendorShopStatusInput>;
// The owner closes the shop for good (DR-215). The code is tied to this shop and its version, and the owner types the word.
export const vendorCloseShopStepUpInput = vendorEndPromotionInput.extend({ action: z.literal("VENDOR_CLOSE_SHOP"), expectedVersion: z.int32().positive() });
export const vendorCloseShopInput = vendorEndPromotionInput.extend({
  expectedVersion: z.int32().positive(), confirm: z.literal("CLOSE"), stepUp: z.strictObject({ challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/) }),
});
export type VendorCloseShopInput = z.infer<typeof vendorCloseShopInput>;
// The owner of an approved or closed shop changes the payout account (DR-222). The code is tied to the exact new
// account and the version of the shop it was asked against.
const payoutEdit = { expectedVersion: z.int32().positive(), payout };
export const vendorPayoutAccountStepUpInput = vendorEndPromotionInput.extend({ action: z.literal("VENDOR_PAYOUT_DESTINATION"), ...payoutEdit });
export const vendorPayoutAccountInput = vendorEndPromotionInput.extend({
  ...payoutEdit, stepUp: z.strictObject({ challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/) }),
});
export type VendorPayoutAccountInput = z.infer<typeof vendorPayoutAccountInput>;
export const vendorStepUpIssueInput = z.discriminatedUnion("action", [
  onboardingStepUpInput,
  vendorEndPromotionInput.extend({ action: z.literal("VENDOR_STEEP_DISCOUNT"), payload: z.union([offer, bundle]) }),
  vendorPickupAddressStepUpInput,
  vendorCloseShopStepUpInput,
  vendorPayoutAccountStepUpInput,
]);
export const vendorMediaFinalizeInput = z.strictObject({ alt: productString.max(240) });

// Leave room for the JSON envelope and multibyte text. The draft command checks
// the 32 KiB JSONB limit separately, against the actual PostgreSQL representation.
export const PRODUCT_BODY_BYTES = 96 * 1024;

const priceRwf = z.number().int().positive();
const stock = z.int32().nonnegative();
const optionLabel = z.enum(["Shade", "Size"]);
const option = z.strictObject({ name: productString.trim().min(1).max(80), priceRwf, stock });
const photos = z.array(z.uuid().toLowerCase()).max(MAX_PRODUCT_PHOTOS)
  .refine(ids => new Set(ids).size === ids.length);
const productText = {
  title: productString.trim().min(1).max(180), brand: productString.trim().min(1).max(120),
  categoryId: z.uuid().toLowerCase(), description: productString.trim().max(12000),
};
const version = z.int32().positive();

// Incomplete inputs can be saved while the seller types. Only finished photo IDs persist.
const composerDraft = z.strictObject({
  title: productString.max(180), brand: productString.max(120), description: productString.max(12000),
  categoryId: z.union([z.uuid(), z.literal("")]), photoUploadIds: photos,
  priceRwf: priceRwf.nullable(), stock: stock.nullable(), optionLabel,
  variants: z.array(z.strictObject({
    name: productString.max(80), priceRwf: priceRwf.nullable(), stock: stock.nullable(),
  }).partial()).max(100),
}).partial();
export type ComposerDraft = z.infer<typeof composerDraft>;
export const vendorProductDraftInput = z.strictObject({
  expectedSellerId: z.uuid().optional(), expectedVersion: version.nullable(), payload: composerDraft,
});

export const submitVendorProductInput = z.strictObject({
  expectedSellerId: z.uuid().optional(), draftId: z.uuid().optional(), expectedVersion: version.optional(),
  ...productText, photoUploadIds: photos.min(1),
  priceRwf: priceRwf.optional(), stock: stock.optional(), optionLabel: optionLabel.optional(),
  variants: z.array(option).min(1).max(100).optional(),
}).refine(v => (v.draftId === undefined) === (v.expectedVersion === undefined))
  .refine(v => v.variants
    ? !!v.optionLabel && v.priceRwf === undefined && v.stock === undefined &&
      new Set(v.variants.map(item => item.name.toLowerCase())).size === v.variants.length
    : !v.optionLabel && v.priceRwf !== undefined && v.stock !== undefined);
export type SubmitVendorProduct = z.infer<typeof submitVendorProductInput>;

export const updateVendorProductInput = z.strictObject({
  ...productText,
  photoUploadIds: photos.min(1),
  variants: z.array(z.strictObject({ id: z.uuid().toLowerCase(), priceRwf })).min(1).max(100)
    .refine(items => new Set(items.map(item => item.id)).size === items.length),
}).partial().extend({ expectedSellerId: z.uuid().optional(), expectedVersion: version })
  .refine(v => Object.keys(v).some(k => k !== "expectedVersion" && k !== "expectedSellerId"));
export type UpdateVendorProduct = z.infer<typeof updateVendorProductInput>;

export const changeVendorStockInput = z.strictObject({
  expectedSellerId: z.uuid().optional(),
  variantId: z.uuid().toLowerCase(),
  expectedVersion: version,
  delta: z.int32().refine(delta => delta !== 0),
});

export const vendorKycIntentInput = z.strictObject({
  expectedSellerId: z.uuid().optional(),
  docType: z.enum(["RDB_CERTIFICATE", "TIN_CERTIFICATE", "NATIONAL_ID", "PASSPORT"]),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp", "application/pdf"]),
  sizeBytes: z.number().int().min(1).max(MAX_UPLOAD_BYTES),
});

// Seller push (Phase 2 M2b; contract CC-51). The device is the browser's Web Push subscription; the
// seller always comes from the session. Revoking needs only the endpoint the browser still holds.
export const vendorPushEnrollInput = z.strictObject({ subscription: pushSubscription });
export type VendorPushEnrollInput = z.infer<typeof vendorPushEnrollInput>;
export const vendorPushRevokeInput = z.strictObject({ endpoint: z.string().max(2048).refine(allowedEndpoint) });
export type VendorPushRevokeInput = z.infer<typeof vendorPushRevokeInput>;
/** Response of POST (true) and DELETE (false) /vendor/push, and of POST /vendor/push/status (the check, which takes vendorPushEnrollInput). */
export const vendorPushResult = z.strictObject({ enrolled: z.boolean() });
/** Response of GET /vendor/app: zero personal data. The push key only while seller push is on. */
export const vendorAppConfigResult = z.strictObject({
  pushKey: z.string().nullable(),
  support: z.strictObject({ whatsapp: z.string().nullable(), phone: z.string().nullable() }),
});
export type VendorAppConfig = z.infer<typeof vendorAppConfigResult>;

// ---- The shop's own orders (Phase 2 M3b-1, CC-54) ------------------------------------------------
//
// Nothing here names an order or a shop: the order comes from the shop's own slice, looked up on the
// server, and the shop from the session. Every body is strict (an unknown field is a 422).

/** The states a shop can filter its orders by. An unpaid slice is never shown to the shop. */
export const VENDOR_ORDER_STATES = [
  "PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "CANCELLED_BEFORE_PICKUP", "ON_HOLD",
] as const;

/** GET /vendor/orders. */
export const vendorOrderQuery = z.strictObject({
  expectedSellerId: z.uuid().optional(),
  state: z.enum(VENDOR_ORDER_STATES).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

/** GET /vendor/money. */
/**
 * The money and statement reads. `formerSellerId` (DR-223, CC-67) asks for an earlier, closed shop of the same
 * sign-in in place of the session's own shop; `expectedSellerId` is always the session's shop.
 */
export const vendorMoneyQuery = z.strictObject({ expectedSellerId: z.uuid().optional(), formerSellerId: z.uuid().optional() });
/** POST /vendor/new-shop: the closed shop the owner was looking at when applying again (DR-223). */
export const vendorNewShopInput = z.strictObject({ closedSellerId: z.uuid() });

/** POST /vendor/orders/{vendorOrderId}/accept and /ready. */
export const vendorOrderStepInput = z.strictObject({ expectedSellerId: z.uuid().optional(), expectedOrderVersion: version });

/** POST /vendor/orders/{vendorOrderId}/pickup-code: the four digits the rider reads out. Never logged. */
export const vendorPickupCodeInput = z.strictObject({ expectedSellerId: z.uuid().optional(), code: z.string().regex(/^\d{4}$/) });

/** POST /vendor/orders/{vendorOrderId}/cancel. */
export const vendorOrderCancelInput = z.strictObject({
  expectedSellerId: z.uuid().optional(),
  expectedOrderVersion: version,
  reason: z.string().trim().min(1).max(500),
});
