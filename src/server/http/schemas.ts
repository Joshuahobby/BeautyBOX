import { z } from "zod";

// Runtime request schemas mirroring docs/api/openapi.json (strict: unknown fields are
// rejected, money and versions are safe integers). Domain rules (phone ranges,
// coverage, stock) are enforced again by the modules.

const safeInt = (min: number) =>
  z.number().int().min(min).max(Number.MAX_SAFE_INTEGER);
const uuid = z.uuid();
const rwPhone = z.string().regex(/^\+2507[0-9]{8}$/, "Use +2507XXXXXXXX");

export const cartLineInput = z.strictObject({
  variantId: uuid,
  quantity: z.number().int().min(1).max(99),
  expectedVersion: safeInt(1),
});

export const replaceCartLineInput = z.strictObject({
  replacementVariantId: uuid,
  expectedVersion: safeInt(1),
});

export const removeCartLineInput = z.strictObject({
  expectedVersion: safeInt(1),
});

export const clearCartInput = z.strictObject({
  expectedVersion: safeInt(1),
});

/** DR-099 (CC-34): Buy Now checks out only this option; other lines are set aside. */
export const buyNowCartInput = z.strictObject({
  variantId: uuid,
  quantity: z.number().int().min(1).max(99),
  expectedVersion: safeInt(1),
});

export const restoreSavedInput = z.strictObject({
  expectedVersion: safeInt(1),
});

export const saveShopInput = z.strictObject({
  expectedVersion: safeInt(1),
  sellerSlug: z.string().min(1).max(120),
});

export const createCheckoutInput = z.strictObject({
  cartId: uuid,
  expectedCartVersion: safeInt(1),
});

export const pointSchema = z.strictObject({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const recipientSchema = z.strictObject({
  name: z.string().min(1).max(120),
  phone: rwPhone,
  // CC-35 (DR-100): optional; the domain checks the format when one is given.
  email: z.string().max(320).optional(),
  landmark: z.string().max(240).optional(),
  instructions: z.string().max(500).optional(),
});

/** A saved delivery address (Phase 2 M4a, DR-201): the checkout's own shape, without the e-mail address.
 * The lengths are checked after invisible characters are gone (customers/addresses.ts); these only bound the work. */
export const customerAddressInput = z.strictObject({
  label: z.string().min(1).max(200),
  recipient: z.strictObject({
    name: z.string().min(1).max(500), phone: rwPhone, landmark: z.string().max(1000).optional(), instructions: z.string().max(2000).optional(),
  }),
  destination: pointSchema,
  isDefault: z.boolean().optional(),
});

/** A review of a delivered product or shop (Phase 2 M4b, DR-204). The words are measured once cleaned (reviews/text.ts). */
export const reviewInput = z.strictObject({
  stars: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
  body: z.string().max(4000).optional(),
  displayName: z.string().max(200).optional(),
  expectedVersion: safeInt(1).nullable(),
});
export const reviewReportInput = z.strictObject({
  reason: z.enum(["NOT_ABOUT_PRODUCT", "OFFENSIVE", "PRIVATE_INFORMATION", "LOOKS_FAKE", "OTHER"]),
});

export const checkoutPatchInput = z.strictObject({
  expectedRevision: safeInt(1),
  recipient: recipientSchema,
  destination: pointSchema,
  destinationConfirmed: z.literal("CUSTOMER_CONFIRMED"),
});

export const quoteInput = z.strictObject({ expectedRevision: safeInt(1) });

export const payRequestInput = z.strictObject({
  expectedRevision: safeInt(1),
  quoteId: uuid,
  acceptedTotalRwf: safeInt(0),
  method: z.enum(["MTN_MOMO_RWA", "AIRTEL_RWA"]),
  payerPhone: rwPhone,
});

export const orderTokenExchangeInput = z.strictObject({
  token: z.string().min(40).max(200),
});

export const orderAccessLookupInput = z.strictObject({
  reference: z.string().min(1).max(32),
  phone: rwPhone,
});

export const cancellationRequestInput = z.strictObject({
  expectedVersion: safeInt(1),
  reason: z.string().min(1).max(500),
});

/** POST /orders/{orderId}/return-requests (M4b). The module cleans the details, then limits them to 500 characters. */
export const returnRequestInput = z.strictObject({
  reason: z.enum(["CHANGE_OF_MIND", "FAULTY", "DAMAGED", "WRONG_ITEM", "EXPIRED"]),
  sealed: z.boolean(),
  lines: z.array(z.strictObject({ orderLineId: z.uuid(), quantity: safeInt(1) })).min(1).max(100),
  details: z.string().max(2000),
});

export const runJobsInput = z.strictObject({
  batchSize: z.number().int().min(1).max(50),
  maxRuntimeSeconds: z.number().int().min(1).max(40),
});

export const productListQuery = z.object({
  q: z.string().max(100).optional(),
  category: z.string().max(80).optional(),
  brand: z.string().max(80).optional(),
  shop: z.string().max(120).optional(),
  minPriceRwf: z.coerce
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  maxPriceRwf: z.coerce
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  availableOnly: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  sort: z.enum(["RELEVANCE", "PRICE_ASC", "PRICE_DESC", "NEWEST"]).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
