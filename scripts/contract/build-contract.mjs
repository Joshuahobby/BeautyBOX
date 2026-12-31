#!/usr/bin/env node
// The original generator required an external v1.0 handoff that is no longer present.
// Use the exact committed v1.1 contract as the immutable baseline for later additions.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const baselinePath = path.join(
  root,
  "docs/api/baseline/API-Contract-v1.1.openapi.json",
);
const baseline = fs.readFileSync(baselinePath);
const expected =
  "6922d9c35452af687e1ce9884dff15495f7a640a47decc33bfe2061909f8f36c";
if (createHash("sha256").update(baseline).digest("hex") !== expected)
  throw new Error("Immutable v1.1 contract baseline changed.");
const contract = JSON.parse(baseline);
// CC-21: additive atomic option replacement. Existing cart responses are unchanged.
const replacement = structuredClone(
  contract.paths["/cart/lines/{variantId}"].delete,
);
replacement.operationId = "replaceCartLine";
replacement.summary =
  "CC-21: atomically replace an item with an option of the same product";
replacement.description =
  "Preserves quantity, merges an existing target line, revalidates stock/price and invalidates editable checkout quotes. Versioned and idempotent; failures leave the original cart intact.";
replacement.requestBody = {
  required: true,
  content: {
    "application/json": {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["expectedVersion", "replacementVariantId"],
        properties: {
          expectedVersion: {
            type: "integer",
            minimum: 1,
            maximum: 9007199254740991,
          },
          replacementVariantId: { type: "string", format: "uuid" },
        },
      },
    },
  },
};
contract.paths["/cart/lines/{variantId}"].patch = replacement;
// CC-39: staff may correct recipient details with a versioned guarded command.
contract.components.schemas.OrderCommand.oneOf.push({ type: "object", additionalProperties: false, required: ["action", "expectedVersion", "reason", "name", "phone", "email", "landmark", "instructions"], properties: { action: { type: "string", enum: ["EDIT_RECIPIENT"] }, expectedVersion: { type: "integer", minimum: 1, maximum: 9007199254740991 }, reason: { type: "string", minLength: 1, maxLength: 500 }, name: { type: "string", minLength: 1, maxLength: 120 }, phone: { type: "string", minLength: 1, maxLength: 30 }, email: { type: "string", maxLength: 254 }, landmark: { type: "string", maxLength: 240 }, instructions: { type: "string", maxLength: 500 } } });
// CC-40: archived orders remain retained and can be restored.
for (const action of ["DELETE_ORDER", "RESTORE_ORDER"]) contract.components.schemas.OrderCommand.oneOf.push({ type: "object", additionalProperties: false, required: ["action", "expectedVersion", "reason"], properties: { action: { type: "string", enum: [action] }, expectedVersion: { type: "integer", minimum: 1, maximum: 9007199254740991 }, reason: { type: "string", minLength: 1, maxLength: 500 } } });
contract.components.schemas.StaffOrder.properties.archivedAt = { type: ["string", "null"], format: "date-time", description: "Time removed from the staff queue, or null." };
// CC-41: staff may request an authorised mobile-money prompt for an existing checkout.
const staffPayment = structuredClone(contract.paths["/staff/orders/{orderId}/commands"].post);
staffPayment.operationId = "requestStaffOrderPayment";
staffPayment.summary = "Request a customer-approved mobile-money prompt";
staffPayment.description = "Staff confirms the customer requested the prompt. Payment remains unconfirmed until verified. Requires an idempotency key and current order version, checkout revision, quote and accepted total.";
staffPayment.requestBody.content["application/json"].schema = { type: "object", additionalProperties: false, required: ["expectedVersion", "customerConfirmed", "expectedRevision", "quoteId", "acceptedTotalRwf", "method", "payerPhone"], properties: { expectedVersion: { type: "integer", minimum: 1 }, customerConfirmed: { type: "boolean", enum: [true] }, expectedRevision: { type: "integer", minimum: 1 }, quoteId: { type: "string", format: "uuid" }, acceptedTotalRwf: { type: "integer", minimum: 0 }, method: { type: "string", enum: ["MTN_MOMO_RWA", "AIRTEL_RWA"] }, payerPhone: { type: "string" } } };
delete staffPayment.responses["200"];
staffPayment.responses["202"] = { description: "Prompt queued; payment is not yet confirmed.", content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["attemptId", "replayed"], properties: { attemptId: { type: "string", format: "uuid" }, replayed: { type: "boolean" } } } } } };
contract.paths["/staff/orders/{orderId}/payment"] = { post: staffPayment };
// CC-43: re-quote an unpaid order so staff can prompt again after a failed or missed prompt.
const staffRequote = structuredClone(staffPayment);
staffRequote.operationId = "requoteStaffOrder";
staffRequote.summary = "Recalculate delivery for an unpaid order before another staff payment prompt";
staffRequote.description = "Recalculates delivery for the order's saved pin and basket. Contacts nobody and requests no money. Requires orders.payment, an idempotency key and the current order version; refused while a payment is unresolved or after payment. The response carries the reviewed figures for POST /staff/orders/{orderId}/payment.";
staffRequote.requestBody.content["application/json"].schema = { type: "object", additionalProperties: false, required: ["expectedVersion"], properties: { expectedVersion: { type: "integer", minimum: 1, maximum: 9007199254740991 } } };
delete staffRequote.responses["202"];
staffRequote.responses["200"] = { description: "New quote ready; no payment requested.", content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["kind", "expectedRevision", "quoteId", "totalRwf", "deliveryRwf", "validUntil"], properties: { kind: { type: "string", enum: ["READY"] }, expectedRevision: { type: "integer", minimum: 1 }, quoteId: { type: "string", format: "uuid" }, totalRwf: { type: "integer", minimum: 0 }, deliveryRwf: { type: "integer", minimum: 0 }, validUntil: { type: "string", format: "date-time" } } } } } };
contract.paths["/staff/orders/{orderId}/quote"] = { post: staffRequote };
// CC-42: prepare a staff checkout, then request the customer's prompt after review.
const draftPrepare = structuredClone(staffPayment);
draftPrepare.operationId = "prepareStaffOrder";
draftPrepare.summary = "Prepare a staff order for review without requesting payment";
draftPrepare.parameters = [{ $ref: "#/components/parameters/IdempotencyKey" }];
draftPrepare.requestBody.content["application/json"].schema = { type: "object", additionalProperties: false, required: ["lines", "recipient", "destination", "destinationConfirmed"], properties: { lines: { type: "array", minItems: 1, maxItems: 20, items: { type: "object", additionalProperties: false, required: ["variantId", "quantity"], properties: { variantId: { type: "string", format: "uuid" }, quantity: { type: "integer", minimum: 1, maximum: 99 } } } }, recipient: { type: "object", additionalProperties: false, required: ["name", "phone"], properties: { name: { type: "string", minLength: 1, maxLength: 120 }, phone: { type: "string", pattern: "^\\+2507[0-9]{8}$" }, email: { type: "string", maxLength: 320 }, landmark: { type: "string", maxLength: 240 }, instructions: { type: "string", maxLength: 500 } } }, destination: { type: "object", additionalProperties: false, required: ["lat", "lng"], properties: { lat: { type: "number", minimum: -90, maximum: 90 }, lng: { type: "number", minimum: -180, maximum: 180 } } }, destinationConfirmed: { type: "string", enum: ["CUSTOMER_CONFIRMED"] } } };
delete draftPrepare.responses["202"];
draftPrepare.responses["201"] = { description: "Draft ready for review; no payment requested.", content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["checkoutId", "revision", "quoteId", "totalRwf"], properties: { checkoutId: { type: "string", format: "uuid" }, revision: { type: "integer" }, quoteId: { type: "string", format: "uuid" }, totalRwf: { type: "integer" } } } } } };
contract.paths["/staff/orders/drafts"] = { post: draftPrepare };
const draftPayment = structuredClone(staffPayment);
draftPayment.operationId = "requestStaffDraftPayment";
draftPayment.summary = "Request customer-approved payment for the creating staff member's draft";
draftPayment.parameters = [{ $ref: "#/components/parameters/IdempotencyKey" }];
const draftPaymentSchema = draftPayment.requestBody.content["application/json"].schema;
delete draftPaymentSchema.properties.expectedVersion;
draftPaymentSchema.required = draftPaymentSchema.required.filter((field) => field !== "expectedVersion");
draftPaymentSchema.required.push("draftKey", "checkoutId");
draftPaymentSchema.properties.draftKey = { type: "string", minLength: 16, maxLength: 128 };
draftPaymentSchema.properties.checkoutId = { type: "string", format: "uuid" };
contract.paths["/staff/orders/drafts/payment"] = { post: draftPayment };
// CC-22 (DR-059): the recipient's e-mail address. Optional where a recipient is returned
// (checkouts and orders made before it have none); CC-35 makes it optional on updates.
const schemas = contract.components.schemas;
// CC-37: bind a stock receipt to the option selected on the product page.
schemas.InventoryImportRow.properties.expectedVariantId = {
  type: "string",
  format: "uuid",
  description: "Optional expected option ID. The receipt is rejected if the SKU no longer belongs to this option.",
};
schemas.Recipient.properties.email = {
  type: "string",
  format: "email",
  maxLength: 254,
  description:
    "CC-22: where the order confirmation and private order link are e-mailed. Absent on checkouts and orders made before it was collected.",
};
schemas.RecipientInput = structuredClone(schemas.Recipient);
// CC-35 made e-mail optional in checkout; keep the generated contract in sync.
schemas.RecipientInput.required = [...schemas.Recipient.required];
schemas.RecipientInput.description =
  "CC-35: the recipient as sent when a checkout is updated; email is optional.";
schemas.CheckoutPatch.properties.recipient = {
  $ref: "#/components/schemas/RecipientInput",
};
// CC-24: the customer-messages switch in staff settings. Always returned; optional on
// update, where leaving it out keeps the current value.
schemas.Settings.properties.notificationsEnabled = {
  type: "boolean",
  description:
    "CC-24: send customer order messages (e-mail, or SMS when e-mail is off). Optional on update; left out, the current value is kept.",
};
// CC-44 (DR-108): the Neza pilot controls in staff settings. Always returned; each is
// optional on update, where leaving it out keeps the current value (older clients).
Object.assign(schemas.Settings.properties, {
  nezaEnabled: {
    type: "boolean",
    description:
      "CC-44: show the Neza shopping assistant and accept its requests. Off by default. Optional on update; left out, the current value is kept.",
  },
  nezaProfile: {
    type: ["string", "null"],
    pattern: "^[a-z0-9][a-z0-9.-]{0,62}$",
    description:
      "CC-44: approved interpreter profile binding processor, model, price schedule and notice revision; null means guided choices only. Only profiles approved for the environment are accepted. Optional on update; left out, the current value is kept.",
  },
  nezaCurrency: {
    type: ["string", "null"],
    pattern: "^[A-Z]{3}$",
    description:
      "CC-44: billing currency of the monthly allowance; must match the profile's billing currency or typed questions stay off. Optional on update; left out, the current value is kept.",
  },
  nezaAllowanceMicros: {
    type: ["integer", "null"],
    minimum: 0,
    maximum: 9007199254740991,
    description:
      "CC-44: interpreter allowance per UTC calendar month, in millionths of the billing currency. Null or 0 stops typed questions; guided choices keep working. Optional on update; left out, the current value is kept.",
  },
});
schemas.Settings.properties.publicationBlocks.description =
  "Server-computed reasons public checkout must stay closed. CUSTOMER_MESSAGES_DISABLED means the Customer messages switch is off, independently of the e-mail provider.";
// CC-26: bulk publication actions for staff catalog (archive / publish many products at once).
contract.paths["/staff/products/bulk-action"] = {
  post: {
    operationId: "bulkSetProductPublication",
    summary: "Bulk publish or archive catalog items",
    description:
      "Applies one publication action to many products. Each product is processed independently; results include per-product success or failure. Publishing requires all checks to pass per product; archive always succeeds with a reason. Synthetic/reference records cannot publish but can be archived.",
    security: [{ StaffSession: [] }],
    responses: {
      200: {
        description: "Per-product results",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/BulkActionResponse" },
          },
        },
      },
      default: {
        description: "Structured failure; use HTTP 400/401/403/409/422/429/503 as appropriate.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
          },
        },
      },
    },
    parameters: [
      { $ref: "#/components/parameters/IdempotencyKey" },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/BulkActionInput" },
        },
      },
    },
    "x-required-roles": ["ADMIN", "OPERATIONS"],
  },
};
schemas.FieldError = {
  type: "object",
  properties: {
    field: { type: "string" },
    message: { type: "string" },
  },
  required: ["field", "message"],
  additionalProperties: false,
};
schemas.BulkActionInput = {
  type: "object",
  properties: {
    productIds: {
      type: "array",
      items: { type: "string", format: "uuid" },
      minItems: 1,
      maxItems: 100,
    },
    action: {
      type: "string",
      enum: ["PUBLISH", "ARCHIVE"],
    },
    reason: {
      type: "string",
      minLength: 1,
      maxLength: 500,
    },
  },
  required: ["productIds", "action", "reason"],
  additionalProperties: false,
};
schemas.BulkActionResult = {
  type: "object",
  properties: {
    productId: { type: "string", format: "uuid" },
    ok: { type: "boolean" },
    publishState: {
      type: "string",
      enum: ["PUBLISHED", "ARCHIVED"],
    },
    code: { type: "string" },
    message: { type: "string" },
    fieldErrors: {
      type: "array",
      items: { $ref: "#/components/schemas/FieldError" },
    },
  },
  required: ["productId", "ok"],
  additionalProperties: false,
};
schemas.BulkActionResponse = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: { $ref: "#/components/schemas/BulkActionResult" },
    },
  },
  required: ["results"],
  additionalProperties: false,
};
// CC-27 (DR-073): real offers. Catalogue and cart responses carry the live offer; staff
// create offers and end them early. Response additions are optional so older clients keep
// working; the server always sends them.
schemas.Variant.properties.regularPriceRwf = {
  type: ["integer", "null"],
  minimum: 1,
  description:
    "CC-27: the regular price when a live offer lowers priceRwf (which is what the shopper pays); null otherwise.",
};
schemas.Product.properties.offer = {
  oneOf: [
    { type: "null" },
    {
      type: "object",
      additionalProperties: false,
      required: ["percentOff", "campaign", "endsAt"],
      properties: {
        percentOff: { type: "integer", minimum: 1, maximum: 90 },
        campaign: { type: "string", minLength: 1, maxLength: 80 },
        endsAt: { type: "string", format: "date-time" },
      },
    },
  ],
  description:
    "CC-27: the live offer on this product (all its variants), or null.",
};
schemas.CartLine.properties.regularUnitPriceRwf = {
  type: ["integer", "null"],
  minimum: 1,
  description:
    "CC-27: the regular unit price when a live offer lowers unitPriceRwf (the price charged); null otherwise.",
};
schemas.CartLine.properties.offerPercentOff = {
  type: ["integer", "null"],
  minimum: 1,
  maximum: 90,
  description: "CC-27: the live offer's percentage on this line, or null.",
};
schemas.StaffOffer = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "productId",
    "productTitle",
    "productBrand",
    "campaign",
    "percentOff",
    "startsAt",
    "endsAt",
    "endedAt",
    "status",
    "isDemo",
    "version",
    "shopName",
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    productId: { type: "string", format: "uuid" },
    productTitle: { type: "string" },
    productBrand: { type: "string" },
    shopName: {
      type: ["string", "null"],
      description: "CC-52: the seller shop that runs this offer on its own product (staff can only end it); null for a BeautyBOX offer.",
    },
    campaign: { type: "string", minLength: 1, maxLength: 80 },
    percentOff: { type: "integer", minimum: 1, maximum: 90 },
    startsAt: { type: "string", format: "date-time" },
    endsAt: { type: "string", format: "date-time" },
    endedAt: { type: ["string", "null"], format: "date-time" },
    status: { type: "string", enum: ["SCHEDULED", "LIVE", "ENDED"] },
    isDemo: { type: "boolean" },
    version: { type: "integer", minimum: 1 },
  },
};
schemas.StaffOfferList = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: { type: "array", items: { $ref: "#/components/schemas/StaffOffer" } },
  },
};
schemas.OfferInput = {
  type: "object",
  additionalProperties: false,
  required: ["productIds", "campaign", "percentOff", "startsAt", "endsAt"],
  properties: {
    productIds: {
      type: "array",
      items: { type: "string", format: "uuid" },
      minItems: 1,
      maxItems: 100,
    },
    campaign: { type: "string", minLength: 1, maxLength: 80 },
    percentOff: { type: "integer", minimum: 1, maximum: 90 },
    startsAt: { type: "string", format: "date-time" },
    endsAt: { type: "string", format: "date-time" },
  },
};
schemas.EndOfferInput = {
  type: "object",
  additionalProperties: false,
  required: ["expectedVersion", "reason"],
  properties: {
    expectedVersion: { type: "integer", minimum: 1, maximum: 2147483647 },
    reason: { type: "string", minLength: 1, maxLength: 500 },
  },
};
// CC-36 (DR-101): edit a scheduled or live offer, and end many offers at once.
schemas.UpdateOfferInput = {
  type: "object",
  additionalProperties: false,
  required: ["expectedVersion", "campaign", "percentOff", "startsAt", "endsAt", "reason"],
  properties: {
    expectedVersion: { type: "integer", minimum: 1, maximum: 2147483647 },
    campaign: { type: "string", minLength: 1, maxLength: 80 },
    percentOff: { type: "integer", minimum: 1, maximum: 90 },
    startsAt: { type: "string", format: "date-time" },
    endsAt: { type: "string", format: "date-time" },
    reason: { type: "string", minLength: 1, maxLength: 500 },
  },
};
schemas.BulkEndOffersInput = {
  type: "object",
  additionalProperties: false,
  required: ["offerIds", "reason"],
  properties: {
    offerIds: {
      type: "array",
      items: { type: "string", format: "uuid" },
      minItems: 1,
      maxItems: 100,
    },
    reason: { type: "string", minLength: 1, maxLength: 500 },
  },
};
schemas.BulkEndOfferItemResult = {
  type: "object",
  additionalProperties: false,
  required: ["offerId", "ok"],
  properties: {
    offerId: { type: "string", format: "uuid" },
    ok: { type: "boolean" },
    status: { type: "string", enum: ["ENDED"] },
    code: { type: "string" },
    message: { type: "string" },
  },
};
schemas.BulkEndOffersResult = {
  type: "object",
  additionalProperties: false,
  required: ["results"],
  properties: {
    results: { type: "array", items: { $ref: "#/components/schemas/BulkEndOfferItemResult" } },
  },
};
const staffError = {
  description:
    "Structured failure; use HTTP 400/401/403/404/409/422/429/503 as appropriate.",
  content: {
    "application/json": { schema: { $ref: "#/components/schemas/Error" } },
  },
};
contract.paths["/staff/offers"] = {
  get: {
    operationId: "listOffers",
    summary: "CC-27: offers that are scheduled or live (all offers with include=all)",
    security: [{ StaffSession: [] }],
    parameters: [
      {
        name: "include",
        in: "query",
        required: false,
        schema: { type: "string", enum: ["current", "all"] },
      },
    ],
    responses: {
      200: {
        description: "Offers",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/StaffOfferList" },
          },
        },
      },
      default: staffError,
    },
    "x-required-roles": ["ADMIN", "OPERATIONS"],
  },
  post: {
    operationId: "createOffers",
    summary: "CC-27: put products on offer for a period",
    description:
      "One offer per product: a percentage off every active variant between startsAt and endsAt. Fails as a whole if a product is archived or already has an offer in that period.",
    security: [{ StaffSession: [] }],
    parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/OfferInput" },
        },
      },
    },
    responses: {
      201: {
        description: "The offers created",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/StaffOfferList" },
          },
        },
      },
      default: staffError,
    },
    "x-required-roles": ["ADMIN", "OPERATIONS"],
  },
};
contract.paths["/staff/offers/{offerId}/end"] = {
  post: {
    operationId: "endOffer",
    summary: "CC-27: end a scheduled or live offer now",
    security: [{ StaffSession: [] }],
    parameters: [
      { $ref: "#/components/parameters/IdempotencyKey" },
      {
        name: "offerId",
        in: "path",
        required: true,
        schema: { type: "string", format: "uuid" },
      },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/EndOfferInput" },
        },
      },
    },
    responses: {
      200: {
        description: "The ended offer",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/StaffOffer" },
          },
        },
      },
      default: staffError,
    },
    "x-required-roles": ["ADMIN", "OPERATIONS"],
  },
};
contract.paths["/staff/offers/{offerId}"] = {
  patch: {
    operationId: "updateOffer",
    summary: "CC-36: edit a scheduled or live offer",
    description:
      "Updates the campaign, percentage off, or start/end window of a scheduled or live offer, recording an audit event with a reason.",
    security: [{ StaffSession: [] }],
    parameters: [
      { $ref: "#/components/parameters/IdempotencyKey" },
      {
        name: "offerId",
        in: "path",
        required: true,
        schema: { type: "string", format: "uuid" },
      },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/UpdateOfferInput" },
        },
      },
    },
    responses: {
      200: {
        description: "The updated offer",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/StaffOffer" },
          },
        },
      },
      default: staffError,
    },
    "x-required-roles": ["ADMIN", "OPERATIONS"],
  },
};
contract.paths["/staff/offers/bulk-end"] = {
  post: {
    operationId: "bulkEndOffers",
    summary: "CC-36: end multiple scheduled or live offers with one reason",
    description:
      "Processes each offer id independently and returns per-offer results. Retrying with the same Idempotency-Key and reason replays already-ended offers cleanly.",
    security: [{ StaffSession: [] }],
    parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/BulkEndOffersInput" },
        },
      },
    },
    responses: {
      200: {
        description: "Per-offer results",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/BulkEndOffersResult" },
          },
        },
      },
      default: staffError,
    },
    "x-required-roles": ["ADMIN", "OPERATIONS"],
  },
};
// CC-28 (DR-075): bundles. Cart and order lines carry the bundle saving taken off the line
// total; staff create bundles and end them early. Response additions are optional so older
// clients keep working; the server always sends them.
schemas.CartLine.properties.bundleSavingRwf = {
  type: "integer",
  minimum: 0,
  description:
    "CC-28: the bundle saving taken off this line (0 when none). lineTotalRwf = unitPriceRwf × quantity − bundleSavingRwf.",
};
schemas.CartLine.properties.bundleNames = {
  type: "array",
  items: { type: "string", minLength: 1, maxLength: 80 },
  description: "CC-28: the bundles that gave this line its saving (empty when none).",
};
schemas.OrderLine.properties.bundleSavingRwf = {
  type: "integer",
  minimum: 0,
  description:
    "CC-28: the bundle saving taken off this line when the order was placed (0 when none). lineTotalRwf = unitPriceRwf × quantity − bundleSavingRwf.",
};
schemas.StaffBundle = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "percentOff", "products", "startsAt", "endsAt", "endedAt", "status", "isDemo", "version", "shopName"],
  properties: {
    id: { type: "string", format: "uuid" },
    name: { type: "string", minLength: 1, maxLength: 80 },
    shopName: {
      type: ["string", "null"],
      description: "CC-52: the seller shop that runs this bundle of its own products (staff can only end it); null for a BeautyBOX bundle.",
    },
    percentOff: { type: "integer", minimum: 1, maximum: 90 },
    products: {
      type: "array",
      minItems: 2,
      maxItems: 6,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "brand"],
        properties: {
          id: { type: "string", format: "uuid" },
          title: { type: "string" },
          brand: { type: "string" },
        },
      },
    },
    startsAt: { type: "string", format: "date-time" },
    endsAt: { type: ["string", "null"], format: "date-time" },
    endedAt: { type: ["string", "null"], format: "date-time" },
    status: { type: "string", enum: ["SCHEDULED", "LIVE", "ENDED"] },
    isDemo: { type: "boolean" },
    version: { type: "integer", minimum: 1 },
  },
};
schemas.StaffBundleList = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: { type: "array", items: { $ref: "#/components/schemas/StaffBundle" } },
  },
};
schemas.BundleInput = {
  type: "object",
  additionalProperties: false,
  required: ["name", "percentOff", "productIds", "startsAt", "endsAt"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 80 },
    percentOff: { type: "integer", minimum: 1, maximum: 90 },
    productIds: {
      type: "array",
      items: { type: "string", format: "uuid" },
      minItems: 2,
      maxItems: 6,
    },
    startsAt: { type: "string", format: "date-time" },
    endsAt: { type: ["string", "null"], format: "date-time" },
  },
};
schemas.EndBundleInput = schemas.EndOfferInput;
contract.paths["/staff/bundles"] = {
  get: {
    operationId: "listBundles",
    summary: "CC-28: bundles that are scheduled or live (all bundles with include=all)",
    security: [{ StaffSession: [] }],
    parameters: [
      {
        name: "include",
        in: "query",
        required: false,
        schema: { type: "string", enum: ["current", "all"] },
      },
    ],
    responses: {
      200: {
        description: "Bundles",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/StaffBundleList" },
          },
        },
      },
      default: staffError,
    },
    "x-required-roles": ["ADMIN", "OPERATIONS"],
  },
  post: {
    operationId: "createBundle",
    summary: "CC-28: sell 2 to 6 products together for less",
    description:
      "While live, each complete set in a cart takes percentOff off each product's regular price; a product on a better offer keeps its offer price (savings never stack). Fails if a product is archived, repeated, or if real and demo products are mixed. endsAt null means no end.",
    security: [{ StaffSession: [] }],
    parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/BundleInput" },
        },
      },
    },
    responses: {
      201: {
        description: "The bundle created",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/StaffBundle" },
          },
        },
      },
      default: staffError,
    },
    "x-required-roles": ["ADMIN", "OPERATIONS"],
  },
};
contract.paths["/staff/bundles/{bundleId}/end"] = {
  post: {
    operationId: "endBundle",
    summary: "CC-28: end a scheduled or live bundle now",
    security: [{ StaffSession: [] }],
    parameters: [
      { $ref: "#/components/parameters/IdempotencyKey" },
      {
        name: "bundleId",
        in: "path",
        required: true,
        schema: { type: "string", format: "uuid" },
      },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/EndBundleInput" },
        },
      },
    },
    responses: {
      200: {
        description: "The ended bundle",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/StaffBundle" },
          },
        },
      },
      default: staffError,
    },
    "x-required-roles": ["ADMIN", "OPERATIONS"],
  },
};
// CC-32 (DR-095): clear cart. Bulk remove all items from the active cart.
contract.paths["/cart"].delete = {
  operationId: "clearCart",
  summary: "CC-32: remove all items from the active cart",
  description:
    "Deletes all cart lines atomically. Versioned and idempotent; requires current cart version. Fails if cart is in PAYMENT_PENDING or no active cart exists.",
  security: [{ GuestSession: [] }],
  parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
  requestBody: {
    required: true,
    content: {
      "application/json": {
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["expectedVersion"],
          properties: {
            expectedVersion: {
              type: "integer",
              minimum: 1,
              maximum: 9007199254740991,
            },
          },
        },
      },
    },
  },
  responses: {
    200: {
      description: "The updated cart with all lines removed",
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/Cart" },
        },
      },
    },
    default: {
      description:
        "Structured failure; use HTTP 400/401/403/409/422/429/503 as appropriate.",
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/Error" },
        },
      },
    },
  },
};

// CC-29 (DR-076): distance-band delivery routing. The staff order response carries the
// straight-line distance from Silverback Mall (metres, null when not stored), so
// Staff → Orders can show the band and fee alongside the order.
schemas.StaffOrder.properties.distanceMetres = {
  type: ["integer", "null"],
  minimum: 0,
  description:
    "CC-29: the straight-line distance from Silverback Mall to the delivery pin in metres; " +
    "stored on quotes and orders when the routing provider keeps it (bands and fake), null otherwise.",
};

// CC-30 (DR-090): private-link-safe order tracking lookup.
schemas.OrderAccessLookupInput = {
  type: "object",
  additionalProperties: false,
  required: ["reference", "phone"],
  properties: {
    reference: { type: "string", minLength: 1, maxLength: 32 },
    phone: { type: "string", pattern: "^\\+2507[0-9]{8}$" },
  },
};
schemas.OrderAccessLookupResult = {
  type: "object",
  additionalProperties: false,
  required: ["status"],
  properties: {
    status: { type: "string", enum: ["READY", "LINK_SENT_IF_MATCH"] },
    orderId: { type: "string", format: "uuid" },
  },
};
contract.paths["/order-access/lookup"] = {
  post: {
    operationId: "lookupOrderAccess",
    summary: "CC-30: look up an order by reference and phone without leaking order PII",
    description:
      "Returns READY with orderId only when the caller already holds valid access for that matching order; otherwise queues a fresh one-time private link to the order's e-mail when matched and returns LINK_SENT_IF_MATCH whether or not an order matched.",
    security: [],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/OrderAccessLookupInput" },
        },
      },
    },
    responses: {
      200: {
        description: "Lookup outcome",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/OrderAccessLookupResult" },
          },
        },
      },
      default: staffError,
    },
  },
};

// CC-31 (DR-093): delivery location check for the shop's "Deliver to" picker.
schemas.DeliveryCheck = {
  type: "object",
  additionalProperties: false,
  required: ["status", "feeRwf", "bandLabel"],
  properties: {
    status: {
      type: "string",
      enum: ["DELIVERABLE", "STAFF_REVIEW", "OUTSIDE_COVERAGE"],
    },
    feeRwf: { type: ["integer", "null"], minimum: 0 },
    bandLabel: { type: ["string", "null"] },
  },
};
contract.paths["/delivery/check"] = {
  post: {
    operationId: "checkDeliveryLocation",
    summary: "CC-31: does the shop deliver to this pin, and the distance-band fee",
    description:
      "Checks a pin against the configured coverage polygon. With distance-band pricing (DR-076) it also returns the band fee, or STAFF_REVIEW beyond 20 km; with road-distance pricing feeRwf is null and the fee is shown at checkout. No route provider call, nothing stored, and not a quote: checkout prices the confirmed pin before payment.",
    security: [{ GuestSession: [] }],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/Point" },
        },
      },
    },
    responses: {
      200: {
        description: "Coverage and fee for the pin",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/DeliveryCheck" },
          },
        },
      },
      default: staffError,
    },
  },
};

// CC-33 (DR-097): return a product to draft. DRAFT takes a published product out of the
// shop without archiving it, and brings an archived product back so it can be edited.
{
  const publication = contract.paths["/staff/products/{productId}/publication"].post;
  publication.summary = "Publish, withdraw to draft or archive a catalog item";
  publication.description +=
    " CC-33: state DRAFT takes a published product out of the shop without archiving it, and returns an archived product to draft so it can be edited again. Asking for the state the product is already in changes nothing and writes no audit event.";
  publication.requestBody.content["application/json"].schema.properties.state.enum = ["PUBLISHED", "DRAFT", "ARCHIVED"];
}

// CC-34 (DR-099): Buy Now checks out only the chosen option. The cart's other lines are set
// aside for the same session and come back after payment or on request. Cart responses
// carry a summary of what is set aside.
schemas.Cart.properties.savedForLater = {
  description:
    "CC-34 addition: lines Buy Now set aside for this session (DR-099), or null when there are none.",
  anyOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["lineCount", "itemCount"],
      properties: {
        lineCount: { type: "integer", minimum: 1, maximum: 9007199254740991 },
        itemCount: { type: "integer", minimum: 1, maximum: 9007199254740991 },
      },
    },
    { type: "null" },
  ],
};
schemas.Cart.required.push("savedForLater");
{
  const cartResponse = (description) => ({
    200: {
      description,
      content: { "application/json": { schema: { $ref: "#/components/schemas/Cart" } } },
    },
    default: {
      description: "Structured failure; use HTTP 400/401/403/404/409/422/429/503 as appropriate.",
      content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
    },
  });
  const versionOnly = { type: "integer", minimum: 1, maximum: 9007199254740991 };
  contract.paths["/cart/buy-now"] = {
    post: {
      operationId: "buyNowCart",
      summary: "CC-34: keep only this option in the cart for Buy Now",
      description:
        "Sets every other line in the active cart aside for this session and sets the chosen option to the requested quantity, after the usual availability and price checks. Set-aside lines return to the session's cart after the order is paid, or through POST /cart/saved/restore. Versioned and idempotent; fails without changes if the cart has a payment pending, the version is stale or the option is unavailable.",
      security: [{ GuestSession: [] }],
      parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["variantId", "quantity", "expectedVersion"],
              properties: {
                variantId: { type: "string", format: "uuid" },
                quantity: { type: "integer", minimum: 1, maximum: 99 },
                expectedVersion: versionOnly,
              },
            },
          },
        },
      },
      responses: cartResponse("The cart holding only the chosen option"),
    },
  };
  contract.paths["/cart/saved/restore"] = {
    post: {
      operationId: "restoreSavedCartLines",
      summary: "CC-34: move set-aside lines back into the cart",
      description:
        "Merges the lines Buy Now set aside into the active cart (quantities add up to 99 per option; a price that changed meanwhile is shown as a change). A no-op when nothing is set aside. Versioned and idempotent; fails without changes if the cart has a payment pending or the version is stale.",
      security: [{ GuestSession: [] }],
      parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["expectedVersion"],
              properties: { expectedVersion: versionOnly },
            },
          },
        },
      },
      responses: cartResponse("The cart with the set-aside lines moved back"),
    },
  };
}


// CC-38: versioned bundle editing with the existing bundle response.
schemas.UpdateBundleInput = structuredClone(schemas.BundleInput);
delete schemas.UpdateBundleInput.properties.productIds;
schemas.UpdateBundleInput.required = schemas.UpdateBundleInput.required.filter((key) => key !== "productIds");
schemas.UpdateBundleInput.required.push("expectedVersion", "reason");
schemas.UpdateBundleInput.properties.expectedVersion = { type: "integer", minimum: 1, maximum: 2147483647 };
schemas.UpdateBundleInput.properties.reason = { type: "string", minLength: 1, maxLength: 500 };
const updateBundleOperation = structuredClone(contract.paths["/staff/bundles/{bundleId}/end"].post);
updateBundleOperation.operationId = "updateBundle";
updateBundleOperation.summary = "CC-38: edit a scheduled or live bundle";
updateBundleOperation.description = "Versioned, audited and idempotent. Edits the name, percentage and schedule of the existing product set. Refuses ended bundles, stale versions, archived products, mixed real/demo membership and expired windows. Paid orders keep their saved prices.";
updateBundleOperation.requestBody.content["application/json"].schema = { $ref: "#/components/schemas/UpdateBundleInput" };
updateBundleOperation.responses["200"].description = "The updated bundle";
contract.paths["/staff/bundles/{bundleId}"] = { patch: updateBundleOperation };
contract.info.version = "1.2.9";
contract.info.description +=
  "\n\nv1.2.9: CC-43 adds POST /staff/orders/{orderId}/quote so staff can re-quote an unpaid order after a failed prompt (DR-104)." +
  "\n\nv1.2.8: CC-39 to CC-42 add staff recipient corrections, removing and restoring closed orders, staff-requested customer payment prompts and staff order preparation (DR-104)." +
  "\n\nv1.2.7: CC-38 adds versioned bundle editing in Staff (DR-103)." +
  "\n\nv1.2.6: CC-37 allows stock import rows to bind a SKU to the expected option ID." +
  "\n\nv1.2.5: CC-36 adds PATCH /staff/offers/{offerId} to edit a scheduled or live offer and POST /staff/offers/bulk-end to end multiple offers at once (DR-101)." +
  "\n\nv1.2.4: CC-35 makes checkout e-mail optional." +
  "\n\nv1.2.3: CC-34 adds POST /cart/buy-now and POST /cart/saved/restore (DR-099), and savedForLater on cart responses." +
  "\n\nv1.2.2: CC-33 adds state DRAFT to the product publication request: withdraw a published product to draft, or return an archived product to draft." +
  "\n\nv1.2.1: CC-32 adds DELETE /cart to clear all cart lines in a single versioned, idempotent operation." +
  "\n\nv1.2.0: CC-21 adds atomic cart option replacement. Existing responses and methods are unchanged." +
  "\n\nCC-22 adds the recipient's e-mail address: returned with checkouts and orders when present; CC-35 makes it optional when updating checkout. CC-24 adds the customer-messages switch to staff settings. CC-26 adds bulk publication actions for the staff catalog (archive / publish many products at once). CC-27 adds real offers: live offer prices in catalogue and cart responses, and staff endpoints to create and end offers. CC-28 adds bundles: the bundle saving on cart and order lines, and staff endpoints to create and end bundles. CC-29 adds distance-band delivery routing (DR-076): StaffOrder carries distanceMetres, the straight-line distance from Silverback Mall to the delivery pin, so Staff → Orders shows the band and fee; no new method or request field changes. CC-30 adds POST /order-access/lookup (DR-090): private-link-safe order lookup by reference and phone. CC-31 adds POST /delivery/check (DR-093): coverage and distance-band fee for a pin, for the shop's Deliver to picker."
contract.info.description +=
  "\n\nCC-44 adds the Neza pilot controls to staff settings: nezaEnabled, nezaProfile, nezaCurrency and nezaAllowanceMicros, each optional on update (DR-108).";
// CC-45 added the synthetic Neza pilot turn and aggregate events endpoints; CC-46 (DR-113)
// added Neza's checked written answer to the turn reply. CC-47 (DR-114) replaces POST
// /neza/turn with the support chat, POST /neza/chat. The shapes come from the same strict
// schemas as the routes.
contract.info.description += "\n\nCC-45 adds the synthetic Neza pilot turn and aggregate events endpoints.";
contract.info.description += "\n\nv1.2.10: CC-46 adds `reply` to NezaReply: Neza's written answer to a shop question, checked by the server and linked to its source pages, or the reason it declined (DR-113).";
const { tsImport } = await import("tsx/esm/api");
const { z } = await import("zod");
const neza = await tsImport("../../src/modules/neza/chat.ts", import.meta.url);
for (const [name, schema] of Object.entries({
  NezaChat: neza.chatInputSchema, NezaChatReply: neza.chatResultSchema, NezaEvent: neza.eventInputSchema,
})) {
  const { $schema: _dialect, ...shape } = z.toJSONSchema(schema);
  schemas[name] = shape;
}
for (const [route, operationId, requestName, summary, reply] of [
  ["/neza/chat", "sendNezaMessage", "NezaChat", "Send one message to Neza, BeautyBOX's support chat, and get its checked reply", { $ref: "#/components/schemas/NezaChatReply" }],
  ["/neza/events", "countNezaEvent", "NezaEvent", "Count a Neza chat interaction", { type: "object", additionalProperties: false, required: ["accepted"], properties: { accepted: { const: true } } }],
]) {
  contract.paths[route] = { post: {
    operationId,
    summary,
    security: [{ GuestSession: [] }],
    requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/" + requestName } } } },
    responses: {
      "200": { description: "Resolved", content: { "application/json": { schema: reply } } },
      ...Object.fromEntries([400, 401, 403, 422, 429, 503].map(status => [status, {
        description: "Request unavailable or rejected", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
      }])),
    },
  } };
}
contract.info.version = "1.2.11";
contract.info.description += "\n\nv1.2.11: CC-47 replaces POST /neza/turn with POST /neza/chat, Neza's support chat (DR-114): the browser sends the recent conversation and gets one reply checked by the server, with product cards and actions (order check, talk to a person, links). NezaEvent now counts PRODUCT_OPEN, ORDER_CHECK and PERSON_OPEN.";
// CC-48. The cart write checks both the exact cart and the last price the shopper saw.
const mobileKeys = ["pwaInstall", "pwaBrowse", "pwaCart", "pwaRecovery", "pwaPush"];
const switches = Object.fromEntries(
  mobileKeys.map((key) => [
    key,
    {
      type: "boolean",
      description:
        "Off by default. Omit from staff updates to preserve the current setting.",
    },
  ]),
);
Object.assign(schemas.Settings.properties, switches);
const mobileObject = (properties, required = Object.keys(properties)) => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});
const mobileId = { type: "string", format: "uuid" };
const mobileCount = { type: "integer", minimum: 0, maximum: 99 };
const mobilePrice = { type: "integer", minimum: 0 };
const mobileSub = mobileObject({
  endpoint: {
    type: "string",
    format: "uri",
    maxLength: 2048,
    description: "Approved HTTPS browser push service only.",
  },
  keys: mobileObject({
    auth: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" },
    p256dh: { type: "string", pattern: "^[A-Za-z0-9_-]{87}$" },
  }),
});
const mobileOrder = mobileObject({
  orderId: mobileId,
  locale: { enum: ["en", "fr"] },
  subscription: mobileSub,
});
const mobileConsent = mobileObject({ enabled: { type: "boolean" } });
const mobileOperation = (operationId, summary, security, body, response) => ({
  operationId,
  summary,
  security,
  ...(body
    ? {
        requestBody: {
          required: true,
          content: { "application/json": { schema: body } },
        },
      }
    : {}),
  responses: {
    200: {
      description: "Current result, never cached",
      content: { "application/json": { schema: response } },
    },
    ...Object.fromEntries(
      [400, 401, 403, 404, 409, 422, 429, 503].map((code) => [
        code,
        {
          description: "Request unavailable or rejected",
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/Error" } },
          },
        },
      ]),
    ),
  },
});
contract.paths["/mobile-app"] = {
  get: mobileOperation(
    "getMobileApp",
    "Get current shopper features and the public Web Push key",
    [],
    null,
    mobileObject({
      ...switches,
      pushKey: { type: ["string", "null"] },
      mediaBase: { type: "string" },
    }),
  ),
};
contract.paths["/cart/sync"] = {
  post: {
    ...mobileOperation(
      "syncCartLine",
      "Apply one exact offline quantity or request review",
      [{ GuestSession: [] }],
      mobileObject({
        cartId: mobileId,
        variantId: mobileId,
        expectedVersion: mobilePrice,
        quantity: mobileCount,
        seenPrice: mobilePrice,
      }),
      mobileObject(
        {
          cart: { $ref: "#/components/schemas/Cart" },
          review: mobileObject(
            {
              reason: { enum: ["price", "stock"] },
              remote: mobileCount,
              available: mobilePrice,
              price: mobilePrice,
            },
            ["reason", "remote"],
          ),
        },
        ["cart"],
      ),
    ),
    parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
  },
};
contract.paths["/mobile-app/payment"] = {
  post: mobileOperation(
    "recoverPayment",
    "Find a previous request for this guest without initiating payment",
    [{ GuestSession: [] }],
    mobileObject(
      {
        digest: { type: "string", pattern: "^[a-f0-9]{64}$" },
        closeIfMissingFor: {
          ...mobileId,
          description:
            "Explicit shopper check only. Seal the missing intent against late submission for this original checkout.",
        },
      },
      ["digest"],
    ),
    {
      oneOf: [
        mobileObject({
          attemptId: mobileId,
          state: { enum: ["CREATED", "PENDING", "SUCCEEDED", "FAILED"] },
        }),
        mobileObject({ attemptId: { type: "null" }, state: { const: "NOT_STARTED" } }),
      ],
    },
  ),
};
const alertSecurity = [{ GuestSession: [] }, { OrderSession: [] }];
contract.paths["/mobile-app/alerts"] = {
  post: mobileOperation(
    "enableOrderAlerts",
    "Enable future updates on one device for an authorized order",
    alertSecurity,
    mobileOrder,
    mobileConsent,
  ),
  put: mobileOperation(
    "checkOrderAlerts",
    "Check this device's consent for an authorized order",
    alertSecurity,
    mobileOrder,
    mobileConsent,
  ),
  delete: mobileOperation(
    "disableOrderAlerts",
    "Withdraw all order alerts for the supplied browser subscription",
    [],
    mobileSub,
    mobileConsent,
  ),
};
contract.info.version = "1.2.12";
contract.info.description +=
  "\n\nv1.2.12: CC-48 adds independent mobile settings, cart reconciliation, interrupted payment lookup and optional order alerts.";

// CC-49 (Phase 2 M1, DR-154 onward): vendor sign-up, onboarding, branding and identity-document uploads,
// step-up codes and two-step verification status, then the staff review console (/staff/vendors/**)
// and the vendor switches in Settings.
contract.components.securitySchemes.VendorSession = {
  type: "apiKey",
  in: "cookie",
  name: "bb_vendor",
  description:
    "CC-49: logical vendor session; the actual Supabase SSR cookie transport is mapped during implementation. Requires an active seller membership that is disjoint from staff. Once two-step verification is enrolled (VERIFIED_REQUIRED) the session must carry both password and TOTP.",
};
const vendorErrors = {
  description: "Structured failure; use HTTP 400/401/403/404/409/422/429/503 as appropriate.",
  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
};
const vendorRef = (name) => ({ $ref: `#/components/schemas/${name}` });
const vendorIdempotency = [{ $ref: "#/components/parameters/IdempotencyKey" }];
const vendorId = (name) => ({ name, in: "path", required: true, schema: { type: "string", format: "uuid" } });
const vendorJson = (schema) => ({ "application/json": { schema } });
const vendorOperation = ({ operationId, summary, description, security, parameters, body, content, status = "200", responseDescription = "Success", response }) => ({
  operationId,
  summary,
  description,
  security: security ?? [{ VendorSession: [] }],
  ...(parameters ? { parameters } : {}),
  ...(body || content ? { requestBody: { required: true, content: content ?? vendorJson(body) } } : {}),
  responses: {
    [status]: { description: responseDescription, content: vendorJson(response) },
    default: vendorErrors,
  },
});
const vendorEntityType = { type: "string", enum: ["REGISTERED_BUSINESS", "INDIVIDUAL"] };
const vendorDocTypes = ["RDB_CERTIFICATE", "TIN_CERTIFICATE", "NATIONAL_ID", "PASSPORT"];
const vendorMobile = {
  type: "string",
  minLength: 1,
  maxLength: 30,
  description: "A Rwanda mobile number in local or international form. Stored encrypted, in +2507XXXXXXXX form.",
};
Object.assign(schemas, {
  VendorSignupInput: {
    type: "object",
    additionalProperties: false,
    required: ["email", "password", "displayName", "turnstileToken"],
    properties: {
      email: { type: "string", format: "email", maxLength: 254 },
      password: { type: "string", minLength: 12, maxLength: 72, description: "At least 12 characters (72 bytes at most), with a letter and a digit." },
      displayName: { type: "string", minLength: 2, maxLength: 80 },
      turnstileToken: { type: "string", minLength: 1, maxLength: 2048, description: "Cloudflare Turnstile token for the action vendor_signup." },
    },
  },
  VendorSignupResult: {
    type: "object",
    additionalProperties: false,
    required: ["status", "emailConfirmationRequired"],
    properties: {
      status: { type: "string", enum: ["DRAFT"] },
      emailConfirmationRequired: { type: "boolean", description: "True when the vendor must confirm the e-mail address before signing in." },
    },
  },
  VendorOnboardingDraftInput: {
    type: "object",
    additionalProperties: false,
    required: ["expectedVersion", "onboardingStep"],
    description:
      "One saved section of the application. Every field except the version and step is optional; a left-out field keeps its value. Null clears bio, TIN, logo or banner. Status, seller, commission, trust and pause fields are never accepted (422).",
    properties: {
      expectedVersion: { type: "integer", minimum: 1, maximum: 9007199254740991 },
      onboardingStep: { type: "integer", minimum: 1, maximum: 4, description: "The step being saved. The furthest step reached is kept." },
      shopName: { type: "string", minLength: 2, maxLength: 80, description: "The server generates the shop link from this name and adds a suffix if needed." },
      bio: { type: ["string", "null"], maxLength: 600 },
      neighborhood: { type: "string", minLength: 2, maxLength: 80 },
      entityType: vendorEntityType,
      contactPhone: vendorMobile,
      businessTin: { type: ["string", "null"], maxLength: 20, description: "Nine-digit Rwanda TIN. Stored encrypted; reads return only the last four digits." },
      dispatch: {
        type: "object",
        additionalProperties: false,
        required: ["label", "addressText", "lat", "lng"],
        properties: {
          label: { type: "string", minLength: 2, maxLength: 80 },
          addressText: { type: "string", minLength: 5, maxLength: 240 },
          lat: { type: "number", minimum: -2.9, maximum: -1.0 },
          lng: { type: "number", minimum: 28.8, maximum: 31.0 },
        },
      },
      payout: {
        type: "object",
        additionalProperties: false,
        required: ["method", "destination", "accountHolderName"],
        properties: {
          method: { type: "string", enum: ["MTN_MOMO_RWA", "AIRTEL_RWA", "BANK_TRANSFER"] },
          destination: { type: "string", minLength: 6, maxLength: 40, description: "A Rwanda mobile number for mobile money, or an account number for a bank transfer. Stored encrypted." },
          accountHolderName: { type: "string", minLength: 2, maxLength: 100 },
        },
      },
      logoUploadId: { type: ["string", "null"], format: "uuid", description: "A finalized SHOP_BRANDING upload of this shop." },
      bannerUploadId: { type: ["string", "null"], format: "uuid", description: "A finalized SHOP_BRANDING upload of this shop." },
    },
  },
  VendorOnboardingState: {
    type: "object",
    additionalProperties: false,
    required: [
      "status", "onboardingStep", "resubmitCount", "version", "lastSubmittedAt", "reviewNote", "shopName", "slug", "bio",
      "neighborhood", "entityType", "contactEmail", "contactPhoneMasked", "businessTinMasked", "payout", "dispatch",
      "logoUploadId", "bannerUploadId", "agreement", "documents", "readiness",
    ],
    properties: {
      status: { type: "string", enum: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "SUSPENDED", "CLOSED"] },
      onboardingStep: { type: "integer", minimum: 1, maximum: 4 },
      resubmitCount: { type: "integer", minimum: 0 },
      version: { type: "integer", minimum: 1, maximum: 9007199254740991 },
      lastSubmittedAt: { type: ["string", "null"], format: "date-time" },
      reviewNote: { type: ["string", "null"], description: "Staff feedback; present only while the application is REJECTED." },
      shopName: { type: "string" },
      slug: { type: ["string", "null"], description: "Generated shop address under /shops/. Null until the shop name is saved." },
      bio: { type: ["string", "null"] },
      neighborhood: { type: ["string", "null"] },
      entityType: { anyOf: [vendorEntityType, { type: "null" }] },
      contactEmail: { type: ["string", "null"] },
      contactPhoneMasked: { type: ["string", "null"], description: "For example +250 7•• ••• 456. The full number is never returned." },
      businessTinMasked: { type: ["string", "null"], description: "Last four digits only." },
      payout: {
        anyOf: [
          { type: "null" },
          {
            type: "object",
            additionalProperties: false,
            required: ["method", "destinationMasked", "accountHolderName"],
            properties: {
              method: { type: "string", enum: ["MTN_MOMO_RWA", "AIRTEL_RWA", "BANK_TRANSFER"] },
              destinationMasked: { type: "string" },
              accountHolderName: { type: "string" },
            },
          },
        ],
      },
      dispatch: {
        anyOf: [
          { type: "null" },
          {
            type: "object",
            additionalProperties: false,
            required: ["label", "addressText", "lat", "lng"],
            properties: {
              label: { type: "string" },
              addressText: { type: "string" },
              lat: { type: "number" },
              lng: { type: "number" },
            },
          },
        ],
      },
      logoUploadId: { type: ["string", "null"], format: "uuid" },
      bannerUploadId: { type: ["string", "null"], format: "uuid" },
      agreement: {
        anyOf: [
          { type: "null" },
          {
            type: "object",
            additionalProperties: false,
            required: ["version", "acceptedAt"],
            properties: { version: { type: "string" }, acceptedAt: { type: "string", format: "date-time" } },
          },
        ],
      },
      documents: { type: "array", items: vendorRef("VendorKycDocument") },
      readiness: {
        type: "object",
        additionalProperties: false,
        required: ["complete", "missing"],
        properties: {
          complete: { type: "boolean" },
          missing: { type: "array", items: { type: "string" }, description: "Names of the sections still needed, such as slug, payout or documents.TIN_CERTIFICATE." },
        },
      },
    },
  },
  VendorSubmitInput: {
    type: "object",
    additionalProperties: false,
    required: ["expectedVersion", "challengeId", "otp", "turnstileToken", "agreementVersion", "agreementAccepted"],
    properties: {
      expectedVersion: { type: "integer", minimum: 1, maximum: 9007199254740991, description: "The draft version the code was issued for." },
      challengeId: { type: "string", format: "uuid" },
      otp: { type: "string", pattern: "^[0-9]{6}$" },
      turnstileToken: { type: "string", minLength: 1, maxLength: 2048, description: "Cloudflare Turnstile token for the action vendor_onboarding." },
      agreementVersion: { type: "string", enum: ["2026-12-v1"] },
      agreementAccepted: { type: "boolean", enum: [true] },
    },
  },
  VendorStepUpIssueInput: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: { action: { type: "string", enum: ["VENDOR_ONBOARDING_SUBMIT"] } },
  },
  VendorStepUpChallenge: {
    type: "object",
    additionalProperties: false,
    required: ["challengeId", "expiresAt"],
    properties: { challengeId: { type: "string", format: "uuid" }, expiresAt: { type: "string", format: "date-time" } },
  },
  VendorKycUploadIntentInput: {
    type: "object",
    additionalProperties: false,
    required: ["docType", "mimeType", "sizeBytes"],
    properties: {
      docType: { type: "string", enum: vendorDocTypes },
      mimeType: { type: "string", enum: ["image/jpeg", "image/png", "image/webp", "application/pdf"] },
      sizeBytes: { type: "integer", minimum: 1, maximum: 10000000 },
    },
  },
  VendorKycUploadIntent: {
    type: "object",
    additionalProperties: false,
    required: ["docId", "uploadUrl"],
    properties: { docId: { type: "string", format: "uuid" }, uploadUrl: { type: "string", format: "uri" } },
  },
  VendorKycDocument: {
    type: "object",
    additionalProperties: false,
    required: ["docId", "docType", "status", "artifactPages", "rejectionReason"],
    properties: {
      docId: { type: "string", format: "uuid" },
      docType: { type: "string", enum: vendorDocTypes },
      status: { type: "string", enum: ["QUARANTINED", "REVIEW_READY", "APPROVED", "REJECTED", "SUPERSEDED", "PURGED"] },
      artifactPages: { type: ["integer", "null"], minimum: 1, maximum: 10 },
      rejectionReason: { type: ["string", "null"] },
    },
  },
  VendorKycFinalizeResult: {
    type: "object",
    additionalProperties: false,
    required: ["docId", "docType", "status", "artifactPages"],
    properties: {
      docId: { type: "string", format: "uuid" },
      docType: { type: "string", enum: vendorDocTypes },
      status: { type: "string", enum: ["REVIEW_READY", "APPROVED", "SUPERSEDED"] },
      artifactPages: { type: ["integer", "null"], minimum: 1, maximum: 10 },
    },
  },
  VendorMediaIntentInput: {
    type: "object",
    additionalProperties: false,
    required: ["purpose", "mimeType", "sizeBytes"],
    properties: {
      purpose: { type: "string", enum: ["SHOP_BRANDING"] },
      mimeType: { type: "string", enum: ["image/jpeg", "image/png", "image/webp"] },
      sizeBytes: { type: "integer", minimum: 1, maximum: 10000000 },
    },
  },
  VendorMediaIntent: {
    type: "object",
    additionalProperties: false,
    required: ["uploadId", "uploadUrl", "expiresAt"],
    properties: {
      uploadId: { type: "string", format: "uuid" },
      uploadUrl: { type: "string", format: "uri" },
      expiresAt: { type: "string", format: "date-time" },
    },
  },
  VendorMediaFinalizeInput: {
    type: "object",
    additionalProperties: false,
    required: ["alt"],
    properties: { alt: { type: "string", maxLength: 240 } },
  },
  VendorMediaResult: {
    type: "object",
    additionalProperties: false,
    required: ["uploadId", "state", "width", "height", "rejectReason"],
    properties: {
      uploadId: { type: "string", format: "uuid" },
      state: { type: "string", enum: ["FINALIZED", "REJECTED"] },
      width: { type: ["integer", "null"], minimum: 1, maximum: 9007199254740991 },
      height: { type: ["integer", "null"], minimum: 1, maximum: 9007199254740991 },
      rejectReason: { type: ["string", "null"] },
    },
  },
  VendorMfaStatus: {
    type: "object",
    additionalProperties: false,
    required: ["mfaState", "sessionVerified"],
    properties: {
      mfaState: { type: "string", enum: ["OPTIONAL", "VERIFIED_REQUIRED", "RECOVERY_PENDING"] },
      sessionVerified: { type: "boolean", description: "True when this session carries both password and TOTP." },
    },
  },
});
const vendorImageBody = {
  "image/jpeg": { schema: { type: "string", format: "binary" } },
  "image/png": { schema: { type: "string", format: "binary" } },
  "image/webp": { schema: { type: "string", format: "binary" } },
};
contract.paths["/vendor/signup"] = {
  post: vendorOperation({
    operationId: "createVendorAccount",
    summary: "CC-49: open a vendor account and an empty shop application",
    description:
      "Closed (403 FORBIDDEN) until staff switch vendor sign-up on. Needs a valid Turnstile token for the action vendor_signup and is limited per address and per e-mail. An e-mail or sign-in identity that staff or another vendor already uses is refused with the same 409 ACTION_NOT_ALLOWED. The new shop starts as a DRAFT third-party seller with one OWNER membership. Local test authentication also sets a test session cookie.",
    security: [],
    body: vendorRef("VendorSignupInput"),
    status: "201",
    responseDescription: "Account created",
    response: vendorRef("VendorSignupResult"),
  }),
};
contract.paths["/vendor/onboarding"] = {
  get: vendorOperation({
    operationId: "getVendorOnboarding",
    summary: "CC-49: the signed-in vendor's own application, with personal data masked",
    description:
      "The shop is always the signed-in vendor's own; no identifier is accepted in the path, query, header or body. Phone, TIN and payout number come back masked or as last digits only.",
    response: vendorRef("VendorOnboardingState"),
  }),
  put: vendorOperation({
    operationId: "saveVendorOnboardingDraft",
    summary: "CC-49: save one section of the application (DRAFT or REJECTED only)",
    description:
      "Versioned (409 VERSION_CONFLICT on a stale expectedVersion) and idempotent. Unknown or privileged fields are refused (422). A shop address already used by another shop, a branding upload that is not this shop's finalized SHOP_BRANDING upload, or an unknown field is a 422 with field errors. Phone, TIN and payout number are stored encrypted.",
    parameters: vendorIdempotency,
    body: vendorRef("VendorOnboardingDraftInput"),
    response: vendorRef("VendorOnboardingState"),
  }),
};
contract.paths["/vendor/onboarding/submit"] = {
  post: vendorOperation({
    operationId: "submitVendorOnboarding",
    summary: "CC-49: submit the application for staff review",
    description:
      "Needs a code from POST /vendor/step-up issued for this exact draft version, a Turnstile token for the action vendor_onboarding and acceptance of agreement 2026-12-v1. An incomplete draft is 422 with the missing sections as field errors and no code is spent; a pin outside delivery coverage is 422 OUTSIDE_COVERAGE. On success the shop moves to PENDING_APPROVAL (a REJECTED shop counts a resubmission), its one dispatch location is created or updated for review and a confirmation e-mail is queued.",
    parameters: vendorIdempotency,
    body: vendorRef("VendorSubmitInput"),
    response: vendorRef("VendorOnboardingState"),
  }),
};
contract.paths["/vendor/step-up"] = {
  post: vendorOperation({
    operationId: "issueVendorStepUp",
    summary: "CC-49: e-mail a one-time code that confirms a sensitive action",
    description:
      "The code is sent to the vendor's own address, is bound to this session, the shop and the current draft version, and expires after 10 minutes. It is never returned. It is sent straight after the reply, with the scheduled worker as the retry, so it can take up to a minute to arrive. While e-mail cannot be sent (no provider, or the Customer messages setting off) no code is issued and the answer is 503 PROVIDER_UNAVAILABLE. At most one code per minute and five per 30 minutes.",
    body: vendorRef("VendorStepUpIssueInput"),
    response: vendorRef("VendorStepUpChallenge"),
  }),
};
contract.paths["/vendor/mfa"] = {
  get: vendorOperation({
    operationId: "getVendorMfa",
    summary: "CC-49: two-step verification state of the signed-in vendor",
    response: vendorRef("VendorMfaStatus"),
  }),
  post: vendorOperation({
    operationId: "markVendorMfaVerified",
    summary: "CC-49: record that this session proved password and TOTP",
    description:
      "403 FORBIDDEN unless the session carries both factors (and, in recovery after a staff reset, both were proven after the reset). From then on every vendor request needs both.",
    response: vendorRef("VendorMfaStatus"),
  }),
};
contract.paths["/vendor/media/upload-intents"] = {
  post: vendorOperation({
    operationId: "createVendorMediaUploadIntent",
    summary: "CC-49: issue an upload target for a shop logo or banner",
    description: "The server chooses the storage location and key. JPEG, PNG and WebP up to 10 MB; never SVG. Branding stays private until a later publication step.",
    parameters: vendorIdempotency,
    body: vendorRef("VendorMediaIntentInput"),
    response: vendorRef("VendorMediaIntent"),
  }),
};
contract.paths["/vendor/media/{uploadId}/content"] = {
  put: vendorOperation({
    operationId: "uploadVendorMediaContent",
    summary: "CC-49: upload bytes for a branding intent (local storage target)",
    description: "Only the vendor shop that created the intent; another shop's upload is 404. Content-Type and size must match the intent. Hosted storage uses a signed URL instead.",
    parameters: [vendorId("uploadId")],
    content: vendorImageBody,
    response: { type: "object", additionalProperties: false, required: ["uploadId", "received"], properties: { uploadId: { type: "string", format: "uuid" }, received: { type: "boolean" } } },
  }),
};
contract.paths["/vendor/media/{uploadId}/finalize"] = {
  post: vendorOperation({
    operationId: "finalizeVendorMedia",
    summary: "CC-49: validate the uploaded branding image and keep a safe derivative",
    description: "Decodes the bytes, checks type and size, strips metadata and stores one WebP derivative. A bad file is answered with state REJECTED and a reason. Calling it again returns the same result.",
    parameters: [vendorId("uploadId"), ...vendorIdempotency],
    body: vendorRef("VendorMediaFinalizeInput"),
    response: vendorRef("VendorMediaResult"),
  }),
};
contract.paths["/vendor/kyc/upload-intents"] = {
  post: vendorOperation({
    operationId: "createVendorKycUploadIntent",
    summary: "CC-49: issue a quarantined upload target for an identity document",
    description: "JPEG, PNG, WebP or PDF up to 10 MB. The server makes the storage key. Documents are never served back to the vendor.",
    parameters: vendorIdempotency,
    body: vendorRef("VendorKycUploadIntentInput"),
    response: vendorRef("VendorKycUploadIntent"),
  }),
};
contract.paths["/vendor/kyc/{docId}/content"] = {
  put: vendorOperation({
    operationId: "uploadVendorKycContent",
    summary: "CC-49: upload document bytes into quarantine (local storage target)",
    description: "Only the shop that created the intent; another shop's document is 404. Content-Type and size must match the intent.",
    parameters: [vendorId("docId")],
    content: { ...vendorImageBody, "application/pdf": { schema: { type: "string", format: "binary" } } },
    response: { type: "object", additionalProperties: false, required: ["docId", "received"], properties: { docId: { type: "string", format: "uuid" }, received: { type: "boolean" } } },
  }),
};
contract.paths["/vendor/kyc/{docId}/finalize"] = {
  post: vendorOperation({
    operationId: "finalizeVendorKycDocument",
    summary: "CC-49: check the quarantined document and prepare it for staff review",
    description: "Rejects active content, polyglots, corrupt files and unsafe sizes with 422 and a reason. PDFs are flattened to images in an isolated service. Calling it again returns the same result. Once the application is submitted, or after a decision other than a rejection, a file that is still being processed cannot be added: 409 ACTION_NOT_ALLOWED.",
    parameters: [vendorId("docId"), ...vendorIdempotency],
    response: vendorRef("VendorKycFinalizeResult"),
  }),
};

// CC-49, staff side: the vendor review console and the two vendor switches in Settings. Nothing above is
// changed or removed.
Object.assign(schemas.Settings.properties, {
  vendorSignupEnabled: {
    type: "boolean",
    description:
      "CC-49: let new vendors open an account at POST /vendor/signup. Off by default. Optional on update; left out, the current value is kept.",
  },
  marketplaceEnabled: {
    type: "boolean",
    description:
      "CC-49: show approved third-party shops and their products to shoppers. Off by default. Optional on update; left out, the current value is kept. Changing it re-checks the public copy of every approved third-party product photo.",
  },
});
const staffVendorStatus = { type: "string", enum: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "SUSPENDED", "CLOSED"] };
const staffVendorRoles = (...roles) => ({ "x-required-roles": roles });
const staffVendorOperation = (roles, spec) => ({ ...vendorOperation({ ...spec, security: [{ StaffSession: [] }] }), ...staffVendorRoles(...roles) });
const staffVendorReason = { type: "string", minLength: 1, maxLength: 500, description: "Trimmed; recorded in the audit trail. A reason that contains a phone number, a run of nine or more digits (ID, tax or account numbers), encrypted text or a storage path is 422; describe the problem in words." };
const staffVendorSummaryProperties = {
  sellerId: { type: "string", format: "uuid" },
  shopName: { type: "string" },
  slug: { type: ["string", "null"] },
  status: staffVendorStatus,
  isPaused: { type: "boolean" },
  entityType: { anyOf: [vendorEntityType, { type: "null" }] },
  neighborhood: { type: ["string", "null"] },
  contactEmail: { type: ["string", "null"] },
  onboardingStep: { type: "integer", minimum: 1, maximum: 4 },
  resubmitCount: { type: "integer", minimum: 0 },
  lastSubmittedAt: { type: ["string", "null"], format: "date-time" },
  reviewedAt: { type: ["string", "null"], format: "date-time" },
  commissionBpsOverride: { type: ["integer", "null"], minimum: 0, maximum: 5000, description: "Commission in basis points that replaces the platform rate; null means the platform rate." },
  trustedAutoPublish: { type: "boolean", description: "Products from this shop skip moderation when published." },
  payoutHoldActive: { type: "boolean" },
  version: { type: "integer", minimum: 1, maximum: 9007199254740991 },
  createdAt: { type: "string", format: "date-time" },
};
const staffVendorDetailExtras = {
  bio: { type: ["string", "null"] },
  pauseReason: { type: ["string", "null"] },
  reviewNote: { type: ["string", "null"], description: "The reason given when the application was rejected." },
  contactPhoneMasked: { type: ["string", "null"], description: "For example +250 7•• ••• 456. The full number is never returned." },
  businessTinMasked: { type: ["string", "null"], description: "Last four digits only." },
  payout: structuredClone(schemas.VendorOnboardingState.properties.payout),
  dispatch: structuredClone(schemas.VendorOnboardingState.properties.dispatch),
  agreement: structuredClone(schemas.VendorOnboardingState.properties.agreement),
  readiness: {
    type: "object",
    additionalProperties: false,
    required: ["complete", "missing"],
    properties: {
      complete: { type: "boolean", description: "True when every requirement for approval is met." },
      missing: { type: "array", items: { type: "string" }, description: "Names of what approval still needs, such as payout, dispatch, agreement or documents.TIN_CERTIFICATE." },
    },
  },
  canViewKyc: { type: "boolean", description: "False for roles that may not read identity documents; kycDocuments is then empty." },
  kycDocuments: { type: "array", items: vendorRef("StaffVendorKycDocument") },
};
Object.assign(schemas, {
  StaffVendorSummary: {
    type: "object",
    additionalProperties: false,
    required: Object.keys(staffVendorSummaryProperties),
    properties: staffVendorSummaryProperties,
  },
  StaffVendorPage: {
    type: "object",
    additionalProperties: false,
    required: ["items", "nextCursor"],
    properties: { items: { type: "array", items: vendorRef("StaffVendorSummary") }, nextCursor: { type: ["string", "null"] } },
  },
  StaffVendorKycDocument: {
    type: "object",
    additionalProperties: false,
    required: ["docId", "docType", "status", "artifactPages", "mimeType", "reviewedAt", "rejectionReason", "artifactPath"],
    properties: {
      docId: { type: "string", format: "uuid" },
      docType: { type: "string", enum: vendorDocTypes },
      status: { type: "string", enum: ["REVIEW_READY", "APPROVED", "REJECTED"] },
      artifactPages: { type: "integer", minimum: 1, maximum: 10 },
      mimeType: { type: "string", enum: ["image/png"], description: "How each page is served, whatever the vendor uploaded." },
      reviewedAt: { type: ["string", "null"], format: "date-time" },
      rejectionReason: { type: ["string", "null"] },
      artifactPath: { type: "string", description: "Path of GET /staff/vendors/{sellerId}/kyc/{docId}; add ?page=N for another page." },
    },
  },
  StaffVendorDetail: {
    type: "object",
    additionalProperties: false,
    required: [...Object.keys(staffVendorSummaryProperties), ...Object.keys(staffVendorDetailExtras)],
    properties: { ...staffVendorSummaryProperties, ...staffVendorDetailExtras },
  },
  StaffVendorDecisionInput: {
    type: "object",
    additionalProperties: false,
    required: ["expectedVersion", "decision", "reason"],
    properties: {
      expectedVersion: { type: "integer", minimum: 1, maximum: 9007199254740991 },
      decision: { type: "string", enum: ["APPROVE", "REJECT", "SUSPEND", "RESUME"] },
      reason: staffVendorReason,
    },
  },
  StaffVendorCommercialInput: {
    type: "object",
    additionalProperties: false,
    required: ["expectedVersion", "reason"],
    anyOf: [{ required: ["commissionBpsOverride"] }, { required: ["trustedAutoPublish"] }],
    description: "At least one of commissionBpsOverride and trustedAutoPublish must be present (422 otherwise). A left-out field keeps its value; a null commissionBpsOverride returns to the platform rate.",
    properties: {
      expectedVersion: { type: "integer", minimum: 1, maximum: 9007199254740991 },
      reason: staffVendorReason,
      commissionBpsOverride: { type: ["integer", "null"], minimum: 0, maximum: 5000 },
      trustedAutoPublish: { type: "boolean" },
    },
  },
  StaffVendorMfaResetInput: {
    type: "object",
    additionalProperties: false,
    required: ["reason"],
    properties: { reason: staffVendorReason },
  },
  StaffVendorMfaResetResult: {
    type: "object",
    additionalProperties: false,
    required: ["sellerId", "mfaState"],
    properties: { sellerId: { type: "string", format: "uuid" }, mfaState: { type: "string", enum: ["RECOVERY_PENDING"] } },
  },
  StaffVendorKycMeta: {
    type: "object",
    additionalProperties: false,
    required: ["docId", "sellerId", "docType", "status", "artifactPages", "mimeType", "reviewedAt", "rejectionReason"],
    properties: {
      docId: { type: "string", format: "uuid" },
      sellerId: { type: "string", format: "uuid" },
      docType: { type: "string", enum: vendorDocTypes },
      status: { type: "string", enum: ["REVIEW_READY", "APPROVED", "REJECTED"] },
      artifactPages: { type: "integer", minimum: 1, maximum: 10 },
      mimeType: { type: "string", enum: ["image/png"] },
      reviewedAt: { type: ["string", "null"], format: "date-time" },
      rejectionReason: { type: ["string", "null"] },
    },
  },
});
const staffVendorQuery = [
  { name: "status", in: "query", required: false, schema: staffVendorStatus },
  { name: "q", in: "query", required: false, schema: { type: "string", minLength: 1, maxLength: 100 }, description: "Matches part of the shop name, slug or contact e-mail." },
  { $ref: "#/components/parameters/Cursor" },
  { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50 } },
];
const staffReviewers = ["ADMIN", "OPERATIONS"];
contract.paths["/staff/vendors"] = {
  get: staffVendorOperation(["ADMIN", "OPERATIONS", "FINANCE", "SUPPORT"], {
    operationId: "listStaffVendors",
    summary: "CC-49: the vendor queue (third-party shops only)",
    description:
      "Longest-waiting application first; shops that never submitted come last. Summaries carry no phone, TIN, payout or document data. The BeautyBOX seller is never listed. An unknown status or a limit outside 1 to 50 is 422.",
    parameters: staffVendorQuery,
    response: vendorRef("StaffVendorPage"),
  }),
};
contract.paths["/staff/vendors/{sellerId}"] = {
  get: staffVendorOperation(["ADMIN", "OPERATIONS", "FINANCE", "SUPPORT"], {
    operationId: "getStaffVendor",
    summary: "CC-49: one vendor application or shop, with personal data masked",
    description:
      "Phone, TIN and payout number come back masked. Identity-document metadata is included only for ADMIN and OPERATIONS (canViewKyc); FINANCE and SUPPORT receive an empty kycDocuments list. A malformed id, an unknown id and the BeautyBOX seller are all 404.",
    parameters: [vendorId("sellerId")],
    response: vendorRef("StaffVendorDetail"),
  }),
  patch: staffVendorOperation(["ADMIN"], {
    operationId: "updateStaffVendorCommercial",
    summary: "CC-49: set the commission override and trusted publishing",
    description:
      "ADMIN only. Versioned (409 VERSION_CONFLICT) and idempotent. The commission override is 0 to 5000 basis points or null for the platform rate. Sending neither field, an unknown field or an out-of-range value is 422. Audited with before and after values.",
    parameters: [vendorId("sellerId"), ...vendorIdempotency],
    body: vendorRef("StaffVendorCommercialInput"),
    response: vendorRef("StaffVendorDetail"),
  }),
};
contract.paths["/staff/vendors/{sellerId}/decision"] = {
  post: staffVendorOperation(staffReviewers, {
    operationId: "decideStaffVendor",
    summary: "CC-49: approve or reject an application, suspend or resume a shop",
    description:
      "ADMIN and OPERATIONS. Versioned (409 VERSION_CONFLICT) and idempotent. APPROVE and REJECT apply only to PENDING_APPROVAL; SUSPEND only to APPROVED; RESUME only to SUSPENDED (409 ACTION_NOT_ALLOWED otherwise). APPROVE re-checks that the application is complete and answers 422 with a field error for each gap. APPROVE marks the reviewed documents and the dispatch location approved; REJECT keeps the reason for the vendor and schedules the documents for removal. Each decision e-mails the shop owner. A change in what shoppers can see re-checks the public copy of the shop's approved product photos.",
    parameters: [vendorId("sellerId"), ...vendorIdempotency],
    body: vendorRef("StaffVendorDecisionInput"),
    response: vendorRef("StaffVendorDetail"),
  }),
};
contract.paths["/staff/vendors/{sellerId}/mfa-reset"] = {
  post: staffVendorOperation(["ADMIN"], {
    operationId: "resetStaffVendorMfa",
    summary: "CC-49: reset a vendor owner's two-step verification",
    description:
      "ADMIN only. Puts the owner into recovery, holds payouts, ends open codes and asks the sign-in provider to remove factors and sessions. If the provider cannot be reached the account stays blocked and the answer is 503 PROVIDER_UNAVAILABLE; repeating the request, with the same Idempotency-Key, finishes the revocation. A finished request is replayed without a second reset. A second request with the same key while the first is still running, or with the same key and a different reason, is 409 IDEMPOTENCY_CONFLICT and does not reach the provider. A key whose first attempt failed only ever finishes that same recovery: once the owner has recovered or been reset again under another key, repeating the failed key is 409 ACTION_NOT_ALLOWED and changes nothing.",
    parameters: [vendorId("sellerId"), ...vendorIdempotency],
    body: vendorRef("StaffVendorMfaResetInput"),
    response: vendorRef("StaffVendorMfaResetResult"),
  }),
};
contract.paths["/staff/vendors/{sellerId}/kyc/{docId}"] = {
  get: {
    ...staffVendorOperation(staffReviewers, {
      operationId: "getStaffVendorKycDocument",
      summary: "CC-49: describe an identity document, or read one verified page of it",
      description:
        "ADMIN and OPERATIONS. With meta=1 (or true) the answer is JSON. Otherwise it is one page as an image/png (page 1 to 10, default 1; a page outside that range is 422, a page the document does not have is 404). Each page read is integrity-checked, audited and sent with Cache-Control private, no-store, X-Content-Type-Options nosniff and a sandboxing Content-Security-Policy. Quarantined, purged and unknown documents, and documents of another shop, are 404.",
      parameters: [
        vendorId("sellerId"),
        vendorId("docId"),
        { name: "meta", in: "query", required: false, schema: { type: "string", enum: ["1", "true"] } },
        { name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 10, default: 1 } },
      ],
      response: vendorRef("StaffVendorKycMeta"),
    }),
  },
};
contract.paths["/staff/vendors/{sellerId}/kyc/{docId}"].get.responses["200"].content["image/png"] = {
  schema: { type: "string", format: "binary" },
};
contract.info.version = "1.2.13";
contract.info.description +=
  "\n\nv1.2.13: CC-49 adds the vendor sign-up, onboarding, branding and identity-document upload, step-up and two-step verification endpoints under /vendor, the staff vendor review endpoints under /staff/vendors, and the vendorSignupEnabled and marketplaceEnabled settings.";

// CC-50 (Phase 2 M1 final fixes): the dispatch point's opening hours, the name on the seller's ID or
// certificate, finding an open step-up code again, and what a staff approval is bound to. CC-49 has
// not been released, so these fields are required from its first release.
const vendorDayHours = {
  anyOf: [
    { type: "null" },
    {
      type: "object",
      additionalProperties: false,
      required: ["opens", "closes"],
      properties: {
        opens: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" },
        closes: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$", description: "Later than opens." },
      },
    },
  ],
};
const vendorDays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
schemas.WeeklyHours = {
  type: "object",
  additionalProperties: false,
  required: ["timezone", ...vendorDays],
  description: "CC-50: weekly opening hours at the dispatch point in Kigali time. A closed day is null; at least one day is open.",
  properties: {
    timezone: { type: "string", enum: ["Africa/Kigali"] },
    ...Object.fromEntries(vendorDays.map((day) => [day, structuredClone(vendorDayHours)])),
  },
};
const draftDispatch = schemas.VendorOnboardingDraftInput.properties.dispatch;
draftDispatch.required.push("hours");
draftDispatch.properties.hours = vendorRef("WeeklyHours");
schemas.VendorOnboardingDraftInput.properties.kycHolderName = {
  type: "string",
  minLength: 2,
  maxLength: 100,
  description: "CC-50: the name as written on the National ID, passport or RDB certificate.",
};
const holderName = { type: ["string", "null"], description: "CC-50: the name on the seller's ID or certificate, as they typed it." };
schemas.VendorOnboardingState.required.push("kycHolderName");
schemas.VendorOnboardingState.properties.kycHolderName = holderName;
for (const state of [schemas.VendorOnboardingState, schemas.StaffVendorDetail]) {
  const dispatch = state.properties.dispatch.anyOf.find((item) => item.type === "object");
  dispatch.required.push("hours");
  dispatch.properties.hours = { anyOf: [vendorRef("WeeklyHours"), { type: "null" }] };
}
schemas.StaffVendorDetail.required.push("kycHolderName", "holderNameMismatch");
schemas.StaffVendorDetail.properties.kycHolderName = {
  ...holderName,
  description:
    "CC-50: the name on the seller's ID or certificate, as they typed it. CC-52: null for roles without vendors.readKyc or payouts.read (SUPPORT); holderNameMismatch is still returned to every role.",
};
schemas.StaffVendorDetail.properties.holderNameMismatch = {
  type: "boolean",
  description: "CC-50: true when both names are present and are not the same words, ignoring case, accents, punctuation and order.",
};
schemas.StaffVendorKycDocument.required.push("sha256", "sizeBytes");
schemas.StaffVendorKycDocument.properties.sha256 = {
  type: "string",
  pattern: "^[0-9a-f]{64}$",
  description: "CC-50: digest of the reviewed pages. Sent back with an approval.",
};
schemas.StaffVendorKycDocument.properties.sizeBytes = {
  type: "integer",
  minimum: 1,
  maximum: 10000000,
  description: "CC-50: size of the file the seller uploaded.",
};
schemas.StaffVendorDecisionInput.properties.documents = {
  type: "array",
  maxItems: 10,
  description:
    "CC-50: needed for APPROVE (422 without it). The documents shown to the reviewer, each with its sha256 from StaffVendorDetail. 409 VERSION_CONFLICT when the current documents differ.",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["docId", "sha256"],
    properties: { docId: { type: "string", format: "uuid" }, sha256: { type: "string", pattern: "^[0-9a-f]{64}$" } },
  },
};
schemas.VendorActiveStepUp = {
  type: "object",
  additionalProperties: false,
  required: ["challenge"],
  properties: {
    challenge: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: ["challengeId", "expiresAt", "version"],
          properties: {
            challengeId: { type: "string", format: "uuid" },
            expiresAt: { type: "string", format: "date-time" },
            version: { type: "integer", minimum: 1, maximum: 9007199254740991, description: "The draft version the code is for." },
          },
        },
      ],
    },
  },
};
contract.paths["/vendor/step-up/active"] = {
  get: vendorOperation({
    operationId: "getVendorActiveStepUp",
    summary: "CC-50: the one-time code that is still open for the signed-in vendor, without the code",
    description:
      "Lets the screen ask for the code already sent after a reload. Answers a challenge only when it belongs to this vendor and session, is for the current draft version, is unused, unexpired and not locked; otherwise null. Never returns the code and never sends one. Rate limited (429).",
    parameters: [{ name: "action", in: "query", required: true, schema: { type: "string", enum: ["VENDOR_ONBOARDING_SUBMIT"] } }],
    response: vendorRef("VendorActiveStepUp"),
  }),
};
contract.paths["/vendor/onboarding/submit"].post.description +=
  " CC-50: while no reviewed Seller Agreement text is published for that version, the answer is 409 PUBLICATION_BLOCKED and nothing changes. The dispatch hours and the name on the ID or certificate are also required.";
schemas.Settings.properties.marketplaceEnabled.description +=
  " CC-50: PUT /staff/settings refuses to turn it on (422) until seller shops can be shown to shoppers (Milestone 3b).";
contract.info.version = "1.2.14";
contract.info.description +=
  "\n\nv1.2.14: CC-50 adds GET /vendor/step-up/active, the dispatch opening hours and ID or certificate name, document digests and sizes for staff review, approval bound to those digests, and refusals while the Seller Agreement is unpublished or the marketplace is not ready.";

// CC-51 (Phase 2 M2b): the seller app, seller push, seller Google sign-in and the /sell autosave.
// Additive: every new request field is optional, and nothing above is removed or tightened.
Object.assign(schemas.Settings.properties, {
  vendorPushEnabled: {
    type: "boolean",
    description:
      "CC-51: let sellers turn on alerts in the seller app (/vendor). Off by default; independent of the shopper app switches. Optional on update; left out, the current value is kept.",
  },
});
// Two new codes in the error vocabulary.
schemas.Error.properties.code.enum.splice(schemas.Error.properties.code.enum.indexOf("INTERNAL_ERROR"), 0, "ACCOUNT_CHANGED", "CONFLICT");
schemas.Error.properties.code.description =
  "CC-51 adds ACCOUNT_CHANGED (409: the screen was opened for another seller account than the one signed in now; nothing is read or written) and CONFLICT (409: a one-off key, such as a notice dedupe key, was reused with different content).";

const vendorPushSubscription = structuredClone(
  contract.paths["/mobile-app/alerts"].post.requestBody.content["application/json"].schema.properties.subscription,
);
const vendorExpectedSeller = {
  type: "string",
  format: "uuid",
  description:
    "CC-51: the seller account this screen was opened for. A precondition only, never the identity: the shop always comes from the session. A different account answers 409 ACCOUNT_CHANGED and nothing is written or uploaded.",
};
const vendorExpectedSellerQuery = {
  name: "expectedSellerId",
  in: "query",
  required: false,
  schema: { type: "string", format: "uuid" },
  description: vendorExpectedSeller.description,
};
Object.assign(schemas, {
  VendorAppConfig: {
    type: "object",
    additionalProperties: false,
    required: ["pushKey", "support"],
    description: "CC-51: the seller app's settings. No personal data.",
    properties: {
      pushKey: {
        type: ["string", "null"],
        description: "The public VAPID key while vendorPushEnabled is on and the server has push keys; otherwise null.",
      },
      support: {
        type: "object",
        additionalProperties: false,
        required: ["whatsapp", "phone"],
        description: "The public business number from Staff → Settings, for the offline screen. Always an object; whatsapp and phone are each null when no number is set.",
        properties: { whatsapp: { type: ["string", "null"] }, phone: { type: ["string", "null"] } },
      },
    },
  },
  VendorPushEnrollInput: {
    type: "object",
    additionalProperties: false,
    required: ["subscription"],
    properties: { subscription: vendorPushSubscription },
  },
  VendorPushRevokeInput: {
    type: "object",
    additionalProperties: false,
    required: ["endpoint"],
    properties: { endpoint: structuredClone(vendorPushSubscription.properties.endpoint) },
  },
  VendorPushResult: {
    type: "object",
    additionalProperties: false,
    required: ["enrolled"],
    properties: { enrolled: { type: "boolean" } },
  },
  VendorOAuthIntentInput: {
    type: "object",
    additionalProperties: false,
    required: ["purpose", "turnstileToken"],
    properties: {
      purpose: { type: "string", enum: ["signin", "signup"] },
      turnstileToken: {
        type: "string",
        minLength: 1,
        maxLength: 2048,
        description: "Cloudflare Turnstile token. The action is vendor_google for purpose signin and vendor_signup for purpose signup.",
      },
    },
  },
  VendorOAuthIntent: {
    type: "object",
    additionalProperties: false,
    required: ["status", "attempt"],
    properties: {
      status: { type: "string", enum: ["READY"] },
      attempt: { type: "string", description: "Return this nonce as the attempt query on the fixed callback path. Starting again replaces the previous intent." },
    },
  },
});
contract.paths["/vendor/app"] = {
  get: vendorOperation({
    operationId: "getVendorAppConfig",
    summary: "CC-51: settings for the seller app (/vendor), with no personal data",
    description:
      "Needs no session. Never cached (private, no-store), so a change in Staff → Settings applies at once. Seller push depends only on vendorPushEnabled and the server's push keys, never on the shopper app switches.",
    security: [],
    response: vendorRef("VendorAppConfig"),
  }),
};
contract.paths["/vendor/push"] = {
  post: vendorOperation({
    operationId: "enrollVendorDevice",
    summary: "CC-51: turn on seller alerts in this browser for the signed-in member",
    description:
      "Allowed from the first sign-in, while the application is a draft or in review. Idempotent. While vendorPushEnabled is off or the server has no push keys the answer is 409 ACTION_NOT_ALLOWED. The seller and member come from the session. Enrolling the same browser again keeps one row. A browser belongs to one member at a time: another member's enrolment of the same browser moves here only when it holds the same browser secret. At most 5 active browsers per member; enrolling a sixth stops the least recently seen one. Limited to 20 enrol and revoke requests per member in 10 minutes (vendorPush).",
    parameters: vendorIdempotency,
    body: vendorRef("VendorPushEnrollInput"),
    response: vendorRef("VendorPushResult"),
  }),
  delete: vendorOperation({
    operationId: "revokeVendorDevice",
    summary: "CC-51: turn off seller alerts in this browser",
    description:
      "Stops this member's enrolment of the browser and clears its stored subscription. Another member's or another seller's browser is answered exactly like one that was never enrolled (404). Revoking twice is answered with enrolled false. Shares the vendorPush rate limit.",
    body: vendorRef("VendorPushRevokeInput"),
    response: vendorRef("VendorPushResult"),
  }),
};
contract.paths["/vendor/push/status"] = {
  post: vendorOperation({
    operationId: "checkVendorDevice",
    summary: "CC-51: whether this exact browser subscription is enrolled and active for the signed-in member",
    description:
      "POST because the subscription keys must never travel in a URL. Not read-only: when the answer is true, the member's own enrolment gets a new last-seen time, at most once an hour, so the device limit stops the browser least recently in use. No other row is ever written. No Idempotency-Key. Limited to 120 checks per member in 10 minutes (vendorPushStatus). The seller app shows alerts as on only when this answers true.",
    body: vendorRef("VendorPushEnrollInput"),
    response: vendorRef("VendorPushResult"),
  }),
};
contract.paths["/vendor/oauth/intent"] = {
  post: vendorOperation({
    operationId: "startVendorGoogleSignIn",
    summary: "CC-51: start seller Google sign-in or sign-up after the security check",
    description:
      "404 NOT_FOUND while the server setting VENDOR_GOOGLE_SIGN_IN is unset or off, before anything else is read. Needs no session. Needs a Turnstile token for the action vendor_google when purpose is signin, or vendor_signup when purpose is signup (403 FORBIDDEN otherwise; on /sell the Google button reuses the sign-up form's own check); sign-up also needs seller applications to be open (403). Limited to 10 per address in 10 minutes (vendorOAuth, 429). On success it sets a signed, HttpOnly, SameSite=Lax intent cookie for the path /vendor/auth that lasts 10 minutes; the browser then goes to Google through the sign-in provider. Google returns to GET /vendor/auth/callback (a page route outside /api/v1), which exchanges the one-use code with PKCE and answers 303 to one fixed address on the shop's own origin: /vendor, /sell, or /vendor/sign-in with error=no-account, not-allowed, use-password, unavailable, cancelled or restart. The attempt query must match the signed intent. A stale return goes to restart without consuming a newer intent. Only user cancellation goes to cancelled. Nothing in the request chooses the address. A seller signs in the way they signed up: a Google session on an account opened with a password is refused (use-password), and Google never adds a password. When the server has no Turnstile provider set, hosted shops resolve it to disabled, which refuses every check.",
    security: [],
    body: vendorRef("VendorOAuthIntentInput"),
    response: vendorRef("VendorOAuthIntent"),
  }),
};

// The /sell autosave and the account binding of an open screen.
Object.assign(schemas.VendorOnboardingDraftInput.properties, {
  expectedSellerId: vendorExpectedSeller,
  autosave: {
    type: "boolean",
    description:
      "CC-51: true for a save made while the seller types. Counted in its own limit of 120 per seller in 10 minutes (vendorOnboardingAutosave), apart from Save and continue (60 in 10 minutes), so a manual save always has room.",
  },
  supersedes: {
    type: "string",
    pattern: "^[A-Za-z0-9_:.\\-]{16,128}$",
    description:
      "CC-51: the Idempotency-Key of this screen's autosave that is still in flight when the final save on leaving the page overtakes it. Has effect only with autosave true: the final save may then advance one version past that exact autosave. Any other predecessor at a stale version is 409 VERSION_CONFLICT.",
  },
});
schemas.Error.properties.reason = {
  type: "string",
  enum: ["PROOF_REJECTED", "SESSION_ENDED", "MFA_REQUIRED", "USE_PASSWORD", "USE_GOOGLE"],
  description: "CC-51 seller refusal. On 401, retry a rejected or expired proof in the dialog or sign in for an ended session. On 403, only MFA_REQUIRED permits two-step setup.",
};
const mfaRead = contract.paths["/vendor/mfa"].get;
mfaRead.parameters = [{ name: "purpose", in: "query", required: false, schema: { type: "string", enum: ["password-reset"] } }];
mfaRead.description = "CC-51: normally returns the two-step state. With purpose=password-reset, a verified recovery or OTP session can read only its own active membership method. This grants no seller access.";
mfaRead.responses["200"].content = vendorJson({ oneOf: [
  vendorRef("VendorMfaStatus"),
  { type: "object", additionalProperties: false, required: ["method"], properties: { method: { type: "string", enum: ["GOOGLE", "PASSWORD"] } } },
] });
contract.paths["/vendor/step-up/active"].get.parameters.push(structuredClone(vendorExpectedSellerQuery));
for (const operation of [contract.paths["/vendor/step-up"].post, contract.paths["/vendor/step-up/active"].get]) {
  operation.description += " CC-51: a different expectedSellerId returns 409 ACCOUNT_CHANGED before checking, creating or sending a code.";
}
contract.paths["/vendor/onboarding/submit"].post.description +=
  " CC-51: the reason for 401 UNAUTHORIZED is PROOF_REJECTED for a rejected or expired code, or SESSION_ENDED for a lost session.";
for (const name of ["VendorStepUpIssueInput", "VendorSubmitInput", "VendorKycUploadIntentInput", "VendorMediaIntentInput"]) {
  schemas[name].properties.expectedSellerId = structuredClone(vendorExpectedSeller);
}
Object.assign(schemas.VendorOnboardingState.properties, {
  phoneRevision: {
    type: ["string", "null"],
    description:
      "CC-51: only when the request carried expectedSellerId. An opaque value that changes when the stored phone changes, even if the masked digits stay the same.",
  },
  tinRevision: {
    type: ["string", "null"],
    description: "CC-51: only when the request carried expectedSellerId. Like phoneRevision, for the TIN.",
  },
});
schemas.VendorOnboardingState.properties.payout.anyOf.find((item) => item.type === "object").properties.version = {
  type: "integer",
  minimum: 1,
  maximum: 9007199254740991,
  description: "CC-51: only when the request carried expectedSellerId. Changes when the payout number changes.",
};
const onboardingPaths = contract.paths["/vendor/onboarding"];
onboardingPaths.get.parameters = [vendorExpectedSellerQuery];
onboardingPaths.get.description +=
  " CC-51: the optional expectedSellerId query refuses a screen opened for another account (409 ACCOUNT_CHANGED) and adds phoneRevision, tinRevision and payout.version.";
onboardingPaths.put.description +=
  " CC-51: expectedSellerId refuses a screen opened for another account (409 ACCOUNT_CHANGED) before the rate limit and before anything is read or written; autosave picks the autosave rate limit; supersedes lets a final save overtake its own autosave.";
for (const [template, method] of [
  ["/vendor/onboarding/submit", "post"],
  ["/vendor/kyc/upload-intents", "post"],
  ["/vendor/media/upload-intents", "post"],
]) {
  contract.paths[template][method].description +=
    " CC-51: the optional expectedSellerId in the body refuses a screen opened for another account (409 ACCOUNT_CHANGED) before any write or storage upload.";
}
for (const template of [
  "/vendor/kyc/{docId}/content",
  "/vendor/kyc/{docId}/finalize",
  "/vendor/media/{uploadId}/content",
  "/vendor/media/{uploadId}/finalize",
]) {
  const operation = contract.paths[template].put ?? contract.paths[template].post;
  operation.parameters.push(structuredClone(vendorExpectedSellerQuery));
  operation.description +=
    " CC-51: the optional expectedSellerId query refuses a screen opened for another account (409 ACCOUNT_CHANGED) before any write or storage upload. Hosted signed upload URLs carry no seller id.";
}
contract.info.version = "1.2.15";
contract.info.description +=
  "\n\nv1.2.15: CC-51 adds GET /vendor/app, POST and DELETE /vendor/push, POST /vendor/push/status, POST /vendor/oauth/intent, the vendorPushEnabled setting, the ACCOUNT_CHANGED and CONFLICT error codes, seller refusal reasons, the recovery method check, and the optional expectedSellerId, autosave and supersedes fields of the seller application.";

// CC-52 (R16): why an approved product is not in the shop yet. STOCK clears when stock is added and
// PHOTOS when the photos are public (the product then goes in the shop on its own); OTHER needs staff.
const shopWaitingFor = {
  type: ["string", "null"],
  enum: ["STOCK", "PHOTOS", "OTHER", null],
  description:
    "CC-52: set only for an APPROVED product that has never been in the shop since its approval: STOCK (no stock yet; it goes in the shop on its own when stock is added), PHOTOS (its photos are being made public; it goes in the shop on its own once they are) or OTHER (another publication check fails; staff publish it from Staff → Catalog once it is fixed). Null otherwise, including a product staff took out of the shop.",
};

// CC-52 (Phase 2 M2c, DR-164 to DR-168): the seller catalogue (products, composer drafts, product
// photos and stock), seller offers and same-shop bundles with their discount guard rails, and Staff →
// Moderation. Additive: new paths and schemas, one new error code, one new upload purpose, one new
// step-up action and optional fields. Every /vendor/products and /vendor/promotions route needs an
// APPROVED shop (403 FORBIDDEN "Your shop needs approval to add products." otherwise); the shop always
// comes from the session, so another shop's product, draft, upload, offer or bundle is 404.
schemas.Error.properties.code.enum.splice(schemas.Error.properties.code.enum.indexOf("INTERNAL_ERROR"), 0, "PREVIEW_REQUIRED");
schemas.Error.properties.code.description +=
  " CC-52 adds PREVIEW_REQUIRED (422: a seller discount above 20% needs previewConfirmed true after the seller has seen the new price; nothing is written).";
const vendorVersion = { type: "integer", minimum: 1, maximum: 2147483647 };
const vendorUuid = { type: "string", format: "uuid" };
const vendorMoney = { type: "integer", minimum: 1, maximum: 9007199254740991 };
const vendorStock = { type: "integer", minimum: 0, maximum: 2147483647 };
const vendorOptionLabel = { type: "string", enum: ["Shade", "Size"] };
const vendorModeration = { type: "string", enum: ["NOT_REQUIRED", "PENDING_REVIEW", "APPROVED", "REJECTED", "SUSPENDED"] };
const vendorPublish = { type: "string", enum: ["DRAFT", "PUBLISHED", "ARCHIVED"] };
const vendorPhotoIds = (minItems) => ({
  type: "array",
  ...(minItems ? { minItems } : {}),
  maxItems: 5,
  uniqueItems: true,
  items: vendorUuid,
  description:
    "Upload ids of this shop's own finalized PRODUCT_PHOTO uploads, cover first. At most 5 (MAX_PRODUCT_PHOTOS). Another shop's upload, an unfinished upload or a photo already attached to another product is refused.",
});
const vendorProductText = {
  title: { type: "string", minLength: 1, maxLength: 180 },
  brand: { type: "string", minLength: 1, maxLength: 120 },
  categoryId: { ...vendorUuid, description: "A published category." },
  description: { type: "string", maxLength: 12000 },
};
const vendorStepUpProof = {
  type: "object",
  additionalProperties: false,
  required: ["challengeId", "code"],
  properties: { challengeId: vendorUuid, code: { type: "string", pattern: "^[0-9]{6}$" } },
  description:
    "Needed at 50% or more: a code from POST /vendor/step-up with action VENDOR_STEEP_DISCOUNT, issued for exactly this product or products, percentage and dates. A code for one payload never confirms another (a code for 50% does not confirm 60%).",
};
const vendorDiscount = {
  percentOff: { type: "integer", minimum: 1, maximum: 90 },
  previewConfirmed: {
    type: "boolean",
    description: "Needed as true above 20%, once the seller has seen the before and after price in RWF; otherwise 422 PREVIEW_REQUIRED.",
  },
  startsAt: { type: "string", format: "date-time" },
};
const vendorOfferFields = {
  ...vendorDiscount,
  endsAt: { type: "string", format: "date-time", description: "After startsAt and in the future." },
  productId: { ...vendorUuid, description: "One of this shop's APPROVED products that is not archived." },
};
const vendorBundleFields = {
  ...vendorDiscount,
  endsAt: { type: "string", format: "date-time", description: "Optional; left out, the bundle runs until ended." },
  name: { type: "string", minLength: 1, maxLength: 80 },
  productIds: {
    type: "array",
    minItems: 2,
    maxItems: 6,
    uniqueItems: true,
    items: vendorUuid,
    description: "Two to six of this shop's own APPROVED products. A bundle never mixes shops (the database refuses it).",
  },
};
const vendorOfferPayload = { type: "object", additionalProperties: false, required: ["percentOff", "startsAt", "endsAt", "productId"], properties: vendorOfferFields };
const vendorBundlePayload = { type: "object", additionalProperties: false, required: ["percentOff", "startsAt", "name", "productIds"], properties: vendorBundleFields };
Object.assign(schemas, {
  VendorProductDraftContent: {
    type: "object",
    additionalProperties: false,
    description: "CC-52: what the composer holds while the seller types. Every field is optional and may be incomplete; only finished photo ids are kept. At most 32 KiB once stored.",
    properties: {
      title: { type: "string", maxLength: 180 },
      brand: { type: "string", maxLength: 120 },
      description: { type: "string", maxLength: 12000 },
      categoryId: { anyOf: [vendorUuid, { type: "string", enum: [""] }] },
      photoUploadIds: vendorPhotoIds(0),
      priceRwf: { anyOf: [vendorMoney, { type: "null" }] },
      stock: { anyOf: [vendorStock, { type: "null" }] },
      optionLabel: vendorOptionLabel,
      variants: {
        type: "array",
        maxItems: 100,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string", maxLength: 80 },
            priceRwf: { anyOf: [vendorMoney, { type: "null" }] },
            stock: { anyOf: [vendorStock, { type: "null" }] },
          },
        },
      },
    },
  },
  VendorProductDraftInput: {
    type: "object",
    additionalProperties: false,
    required: ["expectedVersion", "payload"],
    properties: {
      expectedSellerId: structuredClone(vendorExpectedSeller),
      expectedVersion: {
        anyOf: [vendorVersion, { type: "null" }],
        description: "The version of the open draft, or null when there is none yet. Anything else is 409 VERSION_CONFLICT.",
      },
      payload: vendorRef("VendorProductDraftContent"),
    },
  },
  VendorProductDraft: {
    anyOf: [
      { type: "null" },
      {
        type: "object",
        additionalProperties: false,
        required: ["id", "version", "payload"],
        properties: { id: vendorUuid, version: vendorVersion, payload: vendorRef("VendorProductDraftContent") },
      },
    ],
    description: "CC-52: the signed-in member's open composer draft, or null.",
  },
  VendorProductDraftSaved: {
    type: "object",
    additionalProperties: false,
    required: ["id", "version"],
    properties: { id: vendorUuid, version: { ...vendorVersion, description: "Never repeats for this member, even after a draft is submitted." } },
  },
  VendorProductSubmitInput: {
    type: "object",
    additionalProperties: false,
    required: ["title", "brand", "categoryId", "description", "photoUploadIds"],
    description:
      "CC-52: either one price and stock (priceRwf and stock, no optionLabel or variants) or 1 to 100 options (optionLabel and variants with names that differ ignoring case, no top-level priceRwf or stock). draftId and expectedVersion come together or not at all. The shop web link and the product code are made by the server; sellerId, moderationState, trustedAutoPublish, isVendorManaged, supplierId or any other field is 422.",
    properties: {
      expectedSellerId: structuredClone(vendorExpectedSeller),
      draftId: { ...vendorUuid, description: "The open composer draft this submission comes from; it is marked submitted." },
      expectedVersion: vendorVersion,
      ...vendorProductText,
      photoUploadIds: vendorPhotoIds(1),
      priceRwf: vendorMoney,
      stock: vendorStock,
      optionLabel: vendorOptionLabel,
      variants: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "priceRwf", "stock"],
          properties: { name: { type: "string", minLength: 1, maxLength: 80 }, priceRwf: vendorMoney, stock: vendorStock },
        },
      },
    },
  },
  VendorProductSubmitted: {
    type: "object",
    additionalProperties: false,
    required: ["productId", "moderationState"],
    properties: {
      productId: vendorUuid,
      moderationState: {
        type: "string",
        enum: ["PENDING_REVIEW", "APPROVED"],
        description: "PENDING_REVIEW for staff review; APPROVED when the shop is Trusted (the system approves it, with its own audit row). A replay returns the decision the submission got.",
      },
    },
  },
  VendorProductUpdateInput: {
    type: "object",
    additionalProperties: false,
    required: ["expectedVersion"],
    description: "CC-52: at least one field besides expectedVersion and expectedSellerId. Fields left out keep their value.",
    properties: {
      expectedSellerId: structuredClone(vendorExpectedSeller),
      expectedVersion: { ...vendorVersion, description: "The product version (VendorProduct.version)." },
      ...vendorProductText,
      photoUploadIds: {
        ...vendorPhotoIds(1),
        description:
          "The full new photo list, cover first, 1 to 5 photos. Adding or removing a photo counts as a content change (see the operation); reordering or a new cover does not. A removed photo is withdrawn from the public copy.",
      },
      variants: {
        type: "array",
        minItems: 1,
        maxItems: 100,
        description: "New prices for existing active options. Prices and stock never send a product back for review.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "priceRwf"],
          properties: { id: vendorUuid, priceRwf: vendorMoney },
        },
      },
    },
  },
  VendorProductUpdated: {
    type: "object",
    additionalProperties: false,
    required: ["moderationState", "reReview"],
    properties: {
      moderationState: vendorModeration,
      reReview: { type: "boolean", description: "True when the edit sent the product back to PENDING_REVIEW and out of the shop." },
    },
  },
  VendorProduct: {
    type: "object",
    additionalProperties: false,
    required: ["id", "slug", "title", "description", "brand", "categoryId", "optionLabel", "version", "moderationState", "moderationNote", "publishState", "waitingFor", "media", "variants"],
    description: "CC-52: one of the signed-in shop's own products.",
    properties: {
      id: vendorUuid,
      slug: { type: "string", description: "The shop web link, made by the server from the title." },
      title: { type: "string" },
      description: { type: "string" },
      brand: { type: "string" },
      categoryId: vendorUuid,
      optionLabel: { type: ["string", "null"] },
      version: vendorVersion,
      moderationState: vendorModeration,
      moderationNote: { type: ["string", "null"], description: "The note staff wrote when they sent the product back or paused it." },
      publishState: vendorPublish,
      waitingFor: shopWaitingFor,
      media: {
        type: "array",
        description: "The product's current photos, cover first. Removed photos are not listed.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "alt", "reviewState", "uploadId", "url"],
          properties: {
            id: vendorUuid,
            alt: { type: "string" },
            reviewState: { type: "string", enum: ["PENDING", "APPROVED"] },
            uploadId: { ...vendorUuid, description: "The PRODUCT_PHOTO upload this photo came from; send it back in photoUploadIds to keep the photo." },
            url: { type: "string", format: "uri", description: "The app's guarded /media address: the owner's preview works before approval." },
          },
        },
      },
      variants: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "attributes", "sku", "priceRwf", "version", "stock", "reserved", "committed", "lotVersion"],
          properties: {
            id: vendorUuid,
            attributes: { type: "object", additionalProperties: { type: "string" } },
            sku: { type: "string", description: "The product code, made by the server." },
            priceRwf: vendorMoney,
            version: vendorVersion,
            stock: { ...vendorStock, description: "On hand in the shop's own vendor-managed lot at its active dispatch location." },
            reserved: vendorStock,
            committed: vendorStock,
            lotVersion: { anyOf: [vendorVersion, { type: "null" }], description: "Send as expectedVersion to the stock route; null before the first stock change." },
          },
        },
      },
    },
  },
  VendorProductPage: {
    type: "object",
    additionalProperties: false,
    required: ["items", "nextCursor", "commissionBps"],
    properties: {
      items: { type: "array", maxItems: 20, items: vendorRef("VendorProduct") },
      nextCursor: { anyOf: [vendorUuid, { type: "null" }] },
      commissionBps: { type: "integer", minimum: 0, maximum: 10000, description: "The shop's commission in basis points, for the earnings preview." },
    },
  },
  VendorStockChangeInput: {
    type: "object",
    additionalProperties: false,
    required: ["variantId", "expectedVersion", "delta"],
    properties: {
      expectedSellerId: structuredClone(vendorExpectedSeller),
      variantId: { ...vendorUuid, description: "An active option of the product in the path." },
      expectedVersion: { ...vendorVersion, description: "The lot version (VendorProduct.variants[].lotVersion)." },
      delta: { type: "integer", minimum: -2147483648, maximum: 2147483647, not: { const: 0 }, description: "Units to add (positive) or remove (negative)." },
    },
  },
  VendorStockReceipt: {
    type: "object",
    additionalProperties: false,
    required: ["onHand", "reserved", "available", "version"],
    properties: {
      onHand: vendorStock,
      reserved: { ...vendorStock, description: "Reserved and committed units together: the floor below which stock cannot go." },
      available: { type: "integer", minimum: 0, maximum: 2147483647 },
      version: { ...vendorVersion, description: "The new lot version." },
    },
  },
  VendorOfferInput: {
    type: "object",
    additionalProperties: false,
    required: ["percentOff", "startsAt", "endsAt", "productId"],
    properties: { expectedSellerId: structuredClone(vendorExpectedSeller), ...vendorOfferFields, stepUp: vendorStepUpProof },
  },
  VendorBundleInput: {
    type: "object",
    additionalProperties: false,
    required: ["percentOff", "startsAt", "name", "productIds"],
    properties: { expectedSellerId: structuredClone(vendorExpectedSeller), ...vendorBundleFields, stepUp: vendorStepUpProof },
  },
  VendorOffer: {
    type: "object",
    additionalProperties: false,
    required: ["id", "productId", "percentOff", "startsAt", "endsAt", "productTitle"],
    properties: {
      id: vendorUuid,
      productId: vendorUuid,
      percentOff: { type: "integer", minimum: 1, maximum: 90 },
      startsAt: { type: "string", format: "date-time" },
      endsAt: { type: "string", format: "date-time" },
      productTitle: { type: "string" },
    },
  },
  VendorBundle: {
    type: "object",
    additionalProperties: false,
    required: ["id", "name", "percentOff", "startsAt", "endsAt", "productIds"],
    properties: {
      id: vendorUuid,
      name: { type: "string" },
      percentOff: { type: "integer", minimum: 1, maximum: 90 },
      startsAt: { type: "string", format: "date-time" },
      endsAt: { type: ["string", "null"], format: "date-time" },
      productIds: { type: "array", items: vendorUuid },
    },
  },
  VendorEndPromotionInput: {
    type: "object",
    additionalProperties: false,
    properties: { expectedSellerId: structuredClone(vendorExpectedSeller) },
  },
  VendorPromotionEnded: { type: "object", additionalProperties: false, properties: {} },
});

// Product photos: a second purpose for the seller media upload routes.
schemas.VendorMediaIntentInput.properties.purpose.enum.push("PRODUCT_PHOTO");
schemas.VendorMediaIntentInput.properties.purpose.description =
  "CC-52 adds PRODUCT_PHOTO: a product photo, only for an APPROVED shop (403 FORBIDDEN \"Your shop needs approval to add products.\").";
schemas.VendorMediaResult.properties.url = {
  type: ["string", "null"],
  format: "uri",
  description: "CC-52: PRODUCT_PHOTO only. The owner's preview at the app's guarded /media address; null when the photo was rejected.",
};
contract.paths["/vendor/media/upload-intents"].post.description +=
  " CC-52: purpose PRODUCT_PHOTO issues a product photo upload for an APPROVED shop only (403 FORBIDDEN \"Your shop needs approval to add products.\" for a draft, pending or rejected shop). Branding is still allowed during onboarding.";
contract.paths["/vendor/media/{uploadId}/content"].put.description +=
  " CC-52: the same route takes a PRODUCT_PHOTO upload's bytes. With hosted storage this route answers 404 for every purpose: the bytes go only to the signed URL.";
contract.paths["/vendor/media/{uploadId}/finalize"].post.description +=
  " CC-52: a PRODUCT_PHOTO upload is re-encoded to WebP at most 1200 px on its longest side, stored at products/<uploadId>.webp and returned with url. It stays private (owner and staff only) until staff approve the product it is attached to and the marketplace is open; an anonymous /media request for it is 404.";

// The steep-discount code.
const stepUpIssue = schemas.VendorStepUpIssueInput;
stepUpIssue.properties.action.enum.push("VENDOR_STEEP_DISCOUNT");
stepUpIssue.properties.payload = {
  oneOf: [vendorOfferPayload, vendorBundlePayload],
  description:
    "CC-52: required with action VENDOR_STEEP_DISCOUNT and refused with VENDOR_ONBOARDING_SUBMIT. The exact offer or bundle the code confirms: percentOff 50 or more (422 otherwise), previewConfirmed true (422 PREVIEW_REQUIRED otherwise) and this shop's own APPROVED products (404 for another shop's).",
};
contract.paths["/vendor/step-up"].post.description +=
  " CC-52: action VENDOR_STEEP_DISCOUNT e-mails a code bound to one exact offer or bundle (payload) of an APPROVED shop, for a discount of 50% or more. Issuing it replaces this shop's earlier open steep-discount code. The same one-minute wait and limits apply.";

const productNotes =
  " Every route needs an APPROVED shop (403 FORBIDDEN otherwise). The shop comes from the session; another shop's product is 404, exactly like a missing one.";
contract.paths["/vendor/products"] = {
  get: vendorOperation({
    operationId: "listVendorProducts",
    summary: "CC-52: the signed-in shop's products, newest first, 20 at a time",
    description: "cursor is the id of the last product of the previous page; an unknown cursor or another shop's product id is 404." + productNotes,
    parameters: [
      structuredClone(vendorExpectedSellerQuery),
      { name: "cursor", in: "query", required: false, schema: vendorUuid },
    ],
    response: vendorRef("VendorProductPage"),
  }),
  post: vendorOperation({
    operationId: "submitVendorProduct",
    summary: "CC-52: submit a new product for review",
    description:
      "Versioned against the composer draft when draftId is sent (409 VERSION_CONFLICT) and idempotent. Creates the product as a DRAFT with moderationState PENDING_REVIEW, its options with server-made product codes, its photos (PENDING) and one vendor-managed lot per option at the shop's active dispatch location, with the starting stock recorded as one RECEIPT movement by the seller member (409 ACTION_NOT_ALLOWED when the shop has no active, approved dispatch location). A Trusted shop's product is approved by the system with its own audit row, sends no e-mail, and goes live once its photos are public. Seller-created records are real data (VERIFIED) and reach shoppers only through moderation and, from Milestone 3b, the marketplace." +
      productNotes,
    parameters: vendorIdempotency,
    body: vendorRef("VendorProductSubmitInput"),
    status: "201",
    responseDescription: "Submitted",
    response: vendorRef("VendorProductSubmitted"),
  }),
};
contract.paths["/vendor/products/drafts"] = {
  get: vendorOperation({
    operationId: "getVendorProductDraft",
    summary: "CC-52: the signed-in member's open composer draft",
    description: "null when there is none. With draftId, that draft only: another member's or a submitted draft is 404." + productNotes,
    parameters: [
      structuredClone(vendorExpectedSellerQuery),
      { name: "draftId", in: "query", required: false, schema: vendorUuid },
    ],
    response: vendorRef("VendorProductDraft"),
  }),
  put: vendorOperation({
    operationId: "saveVendorProductDraft",
    summary: "CC-52: save the composer while the seller types, so a closed tab loses nothing",
    description:
      "One open draft per member. Versioned (409 VERSION_CONFLICT); no Idempotency-Key, the version guards replays. A payload over 32 KiB once stored is 422. Photo ids must be this shop's own finished product photos." +
      productNotes,
    body: vendorRef("VendorProductDraftInput"),
    response: vendorRef("VendorProductDraftSaved"),
  }),
};
contract.paths["/vendor/products/{productId}"] = {
  get: vendorOperation({
    operationId: "getVendorProduct",
    summary: "CC-52: one of the signed-in shop's products",
    description: "A malformed id is 404." + productNotes,
    parameters: [vendorId("productId"), structuredClone(vendorExpectedSellerQuery)],
    response: vendorRef("VendorProduct"),
  }),
  patch: vendorOperation({
    operationId: "updateVendorProduct",
    summary: "CC-52: edit a product's text, photos or prices",
    description:
      "Versioned (409 VERSION_CONFLICT) and idempotent. A SUSPENDED or archived product cannot be edited (409 ACTION_NOT_ALLOWED). On an APPROVED product, a change to the title, description, brand or category, or adding or removing a photo, sends it back to PENDING_REVIEW and out of the shop (reReview true); for a Trusted shop the system approves the edit again instead. Price changes and a new photo order or cover keep it live. Any change to a REJECTED product resubmits it for staff review, for a Trusted shop too: once staff send a product back, only staff can approve it again. A PENDING_REVIEW product stays in review." +
      productNotes,
    parameters: [vendorId("productId"), ...vendorIdempotency],
    body: vendorRef("VendorProductUpdateInput"),
    response: vendorRef("VendorProductUpdated"),
  }),
};
contract.paths["/vendor/products/{productId}/stock"] = {
  post: vendorOperation({
    operationId: "changeVendorStock",
    summary: "CC-52: add or remove stock for one option",
    description:
      "Changes the option's vendor-managed lot at the shop's active dispatch location, creating it on first use. Versioned on the lot (409 VERSION_CONFLICT) and idempotent; a replay returns the first receipt. Stock can never go below the units reserved or committed for orders (409 STOCK_CHANGED). Every accepted change writes one inventory movement with actor VENDOR and the member's id. A SUSPENDED or archived product is 409 ACTION_NOT_ALLOWED; an option of another product or shop is 404. Adding stock to an APPROVED draft that has never been in the shop since its approval (waitingFor STOCK) publishes it right after the commit once its photos are public (DR-165), with a SYSTEM audit row; during a storage outage the queued batch job publishes it later. A product staff took out of the shop is never put back." +
      productNotes,
    parameters: [vendorId("productId"), ...vendorIdempotency],
    body: vendorRef("VendorStockChangeInput"),
    response: vendorRef("VendorStockReceipt"),
  }),
};
const promotionNotes =
  " Discount guard rails are enforced here, not only on the screen: above 20% the request needs previewConfirmed true (422 PREVIEW_REQUIRED); at 50% or more it also needs stepUp with a code issued for this exact payload (422 VALIDATION_ERROR without one, 401 PROOF_REJECTED for a wrong, used or expired code; a retry with the same Idempotency-Key does not spend a second code). Only this shop's APPROVED, unarchived products (another shop's is 404). Idempotent." +
  productNotes.replace(" product is 404", " product, offer or bundle is 404");
contract.paths["/vendor/promotions/offers"] = {
  post: vendorOperation({
    operationId: "createVendorOffer",
    summary: "CC-52: start a percentage offer on one of the shop's products",
    description: "An offer that overlaps another offer on the same product is 422." + promotionNotes,
    parameters: vendorIdempotency,
    body: vendorRef("VendorOfferInput"),
    status: "201",
    responseDescription: "Created",
    response: vendorRef("VendorOffer"),
  }),
};
contract.paths["/vendor/promotions/bundles"] = {
  post: vendorOperation({
    operationId: "createVendorBundle",
    summary: "CC-52: start a bundle of two to six of the shop's own products",
    description: "The bundle and its items carry this shop as seller; the database refuses a bundle that mixes shops." + promotionNotes,
    parameters: vendorIdempotency,
    body: vendorRef("VendorBundleInput"),
    status: "201",
    responseDescription: "Created",
    response: vendorRef("VendorBundle"),
  }),
};
for (const [kind, param] of [["offers", "offerId"], ["bundles", "bundleId"]]) {
  const single = kind === "offers" ? "offer" : "bundle";
  contract.paths[`/vendor/promotions/${kind}/{${param}}/end`] = {
    post: vendorOperation({
      operationId: kind === "offers" ? "endVendorOffer" : "endVendorBundle",
      summary: `CC-52: end one of the shop's ${single}s now`,
      description: `Idempotent and audited. ${single === "offer" ? "An" : "A"} ${single} that has already ended is 409 ACTION_NOT_ALLOWED; another shop's is 404.` + productNotes,
      parameters: [vendorId(param), ...vendorIdempotency],
      body: vendorRef("VendorEndPromotionInput"),
      response: vendorRef("VendorPromotionEnded"),
    }),
  };
}

// Staff → Moderation (catalog.moderate: ADMIN and OPERATIONS).
const moderationQueueState = { type: "string", enum: ["PENDING_REVIEW", "APPROVED", "REJECTED", "SUSPENDED"] };
const shopStatus = {
  type: ["string", "null"],
  enum: ["LIVE", "WAITING", "UNPUBLISHED", null],
  description:
    "CC-52 (R17): where an APPROVED, unarchived product stands in the shop: LIVE (published), WAITING (approved but never in the shop since; see waitingFor) or UNPUBLISHED (staff took it out from Staff → Catalog). Null for any other review state.",
};
const moderationCheckId = { type: "string", enum: ["LABEL_PHOTO", "NO_BANNED_INGREDIENTS", "NO_MEDICAL_CLAIMS"] };
const moderationDecision = { type: "string", enum: ["APPROVE", "REJECT", "SUSPEND"] };
const moderationTerms = { type: "array", items: { type: "string" }, description: "Words for the reviewer to look at, such as hydroquinone or cure. They never decide anything." };
Object.assign(schemas, {
  StaffModerationSummary: {
    type: "object",
    additionalProperties: false,
    required: ["productId", "title", "brand", "sellerId", "shopName", "categoryTitle", "moderationState", "publishState", "submittedAt", "moderatedAt", "photoCount", "coverUrl", "flaggedTerms", "version", "shopStatus", "waitingFor"],
    properties: {
      productId: vendorUuid,
      title: { type: "string" },
      brand: { type: "string" },
      sellerId: vendorUuid,
      shopName: { type: "string" },
      categoryTitle: { type: "string" },
      moderationState: vendorModeration,
      publishState: vendorPublish,
      submittedAt: { type: ["string", "null"], format: "date-time" },
      moderatedAt: { type: ["string", "null"], format: "date-time" },
      photoCount: { type: "integer", minimum: 0, maximum: 9007199254740991 },
      coverUrl: { type: ["string", "null"], format: "uri" },
      flaggedTerms: moderationTerms,
      version: { type: "integer", minimum: 1, maximum: 9007199254740991 },
      shopStatus,
      waitingFor: shopWaitingFor,
    },
  },
  StaffModerationPage: {
    type: "object",
    additionalProperties: false,
    required: ["items", "nextCursor"],
    properties: {
      items: { type: "array", maxItems: 50, items: vendorRef("StaffModerationSummary") },
      nextCursor: { anyOf: [vendorUuid, { type: "null" }] },
    },
  },
  StaffModerationItem: {
    type: "object",
    additionalProperties: false,
    required: ["product", "seller", "photos", "variants", "criteriaText", "checksVersion", "checks", "flaggedTerms", "publicationErrors", "decisions", "shopStatus", "waitingFor"],
    properties: {
      product: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "brand", "description", "slug", "categoryTitle", "optionLabel", "moderationState", "moderationNote", "publishState", "submittedAt", "moderatedAt", "moderatedBy", "lastChecks", "version"],
        properties: {
          id: vendorUuid,
          title: { type: "string" },
          brand: { type: "string" },
          description: { type: "string" },
          slug: { type: "string" },
          categoryTitle: { type: "string" },
          optionLabel: { type: ["string", "null"] },
          moderationState: vendorModeration,
          moderationNote: { type: ["string", "null"] },
          publishState: vendorPublish,
          submittedAt: { type: ["string", "null"], format: "date-time" },
          moderatedAt: { type: ["string", "null"], format: "date-time" },
          moderatedBy: { type: ["string", "null"], description: "The reviewer's display name, or \"System (trusted shop)\" for a system approval." },
          lastChecks: { anyOf: [{ type: "object", additionalProperties: { type: "boolean" } }, { type: "null" }] },
          version: { type: "integer", minimum: 1, maximum: 9007199254740991, description: "Send as expectedVersion with the decision." },
        },
      },
      seller: {
        type: "object",
        additionalProperties: false,
        required: ["sellerId", "shopName", "slug", "status", "isPaused", "trustedAutoPublish"],
        properties: {
          sellerId: vendorUuid,
          shopName: { type: "string" },
          slug: { type: ["string", "null"] },
          status: staffVendorStatus,
          isPaused: { type: "boolean" },
          trustedAutoPublish: { type: "boolean" },
        },
      },
      photos: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "url", "alt", "reviewState"],
          properties: { id: vendorUuid, url: { type: "string", format: "uri" }, alt: { type: "string" }, reviewState: { type: "string", enum: ["PENDING", "APPROVED"] } },
        },
      },
      variants: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "name", "sku", "priceRwf", "available"],
          properties: {
            id: vendorUuid,
            name: { type: "string" },
            sku: { type: "string" },
            priceRwf: { type: "integer", minimum: 0, maximum: 9007199254740991 },
            available: { type: "integer", minimum: 0, maximum: 9007199254740991 },
          },
        },
      },
      criteriaText: { type: "string", description: "The Rwanda FDA criteria, spec §4.3.C verbatim (founder-owned constant FDA_CRITERIA_TEXT)." },
      checksVersion: { type: "integer", minimum: 1, description: "MODERATION_CHECKS_VERSION, stored with every decision." },
      checks: {
        type: "array",
        description: "The checks an approval needs for this product's category. The label photo check applies to every category (LABEL_PHOTO_CATEGORY_SLUGS = ALL).",
        items: { type: "object", additionalProperties: false, required: ["id", "label"], properties: { id: moderationCheckId, label: { type: "string" } } },
      },
      flaggedTerms: moderationTerms,
      publicationErrors: {
        type: "array",
        items: { type: "string" },
        description: "What would still keep the product out of the shop after an approval, such as NO_VERIFIED_STOCK or CATEGORY_UNPUBLISHED.",
      },
      decisions: { type: "array", items: moderationDecision, description: "The decisions this product can take now; none for an archived product." },
      shopStatus,
      waitingFor: shopWaitingFor,
    },
  },
  StaffModerationDecisionInput: {
    type: "object",
    additionalProperties: false,
    required: ["expectedVersion", "decision", "checks"],
    properties: {
      expectedVersion: { type: "integer", minimum: 1, maximum: 9007199254740991 },
      decision: moderationDecision,
      checks: {
        type: "object",
        additionalProperties: false,
        description: "One answer per check on the reviewer's screen; an unknown check is 422. APPROVE needs every required check true (422 with a field error per missing check).",
        properties: Object.fromEntries(["LABEL_PHOTO", "NO_BANNED_INGREDIENTS", "NO_MEDICAL_CLAIMS"].map((id) => [id, { type: "boolean" }])),
      },
      note: {
        ...staffVendorReason,
        minLength: 0,
        description: "Shown to the seller. Required for REJECT and SUSPEND (422 \"Tell the seller why.\"). At most 500 characters; phone numbers, long digit runs, encrypted text or storage paths are 422.",
      },
    },
  },
});
const moderationOperation = (spec) => staffVendorOperation(["ADMIN", "OPERATIONS"], spec);
const moderationNotes =
  " Needs catalog.moderate (ADMIN and OPERATIONS; 403 for other roles). Only third-party products: a BeautyBOX product, a malformed id and an unknown id are all 404.";
// CC-52 (D4): the decision's answer is the item plus whether an e-mail to the seller was queued.
schemas.StaffModerationDecisionResult = {
  ...schemas.StaffModerationItem,
  required: [...schemas.StaffModerationItem.required, "sellerNotified"],
  properties: {
    ...schemas.StaffModerationItem.properties,
    sellerNotified: {
      type: "boolean",
      description: "CC-52: true when an e-mail to the shop was queued with this decision (or with the first request, for a replay); false when the shop has no address to send it to.",
    },
  },
};
contract.paths["/staff/moderation"] = {
  get: moderationOperation({
    operationId: "listModerationQueue",
    summary: "CC-52: third-party products in one review state",
    description: "state defaults to PENDING_REVIEW, ordered by the one waiting longest first. APPROVED (R17) lists approved products with their shopStatus so staff can pause one after a complaint; APPROVED, REJECTED and SUSPENDED are ordered by the latest decision first. Archived products are never listed. limit 1 to 50, default 25. A cursor that no longer matches the filter starts again from the first page. An unknown filter is 422." + moderationNotes,
    parameters: [
      { name: "state", in: "query", required: false, schema: moderationQueueState },
      { name: "cursor", in: "query", required: false, schema: vendorUuid },
      { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50, default: 25 } },
    ],
    response: vendorRef("StaffModerationPage"),
  }),
};
contract.paths["/staff/moderation/{productId}"] = {
  get: moderationOperation({
    operationId: "getModerationItem",
    summary: "CC-52: one third-party product for review, with the checks it needs",
    description: "Photos awaiting review are served to staff through the app's guarded /media address." + moderationNotes,
    parameters: [vendorId("productId")],
    response: vendorRef("StaffModerationItem"),
  }),
};
contract.paths["/staff/moderation/{productId}/decision"] = {
  post: moderationOperation({
    operationId: "decideModeration",
    summary: "CC-52: approve, send back or pause a third-party product",
    description:
      "Versioned (409 VERSION_CONFLICT) and idempotent; a decision the product's state does not allow is 409 ACTION_NOT_ALLOWED. APPROVE approves the photos and, when nothing else blocks publication, publishes the product right after the commit once its photos are public (DR-165); during a storage outage it waits as an approved draft and the queued batch job publishes it later. REJECT and SUSPEND take a published product out of the shop in the same write. Each decision is audited with the checks and their version, queues one paginated public-copy check for the product's photos and e-mails the shop (product approved, changes needed, or paused; the note is not in the e-mail). Returns the product as the reviewer now sees it." +
      moderationNotes,
    parameters: [vendorId("productId"), ...vendorIdempotency],
    body: vendorRef("StaffModerationDecisionInput"),
    response: vendorRef("StaffModerationDecisionResult"),
  }),
};

// Staff catalogue and promotions after M2c: the seller owns a third-party product's prices.
contract.paths["/staff/offers"].post.description +=
  " CC-52: a third-party product is 422 \"Only the seller can set this offer.\"; staff offers are for BeautyBOX products only.";
contract.paths["/staff/offers/{offerId}"].patch.description +=
  " CC-52: a seller's offer is 404 here; the seller manages it.";
contract.paths["/staff/bundles"].post.description +=
  " CC-52: every product must belong to the BeautyBOX shop (422 \"Choose products from the BeautyBOX shop only.\").";
contract.paths["/staff/bundles/{bundleId}"].patch.description +=
  " CC-52: every product must belong to the BeautyBOX shop (422 \"Choose products from the BeautyBOX shop only.\").";
contract.paths["/staff/products/{productId}/publication"].post.description +=
  " CC-52: a third-party product publishes only after Staff → Moderation approves it (publicationErrors MODERATION_REQUIRED; the database refuses it too).";
for (const [template, method] of [["/staff/products", "post"], ["/staff/products/{productId}", "put"]]) {
  const operation = contract.paths[template][method];
  operation.description = `${operation.description ? `${operation.description} ` : ""}CC-52: a photo uploaded by staff goes only on a BeautyBOX product, and a seller's photo only on that seller's own product (422 otherwise).`;
}
schemas.StaffProduct.properties.publicationErrors.description =
  "CC-52 adds MODERATION_REQUIRED: a third-party product that Staff → Moderation has not approved.";
schemas.StaffVendorSummary.properties.trustedAutoPublish.description =
  "CC-52: a Trusted shop's new products, and its edits to approved products, are approved by the system with an audit row and no e-mail. A product staff sent back still needs a staff review. Trusted means automatic publishing only.";
contract.info.version = "1.2.16";
contract.info.description +=
  "\n\nv1.2.16: CC-52 adds the seller catalogue (GET and POST /vendor/products, GET and PUT /vendor/products/drafts, GET and PATCH /vendor/products/{productId}, POST /vendor/products/{productId}/stock), the PRODUCT_PHOTO upload purpose, seller offers and bundles (POST /vendor/promotions/offers and /bundles and their /end routes) with the PREVIEW_REQUIRED error and the VENDOR_STEEP_DISCOUNT step-up action, and Staff → Moderation (GET /staff/moderation, GET /staff/moderation/{productId}, POST /staff/moderation/{productId}/decision).";

// CC-53 (part 1, Phase 2 M3a Task 6, DR-171): split shop Trusted settings into two ADMIN-only
// controls — "Products approved without review" (trustedAutoPublish) and "Faster payout"
// (fastPayoutEnabled) — return the advisory Trusted eligibility guide and negativeBalanceSince on
// StaffVendorDetail, and allow moderation SUSPEND to record a Rwanda FDA reason that removes
// auto-approval in the same transaction.
schemas.StaffVendorCommercialInput.properties.fastPayoutEnabled = {
  type: "boolean",
  description: "CC-53: Faster payout (48 hours after delivery). ADMIN only; audited as SELLER_FAST_PAYOUT_CHANGED when changed.",
};
schemas.StaffVendorCommercialInput.anyOf.push({ required: ["fastPayoutEnabled"] });
schemas.StaffVendorCommercialInput.description =
  "At least one of commissionBpsOverride, trustedAutoPublish and fastPayoutEnabled must be present (422 otherwise). A left-out field keeps its value; a null commissionBpsOverride returns to the platform rate.";
schemas.TrustedGuide = {
  type: "object",
  additionalProperties: false,
  required: ["daysSelling", "deliveredOrders", "returnedPercent", "pausedInLast30Days", "meetsGuide"],
  description:
    "CC-53: advisory eligibility guide for Trusted settings (60 days selling, 20 delivered orders, under 5% returned, no product paused in the last 30 days). The administrator still decides.",
  properties: {
    daysSelling: { type: "integer", minimum: 0, maximum: 9007199254740991 },
    deliveredOrders: { type: "integer", minimum: 0, maximum: 9007199254740991 },
    returnedPercent: { type: "number", minimum: 0, maximum: 100 },
    pausedInLast30Days: { type: "boolean" },
    meetsGuide: { type: "boolean" },
  },
};
schemas.StaffVendorDetail.required.push("fastPayoutEnabled", "negativeBalanceSince", "trustedGuide");
schemas.StaffVendorDetail.properties.fastPayoutEnabled = {
  type: "boolean",
  description: "CC-53: Faster payout (48 hours after delivery), independent of trustedAutoPublish.",
};
schemas.StaffVendorDetail.properties.negativeBalanceSince = {
  type: ["string", "null"],
  format: "date-time",
  description: "CC-53: when the shop's ledger balance fell below zero, or null while at or above zero.",
};
schemas.StaffVendorDetail.properties.trustedGuide = vendorRef("TrustedGuide");
schemas.StaffModerationDecisionInput.properties.fdaConcern = {
  type: "boolean",
  description:
    "CC-53: required for SUSPEND (422 if omitted) and refused on APPROVE or REJECT (422). True when the pause is for a Rwanda FDA reason; clears the shop's trustedAutoPublish in the same transaction (audited as SELLER_AUTO_APPROVAL_REMOVED) while leaving fastPayoutEnabled unchanged.",
};
schemas.StaffModerationDecisionInput.allOf = [
  {
    if: { properties: { decision: { const: "SUSPEND" } }, required: ["decision"] },
    then: { required: ["fdaConcern"] },
    else: { not: { required: ["fdaConcern"] } },
  },
];
contract.info.version = "1.2.17";
contract.info.description +=
  "\n\nv1.2.17: CC-53 (part 1) splits shop Trusted status into products approved without review (trustedAutoPublish) and faster payout (fastPayoutEnabled), adds negativeBalanceSince and trustedGuide to StaffVendorDetail, and adds fdaConcern to moderation SUSPEND decisions so a Rwanda FDA pause removes auto-approval.";

// CC-53 (part 2, Phase 2 M3a Task 10, DR-172): Staff → Orders → Record a return. The version stays
// 1.2.17 (part 1 already raised it).
const returnReasonEnum = { type: "string", enum: ["CHANGE_OF_MIND", "FAULTY", "DAMAGED", "WRONG_ITEM", "EXPIRED"] };
const returnDispositionEnum = { type: "string", enum: ["RESTOCK", "RETURN_TO_SELLER", "WRITE_OFF"] };
const returnRwf = { type: "integer", minimum: 0, maximum: 9007199254740991 };
Object.assign(schemas, {
  ReturnLineInput: {
    type: "object",
    additionalProperties: false,
    required: ["orderLineId", "quantity"],
    properties: {
      orderLineId: { type: "string", format: "uuid" },
      quantity: { type: "integer", minimum: 1, maximum: 9007199254740991 },
    },
  },
  RecordReturnInput: {
    type: "object",
    additionalProperties: false,
    required: ["lines", "reason", "sealed", "disposition", "collectionFeeRwf", "note"],
    properties: {
      lines: { type: "array", minItems: 1, maxItems: 100, items: vendorRef("ReturnLineInput"), description: "Each order line once. Units are taken from the highest unit number down, cumulatively across returns." },
      reason: { ...returnReasonEnum, description: "CHANGE_OF_MIND is accepted only for an item that is unopened and sealed (sealed must be true). The other reasons accept an opened item." },
      sealed: { type: "boolean", description: "Staff attest that the returned item is unopened and sealed." },
      disposition: { ...returnDispositionEnum, description: "RESTOCK puts BeautyBOX's own goods back into the lots they were shipped from; RETURN_TO_SELLER is for a shop's goods; WRITE_OFF is allowed for both. A third-party return never changes stock." },
      collectionFeeRwf: { type: "integer", minimum: 0, maximum: 9007199254740991, description: "The rider's collection fee, at most the order's delivery fee as charged (deliveryRwf, not effectiveDeliveryRwf). Staff screens pre-fill the effective delivery fee (founder decision, 21 December 2026) and may lower it to 0; the API does not default it. The shopper pays it for a change of mind (deducted from the refund); otherwise the shop pays it, and BeautyBOX for its own products." },
      note: { type: "string", minLength: 1, maxLength: 500, description: "Trimmed; about the returned items. Recorded in the audit trail." },
      outsideWindowReason: { type: "string", minLength: 1, maxLength: 500, description: "ADMIN only (403 for other roles): why a return after the 7-day window is accepted. Stored only when the return really is outside the window." },
      dryRun: { type: "boolean", description: "True computes and validates the return, including every database check, and rolls everything back: nothing is written, not even the idempotency record or the audit. Answers 200 with id null and dryRun true." },
    },
  },
  ReturnLineView: {
    type: "object",
    additionalProperties: false,
    required: ["orderLineId", "vendorOrderId", "quantity", "firstUnit", "lastUnit", "netRwf", "commissionRwf"],
    properties: {
      orderLineId: { type: "string", format: "uuid" },
      vendorOrderId: { type: "string", format: "uuid" },
      quantity: { type: "integer", minimum: 1 },
      firstUnit: { type: "integer", minimum: 1 },
      lastUnit: { type: "integer", minimum: 1 },
      netRwf: { ...returnRwf, description: "What the returned units paid, bundle saving included." },
      commissionRwf: { ...returnRwf, description: "The returned units' share of the slice's commission." },
    },
  },
  SellerChargeView: {
    type: "object",
    additionalProperties: false,
    required: ["vendorOrderId", "sellerId", "clawbackRwf", "collectionFeeRwf", "deliveryRefundRwf"],
    description: "What one shop is charged for the return, as positive amounts (the seller ledger holds them as debits).",
    properties: {
      vendorOrderId: { type: "string", format: "uuid" },
      sellerId: { type: "string", format: "uuid" },
      clawbackRwf: returnRwf,
      collectionFeeRwf: returnRwf,
      deliveryRefundRwf: returnRwf,
    },
  },
  ReturnView: {
    type: "object",
    additionalProperties: false,
    required: ["id", "dryRun", "orderId", "receiptId", "reason", "sealed", "disposition", "currency", "netRwf", "collectionFeeRwf", "deliveryRefundRwf", "refundRwf", "shortfallRwf", "outsideWindowReason", "caseId", "refundId", "lines", "sellerCharges", "createdAt"],
    properties: {
      id: { type: ["string", "null"], format: "uuid", description: "Null for a dry run, which records nothing." },
      dryRun: { type: "boolean" },
      orderId: { type: "string", format: "uuid" },
      receiptId: { type: "string", format: "uuid" },
      reason: returnReasonEnum,
      sealed: { type: "boolean" },
      disposition: returnDispositionEnum,
      currency: { type: "string", enum: ["RWF"] },
      netRwf: { ...returnRwf, description: "What the returned units paid." },
      collectionFeeRwf: returnRwf,
      deliveryRefundRwf: { ...returnRwf, description: "The delivery fee refunded: on the order's first return that is not a change of mind, once per order." },
      refundRwf: { ...returnRwf, description: "The full amount owed to the customer: net, less the collection fee for a change of mind (never below 0), plus the delivery fee refunded." },
      shortfallRwf: { ...returnRwf, description: "The part of refundRwf that BeautyBOX pays the customer directly, outside pawaPay, because an earlier goodwill refund used the payment's refund headroom. The pawaPay refund is refundRwf minus shortfallRwf." },
      outsideWindowReason: { type: ["string", "null"] },
      caseId: { type: ["string", "null"], format: "uuid", description: "The refund case; null when the return refunds 0, and for a dry run." },
      refundId: { type: ["string", "null"], format: "uuid", description: "The REQUESTED pawaPay refund; null when the return refunds 0, when the shortfall is the whole amount, and for a dry run." },
      lines: { type: "array", items: vendorRef("ReturnLineView") },
      sellerCharges: { type: "array", items: vendorRef("SellerChargeView") },
      createdAt: { type: ["string", "null"], format: "date-time" },
    },
  },
  ReturnableLine: {
    type: "object",
    additionalProperties: false,
    required: ["orderLineId", "title", "sku", "attributes", "quantity", "unitPriceRwf", "lineTotalRwf", "sellerType", "returnedQuantity", "returnableQuantity"],
    properties: {
      orderLineId: { type: "string", format: "uuid" },
      title: { type: "string" },
      sku: { type: "string" },
      attributes: { type: "object", additionalProperties: { type: "string" } },
      quantity: { type: "integer", minimum: 1 },
      unitPriceRwf: returnRwf,
      lineTotalRwf: returnRwf,
      sellerType: { type: "string", enum: ["FIRST_PARTY", "THIRD_PARTY"] },
      returnedQuantity: { type: "integer", minimum: 0 },
      returnableQuantity: { type: "integer", minimum: 0, description: "0 for a line whose shop's slice was cancelled before delivery." },
    },
  },
  RecordedReturn: {
    type: "object",
    additionalProperties: false,
    required: ["id", "createdAt", "reason", "disposition", "sealed", "netRwf", "collectionFeeRwf", "deliveryRefundRwf", "refundRwf", "shortfallRwf", "outsideWindowReason", "lines"],
    properties: {
      id: { type: "string", format: "uuid" },
      createdAt: { type: "string", format: "date-time" },
      reason: returnReasonEnum,
      disposition: returnDispositionEnum,
      sealed: { type: "boolean" },
      netRwf: returnRwf,
      collectionFeeRwf: returnRwf,
      deliveryRefundRwf: returnRwf,
      refundRwf: returnRwf,
      shortfallRwf: { ...returnRwf, description: "The part of refundRwf that BeautyBOX pays the customer directly, outside pawaPay. The pawaPay refund is refundRwf minus shortfallRwf." },
      outsideWindowReason: { type: ["string", "null"] },
      lines: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["orderLineId", "quantity"],
          properties: { orderLineId: { type: "string", format: "uuid" }, quantity: { type: "integer", minimum: 1 } },
        },
      },
    },
  },
  OrderReturns: {
    type: "object",
    additionalProperties: false,
    required: ["orderId", "state", "currency", "deliveredConfirmedAt", "windowHours", "withinWindow", "deliveryRwf", "effectiveDeliveryRwf", "canRecord", "lines", "returns", "openRequests"],
    properties: {
      orderId: { type: "string", format: "uuid" },
      state: { type: "string" },
      currency: { type: "string", enum: ["RWF"] },
      deliveredConfirmedAt: { type: ["string", "null"], format: "date-time", description: "The time that starts the return window: the server-confirmed delivery time, or, for an order delivered before 15 December 2026 that has none, the recorded delivery time (ruling R19). null when neither exists." },
      windowHours: { type: "integer", description: "168: seven days." },
      withinWindow: { type: "boolean" },
      deliveryRwf: { ...returnRwf, description: "The order's delivery fee: the most a collection fee can be." },
      effectiveDeliveryRwf: { ...returnRwf, description: "What the shopper paid for delivery after any slice cancellation. Staff screens pre-fill the collection fee with it." },
      canRecord: { type: "boolean", description: "True when the order is delivered and this staff role may record a return that answers no return request now: fulfillment.write and refunds.request, and after the window an ADMIN." },
      lines: { type: "array", items: vendorRef("ReturnableLine") },
      returns: { type: "array", items: vendorRef("RecordedReturn"), description: "Oldest first." },
      openRequests: {
        type: "array",
        description: "The shopper's open return requests (DR-203), oldest first, without what the shopper or BeautyBOX wrote. Their units are not in returnableQuantity.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "state", "reason", "sealed", "createdAt", "canRecord", "maxCollectionFeeRwf", "lines"],
          properties: {
            id: { type: "string", format: "uuid" },
            state: { type: "string", enum: ["REQUESTED", "APPROVED"] },
            reason: returnReasonEnum,
            sealed: { type: "boolean" },
            createdAt: { type: "string", format: "date-time" },
            canRecord: { type: "boolean", description: "True when this staff role may record a return for the request now, whatever the window. False when it waits for nothing any more." },
            maxCollectionFeeRwf: { ...returnRwf, description: "For a change of mind: what is left of the request's one collection fee." },
            lines: {
              type: "array",
              description: "The units still to be recorded for the request.",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["orderLineId", "title", "sku", "attributes", "quantity", "sellerType"],
                properties: {
                  orderLineId: { type: "string", format: "uuid" },
                  title: { type: "string" },
                  sku: { type: "string" },
                  attributes: { type: "object", additionalProperties: { type: "string" } },
                  quantity: { type: "integer", minimum: 1 },
                  sellerType: { type: "string", enum: ["FIRST_PARTY", "THIRD_PARTY"] },
                },
              },
            },
          },
        },
      },
    },
  },
});
const orderReturnNotes =
  " Needs orders.read to read; recording needs fulfillment.write and refunds.request (ADMIN and OPERATIONS; 403 for SUPPORT and FINANCE). An unknown or malformed order id is 404.";
contract.paths["/staff/orders/{orderId}/returns"] = {
  get: staffVendorOperation(["ADMIN", "OPERATIONS", "FINANCE", "SUPPORT"], {
    operationId: "listOrderReturns",
    summary: "CC-53: the units still returnable on an order and the returns already recorded",
    description: "Feeds the Record a return dialog: units per line that can still be returned, the delivery fee that pre-fills the collection fee, whether the 7-day window is open and whether this person may record a return now." + orderReturnNotes,
    parameters: [vendorId("orderId")],
    response: vendorRef("OrderReturns"),
  }),
  post: staffVendorOperation(["ADMIN", "OPERATIONS"], {
    operationId: "recordOrderReturn",
    summary: "CC-53: record a customer return under the approved policy (DR-172)",
    description:
      "Requires an Idempotency-Key; a replay returns the first return (409 IDEMPOTENCY_CONFLICT for the same key with a different body). One transaction: the returned units, the RETURN refund obligation and a REQUESTED refund for the part pawaPay can pay (Finance approves it in Staff → Finance), a platform shortfall when goodwill used the payment's headroom, the shops' seller-ledger clawbacks, collection fee and delivery share, the stock disposition and the audit. Only a DELIVERED order, within 7 days of the server-confirmed delivery, or of the recorded delivery for an order delivered before 15 December 2026 (an ADMIN may accept one later, with outsideWindowReason), and a change of mind only for a sealed item (403 FORBIDDEN, 409 ACTION_NOT_ALLOWED or 422 otherwise). Unknown fields are 422. With dryRun true the answer is 200 and nothing is written." + orderReturnNotes,
    parameters: [vendorId("orderId"), ...vendorIdempotency],
    body: vendorRef("RecordReturnInput"),
    status: "201",
    responseDescription: "Return recorded (200 for a dry run).",
    response: vendorRef("ReturnView"),
  }),
};
contract.paths["/staff/orders/{orderId}/returns"].post.responses["200"] = {
  description: "A dry run: the return as it would be recorded (id null, dryRun true). Nothing was written.",
  content: vendorJson(vendorRef("ReturnView")),
};
contract.info.description +=
  " CC-53 (part 2) adds Staff → Orders → Record a return: GET and POST /staff/orders/{orderId}/returns (listOrderReturns, recordOrderReturn) with a dry run that previews the refund, including the part BeautyBOX pays directly when earlier goodwill used the payment's refund headroom (shortfallRwf).";

// CC-54 (Phase 2 M3b-1 Task 8, DR-184 to DR-187): the marketplace engine over HTTP. A shop's own
// orders (accept, ready, the rider's pickup code, cancel), the shopper's choice after a part
// cancellation, the Finance payout queue, refund amount mismatches, payout destination checks, shop
// visibility, and Operations' pickup override, split trips, hub hold, complaint payout pause and
// suspended-slice cancel. Trip commands may name their rider trip (fulfillmentId), and a payout
// refusal says which rule refused it (Error.payoutCode).
const m3bInt = (minimum) => ({ type: "integer", minimum, maximum: 9007199254740991 });
const m3bRwf = m3bInt(0);
const m3bVersion = m3bInt(1);
const m3bTime = { type: "string", format: "date-time" };
const m3bNullable = (schema) => ({ anyOf: [schema, { type: "null" }] });
const m3bUuid = { type: "string", format: "uuid" };
const m3bReason = { type: "string", minLength: 1, maxLength: 500, description: "Trimmed; recorded in the audit trail." };
const m3bObject = (required, properties, description) => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
  ...(description ? { description } : {}),
});
const m3bLimit = { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50 } };
const m3bCursor = { name: "cursor", in: "query", required: false, schema: m3bUuid };
const vendorOrderStateEnum = {
  type: "string",
  enum: ["PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "CANCELLED_BEFORE_PICKUP", "ON_HOLD"],
  description: "Where the shop's part of the order stands. An unpaid order is never shown to the shop.",
};
const stopStateEnum = { type: "string", enum: ["PENDING_PACK", "READY_FOR_PICKUP", "COLLECTED", "CANCELLED"] };
const orderStateEnum = { type: "string", enum: ["AWAITING_PAYMENT", "PAID", "PREPARING", "ON_HOLD", "DISPATCHED", "DELIVERED", "CANCELLED"] };
const payoutStateEnum = { type: "string", enum: ["DRAFT", "PROCESSING", "PAID", "NEEDS_REVIEW", "FAILED", "CANCELLED"] };
const payoutCodes = [
  "PAYOUT_OUTSTANDING", "PAYOUT_ON_HOLD", "PAYOUT_DESTINATION_MISSING", "PAYOUT_COOLDOWN", "PAYOUT_DESTINATION_UNVERIFIED",
  "PAYOUT_BELOW_MINIMUM", "PAYOUT_OVER_BALANCE", "PAYOUT_NOT_DRAFT", "PAYOUT_SAME_APPROVER", "PAYOUT_SOLO_ADMIN_ONLY",
  "PAYOUT_SOLO_NOTE_REQUIRED", "PAYOUT_TRANSITION_NOT_ALLOWED", "PAYOUT_REFERENCE_REQUIRED",
];

schemas.Error.properties.payoutCode = {
  type: "string",
  enum: payoutCodes,
  description:
    "CC-54: present only when a payout command was refused; every other error is unchanged. It says which rule refused the payout, next to the usual code: PAYOUT_SOLO_ADMIN_ONLY comes with FORBIDDEN (403), PAYOUT_SOLO_NOTE_REQUIRED and PAYOUT_REFERENCE_REQUIRED with VALIDATION_ERROR (422), and the rest with ACTION_NOT_ALLOWED (409).",
};

// Trip commands may name the rider trip they act on (an order has more than one after a split).
for (const action of ["ASSIGN_RIDER", "HAND_OVER", "CONFIRM_DELIVERY", "RECORD_FAILED_ATTEMPT"]) {
  const variant = schemas.OrderCommand.oneOf.find((candidate) => candidate.properties.action.enum.includes(action));
  if (!variant) throw new Error(`OrderCommand ${action} is missing from the contract`);
  variant.properties.fulfillmentId = {
    ...m3bUuid,
    description:
      "CC-54: the rider trip this command acts on (from the dispatch brief). Optional: left out, it is the order's first trip, as before. A trip that is not this order's is 404.",
  };
}

const vendorOrderSummaryProperties = {
  vendorOrderId: m3bUuid,
  reference: { type: "string", description: "The shop's own order reference, such as BB-7K3M-9QXP-R1-2." },
  state: vendorOrderStateEnum,
  subtotalRwf: { ...m3bRwf, description: "The shop's own items only." },
  commissionRwf: m3bNullable(m3bRwf),
  vendorNetRwf: { ...m3bNullable(m3bRwf), description: "subtotalRwf less the commission: what the shop earns when the order is delivered." },
  lineCount: m3bInt(1),
  slaDeadlineAt: { ...m3bNullable(m3bTime), description: "When the shop must have accepted by." },
  acceptedAt: m3bNullable(m3bTime),
  readyForPickupAt: m3bNullable(m3bTime),
  pickedUpAt: m3bNullable(m3bTime),
  deliveredConfirmedAt: m3bNullable(m3bTime),
  cancelledAt: m3bNullable(m3bTime),
  createdAt: m3bTime,
  orderVersion: { ...m3bVersion, description: "Send it back as expectedOrderVersion with the shop's next command." },
};
const vendorOrderSummaryRequired = Object.keys(vendorOrderSummaryProperties);
const cancelledSliceProperties = {
  vendorOrderId: m3bUuid,
  state: { type: "string", description: "The slice's state after the cancel." },
  deliveryDropRwf: { ...m3bRwf, description: "How much the order's delivery fee fell." },
  obligationRwf: { ...m3bRwf, description: "The refund owed to the shopper for this slice." },
  orderCancelled: { type: "boolean", description: "True when this was the order's last slice, so the order was cancelled too." },
  needsShopperChoice: { type: "boolean", description: "True when the cancel was large enough to ask the shopper whether to deliver the rest." },
};
const cancelledSliceRequired = Object.keys(cancelledSliceProperties);
const vendorOrderZeroLeak =
  " The shop comes from the session. The answer holds the shop's own part of the order only: never the shopper's order total, products total or delivery fee, another shop's items, the recipient's name, phone, e-mail, landmark, instructions or map point, or a pickup code.";
const vendorOrderNotFound = " Another shop's order, an order that is not paid yet and an unknown or malformed id are all 404, exactly alike.";
const vendorOrderCommandNotes =
  " Requires an Idempotency-Key; a replay returns the order as it stands. Needs an approved shop and an active member (403 FORBIDDEN otherwise); an expectedOrderVersion that is out of date is 409 VERSION_CONFLICT, and a step the order is not ready for is 409 ACTION_NOT_ALLOWED. An unknown field is 422." +
  vendorOrderNotFound;

Object.assign(schemas, {
  VendorOrderSummary: m3bObject(vendorOrderSummaryRequired, vendorOrderSummaryProperties),
  VendorOrderPage: m3bObject(["items", "nextCursor"], {
    items: { type: "array", items: vendorRef("VendorOrderSummary") },
    nextCursor: m3bNullable(m3bUuid),
  }),
  VendorOrderLine: m3bObject(["title", "sku", "attributes", "quantity", "unitPriceRwf", "lineTotalRwf"], {
    title: { type: "string" },
    sku: { type: "string" },
    attributes: { type: "object", additionalProperties: { type: "string" } },
    quantity: m3bInt(1),
    unitPriceRwf: m3bRwf,
    lineTotalRwf: { ...m3bRwf, description: "Unit price times quantity, less any bundle saving." },
  }),
  VendorOrderStop: m3bObject(
    ["state", "sequence", "pickupCodeAttempts", "pickupCodeLocked"],
    {
      state: stopStateEnum,
      sequence: { ...m3bInt(1), description: "The pickup's place on the rider's trip." },
      pickupCodeAttempts: { ...m3bInt(0), description: "Wrong codes typed so far." },
      pickupCodeLocked: { type: "boolean", description: "True after too many wrong codes: only Operations can confirm this pickup now." },
    },
    "The rider's pickup at the shop. The pickup code is never returned, in any form: the rider reads it out and the shop types it.",
  ),
  VendorOrderDetail: m3bObject([...vendorOrderSummaryRequired, "commissionBps", "cancellationReason", "lines", "stop"], {
    ...vendorOrderSummaryProperties,
    commissionBps: m3bNullable({ type: "integer", minimum: 0, maximum: 10000 }),
    cancellationReason: m3bNullable({ type: "string" }),
    lines: { type: "array", items: vendorRef("VendorOrderLine"), description: "The shop's own items only." },
    stop: { ...m3bNullable(vendorRef("VendorOrderStop")), description: "null until a rider trip is planned." },
  }),
  VendorOrderActionResult: m3bObject(
    ["vendorOrderId", "state", "stopState", "orderVersion"],
    {
      vendorOrderId: m3bUuid,
      state: { type: "string", enum: vendorOrderStateEnum.enum },
      stopState: m3bNullable(stopStateEnum),
      orderVersion: m3bVersion,
    },
    "Where the shop's own part of the order stands after its command.",
  ),
  VendorOrderStepInput: m3bObject(["expectedOrderVersion"], { expectedSellerId: vendorExpectedSeller, expectedOrderVersion: m3bVersion }),
  VendorPickupCodeInput: m3bObject(["code"], {
    expectedSellerId: vendorExpectedSeller,
    code: { type: "string", pattern: "^\\d{4}$", description: "The four digits the rider reads out. Never logged or stored as typed." },
  }),
  VendorOrderCancelInput: m3bObject(["expectedOrderVersion", "reason"], {
    expectedSellerId: vendorExpectedSeller,
    expectedOrderVersion: m3bVersion,
    reason: m3bReason,
  }),

  ShopperChoiceInput: m3bObject(["expectedVersion", "choice"], {
    expectedVersion: m3bVersion,
    choice: { type: "string", enum: ["DELIVER_REMAINING", "CANCEL_REST"] },
    reason: { type: "string", maxLength: 500 },
  }),
  CancelledSlice: m3bObject(cancelledSliceRequired, cancelledSliceProperties),
  ShopperChoiceResult: m3bObject(["state", "shopperChoiceState", "orderCancelled", "cancelled"], {
    state: orderStateEnum,
    shopperChoiceState: { type: "string", enum: ["PENDING", "DELIVER_REMAINING", "CANCEL_REST", "AUTO_CANCELLED"] },
    orderCancelled: { type: "boolean" },
    cancelled: { type: "array", items: vendorRef("CancelledSlice"), description: "The slices CANCEL_REST cancelled; empty for DELIVER_REMAINING." },
  }),

  StaffPayout: m3bObject(
    ["id", "sellerId", "state", "adapter", "amountRwf", "destinationVersion", "destinationMasked", "createdByStaffId", "approvedByStaffId", "soloApprovalNote", "approvedAt", "providerReference", "failureNote", "resolvedAt", "version", "createdAt"],
    {
      id: m3bUuid,
      sellerId: m3bUuid,
      sellerName: { type: "string", description: "The shop's name. Only in the list." },
      state: payoutStateEnum,
      adapter: { type: "string", enum: ["MANUAL_FINANCE", "PAWAPAY_PAYOUT"] },
      amountRwf: m3bInt(1),
      destinationVersion: m3bInt(0),
      destinationMasked: { type: "string", description: "The destination as it was masked when the payout was reserved. The full destination is never returned." },
      createdByStaffId: m3bUuid,
      approvedByStaffId: m3bNullable(m3bUuid),
      soloApprovalNote: m3bNullable({ type: "string" }),
      approvedAt: m3bNullable(m3bTime),
      providerReference: m3bNullable({ type: "string" }),
      failureNote: m3bNullable({ type: "string" }),
      resolvedAt: m3bNullable(m3bTime),
      version: m3bVersion,
      createdAt: m3bTime,
    },
  ),
  StaffPayoutPage: m3bObject(["items", "nextCursor"], {
    items: { type: "array", items: vendorRef("StaffPayout") },
    nextCursor: m3bNullable(m3bUuid),
  }),
  PayoutReserveInput: m3bObject(["sellerId"], {
    sellerId: m3bUuid,
    amountRwf: { ...m3bInt(1), description: "Left out, the shop's whole matured balance is reserved." },
  }),
  PayoutApproveInput: m3bObject(["expectedVersion"], {
    expectedVersion: m3bVersion,
    soloApprovalNote: { ...staffVendorReason, description: "Only for an administrator approving their own payout when nobody else can (PAYOUT_SOLO_NOTE_REQUIRED without it). " + staffVendorReason.description },
  }),
  PayoutResolveInput: m3bObject(["expectedVersion", "outcome", "note"], {
    expectedVersion: m3bVersion,
    outcome: {
      type: "string",
      enum: ["PAID", "FAILED", "NEEDS_REVIEW", "CANCELLED"],
      description: "PAID and FAILED from PROCESSING or NEEDS_REVIEW; NEEDS_REVIEW from PROCESSING; CANCELLED from DRAFT. FAILED and CANCELLED put the money back on the shop's balance, once.",
    },
    providerReference: { type: "string", maxLength: 120, description: "The transfer reference. Required for PAID (PAYOUT_REFERENCE_REQUIRED without it)." },
    note: { ...staffVendorReason, description: "What happened. " + staffVendorReason.description },
  }),
  RefundMismatchInput: m3bObject(["expectedVersion", "resolution", "reference", "reason"], {
    expectedVersion: m3bVersion,
    resolution: {
      type: "string",
      enum: ["ACCEPT_PROVIDER_AMOUNT", "RECORD_EXTRA_SHORTFALL", "MARK_UNDER_REVIEW_COMPLETE"],
      description:
        "ACCEPT_PROVIDER_AMOUNT records the refund at the amount the provider paid. RECORD_EXTRA_SHORTFALL keeps the approved amount and records the unpaid difference as owed by BeautyBOX directly, until its payment is recorded (recordDirectRefund). MARK_UNDER_REVIEW_COMPLETE closes the review at the confirmed amount.",
    },
    resolvedAmountRwf: { ...m3bRwf, description: "The amount Finance confirmed was paid. Needed when the provider reported none; when it reported one, a different amount is 422." },
    reference: { type: "string", minLength: 1, maxLength: 120, description: "Where Finance checked it, such as a statement line. A phone number is 422." },
    reason: staffVendorReason,
  }),
  PayoutDestinationVerifyInput: m3bObject(["expectedVersion", "expectedDestinationVersion", "reason"], {
    expectedVersion: { ...m3bVersion, description: "The shop's version." },
    expectedDestinationVersion: { ...m3bInt(0), description: "The destination version Finance checked; 409 VERSION_CONFLICT if the shop changed it since." },
    reason: staffVendorReason,
  }),
  PayoutDestinationVerified: m3bObject(["verifiedAt", "destinationVersion"], { verifiedAt: m3bTime, destinationVersion: m3bInt(0) }),
  SellerVisibilityInput: m3bObject(["expectedVersion", "visible", "reason"], { expectedVersion: m3bVersion, visible: { type: "boolean" }, reason: staffVendorReason }),
  SellerVisibility: m3bObject(["sellerId", "version", "visibleToShoppers"], { sellerId: m3bUuid, version: m3bVersion, visibleToShoppers: { type: "boolean" } }),

  StopOverrideInput: m3bObject(["vendorOrderId", "expectedOrderVersion", "reason"], { vendorOrderId: m3bUuid, expectedOrderVersion: m3bVersion, reason: m3bReason }),
  VendorOrderStepResult: m3bObject(["orderId", "orderVersion", "vendorOrderId", "state", "stopId", "stopState"], {
    orderId: m3bUuid,
    orderVersion: m3bVersion,
    vendorOrderId: m3bUuid,
    state: { type: "string", description: "The slice's state after the step." },
    stopId: m3bNullable(m3bUuid),
    stopState: m3bNullable(stopStateEnum),
  }),
  SplitTripInput: m3bObject(["expectedOrderVersion", "vendorOrderIds", "reason"], {
    expectedOrderVersion: m3bVersion,
    vendorOrderIds: { type: "array", minItems: 1, maxItems: 20, uniqueItems: true, items: m3bUuid, description: "The slices whose pickups move to the new trip." },
    reason: m3bReason,
  }),
  SplitTripResult: m3bObject(["orderId", "orderVersion", "fulfillmentId", "sequence", "stopIds"], {
    orderId: m3bUuid,
    orderVersion: m3bVersion,
    fulfillmentId: { ...m3bUuid, description: "The new rider trip." },
    sequence: m3bInt(1),
    stopIds: { type: "array", items: m3bUuid },
  }),
  HeldAtHubInput: m3bObject(["fulfillmentId", "held", "reason"], { fulfillmentId: m3bUuid, held: { type: "boolean" }, reason: m3bReason }),
  HeldAtHubResult: m3bObject(["orderId", "orderVersion", "fulfillmentId", "heldAtHub"], {
    orderId: m3bUuid,
    orderVersion: m3bVersion,
    fulfillmentId: m3bUuid,
    heldAtHub: { type: "boolean" },
  }),
  ComplaintHoldInput: m3bObject(["paused", "reason"], { paused: { type: "boolean" }, reason: m3bReason }),
  ComplaintHoldResult: m3bObject(["orderId", "orderVersion", "complaintPayoutHoldActive", "sellers"], {
    orderId: m3bUuid,
    orderVersion: m3bVersion,
    complaintPayoutHoldActive: { type: "boolean" },
    sellers: {
      type: "array",
      items: m3bObject(["sellerId", "payoutHoldActive"], { sellerId: m3bUuid, payoutHoldActive: { type: "boolean" } }),
      description: "Every shop on the order and whether its payouts are on hold now (a shop may be held for another reason too).",
    },
  }),
  CancelSuspendedSliceInput: m3bObject(["vendorOrderId", "expectedVersion", "reason"], { vendorOrderId: m3bUuid, expectedVersion: m3bVersion, reason: m3bReason }),
  SuspendedSliceResult: m3bObject([...cancelledSliceRequired, "orderState", "remainingVendorOrderIds"], {
    ...cancelledSliceProperties,
    orderState: orderStateEnum,
    remainingVendorOrderIds: { type: "array", items: m3bUuid, description: "The slices that still go to the shopper." },
  }),
  DispatchBriefStop: m3bObject(
    ["stopId", "sequence", "state", "vendorOrderId", "vendorOrderReference", "sellerId", "sellerType", "shopName", "pickup", "pickupCode", "pickupCodeLocked"],
    {
      stopId: m3bUuid,
      sequence: m3bInt(1),
      state: stopStateEnum,
      vendorOrderId: m3bUuid,
      vendorOrderReference: { type: "string" },
      sellerId: m3bUuid,
      sellerType: { type: "string", enum: ["FIRST_PARTY", "THIRD_PARTY"] },
      shopName: { type: "string" },
      pickup: m3bNullable(
        m3bObject(["label", "addressText", "lat", "lng", "mapUrl"], {
          label: { type: "string" },
          addressText: { type: "string" },
          lat: { type: "number" },
          lng: { type: "number" },
          mapUrl: { type: "string" },
        }),
      ),
      pickupCode: {
        ...m3bNullable(m3bObject(["spaced", "ariaLabel"], { spaced: { type: "string" }, ariaLabel: { type: "string" } })),
        description: "The code the rider reads out at the shop. Only for a pickup not collected yet and not locked; always null while the shopper's choice is open.",
      },
      pickupCodeLocked: { type: "boolean" },
    },
  ),
  DispatchBrief: m3bObject(["orderId", "orderReference", "recipient", "trips", "text"], {
    orderId: m3bUuid,
    orderReference: { type: "string" },
    recipient: {
      ...m3bNullable(
        m3bObject(["name", "phone", "landmark", "instructions", "mapUrl"], {
          name: { type: "string" },
          phone: { type: "string" },
          landmark: m3bNullable({ type: "string" }),
          instructions: m3bNullable({ type: "string" }),
          mapUrl: { type: "string" },
        }),
      ),
      description: "null for a role that may not read contact details (orders.readContact).",
    },
    trips: {
      type: "array",
      items: m3bObject(["fulfillmentId", "sequence", "state", "riderReference", "heldAtHub", "splitReason", "stops"], {
        fulfillmentId: m3bUuid,
        sequence: m3bInt(1),
        state: { type: "string", enum: ["UNASSIGNED", "ASSIGNED", "COLLECTED", "DELIVERED", "FAILED_ATTEMPT", "RETURNED"] },
        riderReference: m3bNullable({ type: "string" }),
        heldAtHub: { type: "boolean" },
        splitReason: m3bNullable({ type: "string" }),
        stops: { type: "array", items: vendorRef("DispatchBriefStop") },
      }),
    },
    text: { type: "string", description: "The brief as plain text, ready to send to the rider. It holds pickup codes: never log or store it." },
  }),
});

const vendorOrderIdParam = vendorId("vendorOrderId");
const vendorOrderCommand = (operationId, summary, description, body) => ({
  post: vendorOperation({
    operationId,
    summary,
    description: description + vendorOrderCommandNotes + vendorOrderZeroLeak,
    parameters: [vendorOrderIdParam, ...vendorIdempotency],
    body: vendorRef(body),
    response: vendorRef("VendorOrderActionResult"),
  }),
});
Object.assign(contract.paths, {
  "/vendor/orders": {
    get: vendorOperation({
      operationId: "listVendorOrders",
      summary: "CC-54: the signed-in shop's own orders, newest first",
      description:
        "Each item is the shop's own part of a shopper's order. 20 at a time unless limit says otherwise; cursor is the vendorOrderId of the last item of the previous page, and an unknown cursor or another shop's id is 404. An unknown filter is 422." +
        vendorOrderZeroLeak,
      parameters: [vendorExpectedSellerQuery, { name: "state", in: "query", required: false, schema: { type: "string", enum: vendorOrderStateEnum.enum } }, m3bCursor, m3bLimit],
      response: vendorRef("VendorOrderPage"),
    }),
  },
  "/vendor/orders/{vendorOrderId}": {
    get: vendorOperation({
      operationId: "getVendorOrder",
      summary: "CC-54: one of the shop's own orders, with its items and its pickup",
      description: "The shop's own items, what it earns, and where the rider's pickup stands." + vendorOrderNotFound + vendorOrderZeroLeak,
      parameters: [vendorOrderIdParam, vendorExpectedSellerQuery],
      response: vendorRef("VendorOrderDetail"),
    }),
  },
  "/vendor/orders/{vendorOrderId}/accept": vendorOrderCommand(
    "acceptVendorOrder",
    "CC-54: the shop accepts its paid order",
    "PAID_PENDING_ACCEPT becomes ACCEPTED.",
    "VendorOrderStepInput",
  ),
  "/vendor/orders/{vendorOrderId}/ready": vendorOrderCommand(
    "markVendorOrderReady",
    "CC-54: the shop says its order is packed and waiting for the rider",
    "ACCEPTED becomes READY_FOR_PICKUP, and so does the pickup.",
    "VendorOrderStepInput",
  ),
  "/vendor/orders/{vendorOrderId}/pickup-code": vendorOrderCommand(
    "confirmVendorOrderPickup",
    "CC-54: the shop types the rider's pickup code and hands the goods over",
    "The rider reads out four digits; the right code marks the pickup COLLECTED. A wrong code is 422 with fieldErrors on code and counts as an attempt; after too many the pickup is locked (409 ACTION_NOT_ALLOWED) and only Operations can confirm it. Refused while the shopper is choosing whether to take the rest of a part-cancelled order.",
    "VendorPickupCodeInput",
  ),
  "/vendor/orders/{vendorOrderId}/cancel": vendorOrderCommand(
    "cancelVendorOrder",
    "CC-54: the shop cancels its own order before the rider collects it",
    "The shop's items go back on sale and the shopper is owed their refund. What the cancel means for the rest of the shopper's order is not returned. On an order split over several rider trips, a shop whose own items have not been collected can still cancel after another trip has left. The shop and its member are checked again while the cancel runs: a shop suspended or paused, or a member switched off or in a two-step verification reset, meanwhile is 403 and nothing is changed.",
    "VendorOrderCancelInput",
  ),
  "/orders/{orderId}/choice": {
    post: vendorOperation({
      operationId: "respondToShopperChoice",
      summary: "CC-54: deliver the rest of a part-cancelled order, or cancel it all",
      description:
        "Open only while the order's shopperChoiceState is PENDING (409 ACTION_NOT_ALLOWED otherwise). Whoever may open the order privately may answer: the guest session that placed it, or an order session from a private tracking link (no guest session is needed then). Staff with orders.cancel (ADMIN, OPERATIONS) may answer for the shopper; a signed-in staff member without it is 403. With neither a guest session nor an order session it is 401. Another shopper's order, and an order whose access was cut off by a support reissue of its link, is 404, exactly like a missing one. DELIVER_REMAINING lets the remaining items go to the rider; CANCEL_REST cancels every remaining slice and the order, and the whole payment is owed back. Requires an Idempotency-Key; a replay returns the first answer. An unknown field is 422.",
      security: [{ GuestSession: [] }, { OrderSession: [] }, { StaffSession: [] }],
      parameters: [vendorId("orderId"), ...vendorIdempotency],
      body: vendorRef("ShopperChoiceInput"),
      response: vendorRef("ShopperChoiceResult"),
    }),
  },
});

const payoutNotes =
  " Needs payouts.execute (ADMIN and FINANCE; 403 for other roles). Requires an Idempotency-Key; a replay returns the same payout. A refusal by a payout rule carries payoutCode. An unknown field is 422 and an unknown or malformed id is 404.";
const opsNotes =
  " Requires an Idempotency-Key; a replay returns the first result. An unknown field is 422, and an unknown or malformed id, or a slice or trip that is not this order's, is 404.";
Object.assign(contract.paths, {
  "/staff/payouts": {
    get: staffVendorOperation(["ADMIN", "FINANCE"], {
      operationId: "listStaffPayouts",
      summary: "CC-54: the Finance payout queue, newest first",
      description:
        "Needs payouts.read (ADMIN and FINANCE; 403 for other roles). 25 at a time unless limit says otherwise; cursor is the id of the last payout of the previous page (404 when unknown). Filter by state or by shop. The payout destination is shown only as masked.",
      parameters: [
        { name: "state", in: "query", required: false, schema: payoutStateEnum },
        { name: "sellerId", in: "query", required: false, schema: m3bUuid },
        m3bCursor,
        m3bLimit,
      ],
      response: vendorRef("StaffPayoutPage"),
    }),
    post: staffVendorOperation(["ADMIN", "FINANCE"], {
      operationId: "reserveStaffPayout",
      summary: "CC-54: reserve a payout of a shop's matured balance",
      description:
        "Writes a DRAFT payout and its debit together. Refusals, in order: PAYOUT_OUTSTANDING, PAYOUT_ON_HOLD, PAYOUT_DESTINATION_MISSING, PAYOUT_COOLDOWN (destination changed less than 24 hours ago), PAYOUT_DESTINATION_UNVERIFIED, PAYOUT_BELOW_MINIMUM, PAYOUT_OVER_BALANCE." +
        payoutNotes,
      parameters: [...vendorIdempotency],
      body: vendorRef("PayoutReserveInput"),
      status: "201",
      responseDescription: "Payout reserved.",
      response: vendorRef("StaffPayout"),
    }),
  },
  "/staff/payouts/{payoutId}/approve": {
    post: staffVendorOperation(["ADMIN", "FINANCE"], {
      operationId: "approveStaffPayout",
      summary: "CC-54: approve a draft payout (dual control)",
      description:
        "DRAFT becomes PROCESSING. The approver must differ from the person who reserved it (PAYOUT_SAME_APPROVER) while two or more people can handle payouts; with fewer, only an administrator may approve their own (PAYOUT_SOLO_ADMIN_ONLY), with a note (PAYOUT_SOLO_NOTE_REQUIRED). Also refused with PAYOUT_NOT_DRAFT, PAYOUT_ON_HOLD and PAYOUT_DESTINATION_UNVERIFIED. An out-of-date expectedVersion is 409 VERSION_CONFLICT." +
        payoutNotes,
      parameters: [vendorId("payoutId"), ...vendorIdempotency],
      body: vendorRef("PayoutApproveInput"),
      response: vendorRef("StaffPayout"),
    }),
  },
  "/staff/payouts/{payoutId}/resolve": {
    post: staffVendorOperation(["ADMIN", "FINANCE"], {
      operationId: "resolveStaffPayout",
      summary: "CC-54: record what happened to a payout",
      description:
        "PAID needs the transfer reference (PAYOUT_REFERENCE_REQUIRED). An outcome the payout's state does not allow is PAYOUT_TRANSITION_NOT_ALLOWED. A payout already in the requested final outcome is returned as it is. An out-of-date expectedVersion is 409 VERSION_CONFLICT." +
        payoutNotes,
      parameters: [vendorId("payoutId"), ...vendorIdempotency],
      body: vendorRef("PayoutResolveInput"),
      response: vendorRef("StaffPayout"),
    }),
  },
  "/staff/refunds/{refundId}/mismatch": {
    post: staffVendorOperation(["ADMIN", "FINANCE"], {
      operationId: "resolveRefundMismatch",
      summary: "CC-54: Finance settles a refund whose paid amount differs from the amount approved",
      description:
        "Only for a SUCCEEDED refund with verificationFlag MISMATCH (409 ACTION_NOT_ALLOWED otherwise). Needs refunds.approve (ADMIN and FINANCE; 403 for other roles). Requires an Idempotency-Key; a replay returns the same refund. Audited; never moves money. An unknown field is 422 and an unknown or malformed id is 404.",
      parameters: [vendorId("refundId"), ...vendorIdempotency],
      body: vendorRef("RefundMismatchInput"),
      response: vendorRef("Refund"),
    }),
  },
  "/staff/vendors/{sellerId}/payout-destination/verify": {
    post: staffVendorOperation(["ADMIN", "FINANCE"], {
      operationId: "verifyStaffVendorPayoutDestination",
      summary: "CC-54: Finance confirms a shop's current payout destination",
      description:
        "A payout can be reserved only after Finance verified the destination the shop has now. The destination is never sent or returned. Needs payouts.execute (ADMIN and FINANCE; 403 for other roles). Requires an Idempotency-Key. A shop that is switched off or has no destination is 409 ACTION_NOT_ALLOWED; an out-of-date version is 409 VERSION_CONFLICT. An unknown field is 422 and an unknown or malformed id is 404.",
      parameters: [vendorId("sellerId"), ...vendorIdempotency],
      body: vendorRef("PayoutDestinationVerifyInput"),
      response: vendorRef("PayoutDestinationVerified"),
    }),
  },
  "/staff/vendors/{sellerId}/visibility": {
    post: staffVendorOperation(["ADMIN"], {
      operationId: "setStaffVendorVisibility",
      summary: "CC-54: show an approved shop to shoppers, or hide it",
      description:
        "Needs vendors.configureCommercial (ADMIN only; 403 for other roles). Only an APPROVED shop can be shown (409 ACTION_NOT_ALLOWED otherwise). Requires an Idempotency-Key. An out-of-date expectedVersion is 409 VERSION_CONFLICT. An unknown field is 422 and an unknown or malformed id is 404.",
      parameters: [vendorId("sellerId"), ...vendorIdempotency],
      body: vendorRef("SellerVisibilityInput"),
      response: vendorRef("SellerVisibility"),
    }),
  },
  "/staff/orders/{orderId}/stops/override": {
    post: staffVendorOperation(["ADMIN", "OPERATIONS"], {
      operationId: "overrideOrderStopPickup",
      summary: "CC-54: Operations confirms a shop's pickup without the shop's code",
      description: "For a pickup whose code is locked or cannot be typed. The reason is audited. Needs fulfillment.write (ADMIN and OPERATIONS; 403 for other roles)." + opsNotes,
      parameters: [vendorId("orderId"), ...vendorIdempotency],
      body: vendorRef("StopOverrideInput"),
      response: vendorRef("VendorOrderStepResult"),
    }),
  },
  "/staff/orders/{orderId}/dispatch-brief": {
    get: staffVendorOperation(["ADMIN", "OPERATIONS"], {
      operationId: "getOrderDispatchBrief",
      summary: "CC-54: the rider trips of an order, their pickups and the brief to send the rider",
      description:
        "Needs fulfillment.write (ADMIN and OPERATIONS; 403 for other roles), because it holds live pickup codes. Never cached. The recipient is null for a role without orders.readContact. A cancelled order is 409 ACTION_NOT_ALLOWED and an unknown or malformed id is 404.",
      parameters: [vendorId("orderId")],
      response: vendorRef("DispatchBrief"),
    }),
  },
  "/staff/orders/{orderId}/split": {
    post: staffVendorOperation(["ADMIN", "OPERATIONS"], {
      operationId: "splitOrderTrip",
      summary: "CC-54: move some shops' pickups to a new rider trip",
      description:
        "Needs fulfillment.write (ADMIN and OPERATIONS; 403 for other roles). The new trip is then assigned, handed over and delivered on its own, by naming its fulfillmentId in the order commands." +
        opsNotes,
      parameters: [vendorId("orderId"), ...vendorIdempotency],
      body: vendorRef("SplitTripInput"),
      status: "201",
      responseDescription: "Trip created.",
      response: vendorRef("SplitTripResult"),
    }),
  },
  "/staff/orders/{orderId}/held-at-hub": {
    post: staffVendorOperation(["ADMIN", "OPERATIONS"], {
      operationId: "setOrderTripHeldAtHub",
      summary: "CC-54: mark a rider trip as held at the hub, or release it",
      description: "Needs fulfillment.write (ADMIN and OPERATIONS; 403 for other roles)." + opsNotes,
      parameters: [vendorId("orderId"), ...vendorIdempotency],
      body: vendorRef("HeldAtHubInput"),
      response: vendorRef("HeldAtHubResult"),
    }),
  },
  "/staff/orders/{orderId}/complaint-hold": {
    post: staffVendorOperation(["ADMIN", "OPERATIONS", "FINANCE"], {
      operationId: "setOrderComplaintHold",
      summary: "CC-54: pause the payouts of an order's shops while a complaint is open, or release the pause",
      description:
        "Needs fulfillment.write or refunds.approve (ADMIN, OPERATIONS and FINANCE; 403 for SUPPORT). A shop stays on hold while any other reason holds it." + opsNotes,
      parameters: [vendorId("orderId"), ...vendorIdempotency],
      body: vendorRef("ComplaintHoldInput"),
      response: vendorRef("ComplaintHoldResult"),
    }),
  },
  "/staff/orders/{orderId}/cancel-suspended-slice": {
    post: staffVendorOperation(["ADMIN", "OPERATIONS"], {
      operationId: "cancelSuspendedOrderSlice",
      summary: "CC-54: cancel a suspended shop's part of an order so the rest can be delivered",
      description:
        "Needs orders.cancel (ADMIN and OPERATIONS; 403 for other roles). The shop must be a marketplace shop that is SUSPENDED now (409 ACTION_NOT_ALLOWED otherwise). The rest of the order goes on, unless the cancel is large enough to open the shopper's choice. On a split order whose other trips are all delivered, orderState is DELIVERED. The reason is stored where the shop can read it, so a phone, ID, tax or account number in it is 422. An out-of-date expectedVersion is 409 VERSION_CONFLICT." +
        opsNotes,
      parameters: [vendorId("orderId"), ...vendorIdempotency],
      body: vendorRef("CancelSuspendedSliceInput"),
      response: vendorRef("SuspendedSliceResult"),
    }),
  },
});
contract.info.version = "1.2.18";
contract.info.description +=
  "\n\nv1.2.18: CC-54 adds the marketplace engine routes: a shop's own orders (GET /vendor/orders, GET /vendor/orders/{vendorOrderId}, and POST accept, ready, pickup-code and cancel), the shopper's choice after a part cancellation (POST /orders/{orderId}/choice), the Finance payout queue (GET and POST /staff/payouts, POST approve and resolve), POST /staff/refunds/{refundId}/mismatch, POST /staff/vendors/{sellerId}/payout-destination/verify and /visibility, and for Operations POST /staff/orders/{orderId}/stops/override, /split, /held-at-hub, /complaint-hold and /cancel-suspended-slice with GET /staff/orders/{orderId}/dispatch-brief. OrderCommand trip commands take an optional fulfillmentId, and Error may carry payoutCode.";

// CC-55 (Phase 2 M3b-2 Task 1): what the marketplace pages read. Public shop pages (GET /shops,
// GET /shops/{slug}) and the shop filter on the catalog; who sells a product and a cart line; the
// cart's marketplace summary and POST /cart/save-shop; the checkout's delivery legs and delivery
// window; the shopper's and Staff's view of an order's shops and rider trips; three more fields on
// a shop's Staff page; and the shop's own money (GET /vendor/money). Everything is additive.
const m3b2Signed = { type: "integer", minimum: -9007199254740991, maximum: 9007199254740991 };
const m3b2Text = (description) => ({ type: "string", ...(description ? { description } : {}) });
const m3b2ShopSlug = { type: "string", minLength: 1, maxLength: 120 };
const m3b2OpenState = {
  openNow: { type: "boolean", description: "Whether the shop's dispatch point is open now, in Kigali time. BeautyBOX's own shop is always open." },
  nextOpenLabel: m3bNullable(m3b2Text("While the shop is closed, when it opens next, such as \"Opens tomorrow at 08:00\"; null while it is open.")),
};
const m3b2ParcelClass = { type: "string", enum: ["STANDARD", "BULKY", "SPECIAL_HANDLING"] };
Object.assign(schemas, {
  PublicShop: m3bObject(
    ["slug", "name", "isFirstParty", "neighborhood", "bio", "logoUrl", "bannerUrl", "ratingCount", "ratingAverage", "productCount", "openNow", "nextOpenLabel", "hours"],
    {
      slug: m3b2ShopSlug,
      name: m3b2Text(),
      isFirstParty: { type: "boolean", description: "True for BeautyBOX's own shop." },
      neighborhood: m3bNullable(m3b2Text()),
      bio: m3bNullable(m3b2Text()),
      logoUrl: m3bNullable(m3b2Text("Null until the shop's branding has a reviewed public copy.")),
      bannerUrl: m3bNullable(m3b2Text("Null until the shop's branding has a reviewed public copy.")),
      ratingCount: m3bInt(0),
      ratingAverage: m3bNullable({ type: "number", minimum: 1, maximum: 5, description: "One decimal place; null until the shop has a rating." }),
      productCount: { ...m3bInt(0), description: "Products a shopper can see now that have at least one active option." },
      ...m3b2OpenState,
      hours: m3bNullable(vendorRef("WeeklyHours")),
    },
    "CC-55: a shop as shoppers see it. It is known by its slug and name: no seller id, contact, tax number, document or payout detail is ever part of it.",
  ),
  PublicShopList: m3bObject(["items"], { items: { type: "array", maxItems: 200, items: vendorRef("PublicShop") } }),
  PublicShopResult: {
    description: "CC-55: an open shop, or the notice that its owner has paused it (its name and page address only).",
    oneOf: [
      m3bObject(["status", "shop"], { status: { type: "string", enum: ["OPEN"] }, shop: vendorRef("PublicShop") }),
      m3bObject(["status", "shopName", "slug"], { status: { type: "string", enum: ["PAUSED"] }, shopName: m3b2Text(), slug: m3b2ShopSlug }),
    ],
  },
  SaveShopInput: m3bObject(
    ["expectedVersion", "sellerSlug"],
    { expectedVersion: m3bVersion, sellerSlug: { ...m3b2ShopSlug, description: "The slug of the shop whose lines are set aside, from the cart line's seller." } },
  ),
  CartMarketplace: m3bObject(
    ["hasThirdPartyItems", "thirdPartyShopCount", "maxVendorsPerOrder", "afterKigaliCutoff", "cutoffLabel", "totalUnits", "maxBagTotalUnits", "bulkyUnits", "maxBagBulkyItems"],
    {
      hasThirdPartyItems: { type: "boolean", description: "The bag has goods of a marketplace shop the shopper can see." },
      thirdPartyShopCount: { ...m3bInt(0), description: "Marketplace shops in the bag; BeautyBOX's own shop is not counted." },
      maxVendorsPerOrder: m3bInt(1),
      afterKigaliCutoff: { type: "boolean", description: "True when the bag has a marketplace shop's goods and the Kigali same-day cutoff has passed." },
      cutoffLabel: m3bNullable({ type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$", description: "The same-day cutoff as a Kigali clock time, such as 16:30, while it applies to this bag; null otherwise." }),
      totalUnits: m3bInt(0),
      maxBagTotalUnits: m3bInt(1),
      bulkyUnits: m3bInt(0),
      maxBagBulkyItems: m3bInt(0),
    },
    "CC-55: what the cart page needs to explain a bag from several shops. A line the shopper can no longer see is counted for nothing here.",
  ),
  VendorMoney: m3bObject(
    ["balances", "heldForReturnsRwf", "payoutHoldActive", "fastPayoutEnabled", "holdHours", "negativeBalanceSince", "payoutDestination", "recentEntries", "recentPayouts"],
    {
      balances: m3bObject(
        ["maturedRwf", "pendingRwf", "totalRwf"],
        { maturedRwf: m3b2Signed, pendingRwf: m3b2Signed, totalRwf: m3b2Signed },
        "Whole RWF. Matured is what can be paid out now; pending is still inside its hold. A negative amount means the shop owes BeautyBOX.",
      ),
      heldForReturnsRwf: { ...m3bInt(0), description: "The part of the matured balance that cannot be paid out yet, because a shopper's return request for that order is open. 0 when there is none." },
      payoutHoldActive: { type: "boolean", description: "Finance has paused payouts to this shop." },
      fastPayoutEnabled: { type: "boolean" },
      holdHours: { ...m3bInt(0), description: "How long a new earning is held before it can be paid out." },
      negativeBalanceSince: m3bNullable(m3bTime),
      payoutDestination: m3bNullable(
        m3bObject(
          ["method", "destinationMasked", "accountHolderName", "verifiedAt"],
          {
            method: { type: "string", enum: ["MTN_MOMO_RWA", "AIRTEL_RWA", "BANK_TRANSFER"] },
            destinationMasked: m3b2Text("Masked: never the full number."),
            accountHolderName: m3b2Text(),
            verifiedAt: m3bNullable(m3bTime),
          },
        ),
      ),
      recentEntries: {
        type: "array",
        maxItems: 50,
        description: "The newest 50 ledger entries, newest first. A debit is a negative amount.",
        items: m3bObject(
          ["id", "type", "amountRwf", "availableAt", "createdAt", "orderReference", "note"],
          {
            id: m3bUuid,
            type: { type: "string", enum: ["EARNING", "RETURN_CLAWBACK", "RETURN_COLLECTION_FEE", "RETURN_DELIVERY_REFUND", "PAYOUT_DEBIT", "PAYOUT_REVERSAL", "MANUAL_ADJUSTMENT"] },
            amountRwf: m3b2Signed,
            availableAt: m3bTime,
            createdAt: m3bTime,
            orderReference: m3bNullable(m3b2Text("The shop's own order reference the entry belongs to, when it belongs to one.")),
            note: m3bNullable(m3b2Text()),
          },
        ),
      },
      recentPayouts: {
        type: "array",
        maxItems: 20,
        description: "The newest 20 payouts, newest first.",
        items: m3bObject(
          ["id", "state", "amountRwf", "destinationMasked", "providerReference", "failureNote", "createdAt", "resolvedAt"],
          {
            id: m3bUuid,
            state: { type: "string", enum: ["DRAFT", "PROCESSING", "PAID", "NEEDS_REVIEW", "FAILED", "CANCELLED"] },
            amountRwf: m3bRwf,
            destinationMasked: m3b2Text(),
            providerReference: m3bNullable(m3b2Text()),
            failureNote: m3bNullable(m3b2Text()),
            createdAt: m3bTime,
            resolvedAt: m3bNullable(m3bTime),
          },
        ),
      },
    },
    "CC-55: the signed-in shop's own money. Only this shop's balances, ledger entries and payouts: no shopper, no other shop, no full payout number.",
  ),
});

// Who sells it. Optional on Product, because a Staff product view may not carry it.
schemas.Product.properties.seller = m3bObject(
  ["name", "slug", "isFirstParty"],
  { name: m3b2Text(), slug: m3bNullable(m3b2ShopSlug), isFirstParty: { type: "boolean" } },
  "CC-55: who sells the product. slug is the shop page's address (GET /shops/{slug}), or null when the seller has no shop page.",
);
contract.paths["/catalog/products"].get.parameters.push({
  name: "shop",
  in: "query",
  required: false,
  schema: { type: "string", maxLength: 120 },
  description: "CC-55: only the products of the shop with this slug. A shop shoppers cannot see now gives an empty page. Empty means no filter.",
});

schemas.CartLine.required.push("seller", "parcelClass");
schemas.CartLine.properties.seller = {
  description: "CC-55: who sells the line and whether that shop is open now. Null for a line the shopper can no longer see: an unavailable line says nothing about whose it was.",
  anyOf: [
    m3bObject(["name", "slug", "isFirstParty", "openNow", "nextOpenLabel"], {
      name: m3b2Text(),
      slug: m3bNullable(m3b2ShopSlug),
      isFirstParty: { type: "boolean" },
      ...m3b2OpenState,
    }),
    { type: "null" },
  ],
};
schemas.CartLine.properties.parcelClass = { ...m3b2ParcelClass, description: "CC-55: how the item travels. A bag holds a limited number of BULKY items (Cart.marketplace)." };
schemas.Cart.required.push("marketplace");
schemas.Cart.properties.marketplace = vendorRef("CartMarketplace");

schemas.Checkout.required.push("hasThirdPartyItems", "requiresRecipientEmail", "estimatedDeliveryWindow", "deliveryLegs", "extraStopFeeAbsorbedRwf");
Object.assign(schemas.Checkout.properties, {
  hasThirdPartyItems: { type: "boolean", description: "CC-55: the checkout has goods of a marketplace shop. Once payment has started this is the frozen order's answer." },
  requiresRecipientEmail: { type: "boolean", description: "CC-55: true when the recipient's e-mail address must be given before payment (a bag with marketplace goods)." },
  estimatedDeliveryWindow: m3bNullable(m3b2Text("CC-55: when the bag is expected, in plain words, such as \"Next morning in Kigali\"; null when nothing can be promised yet. Once payment has started it is what the shopper was told then.")),
  deliveryLegs: {
    description: "CC-55: one entry per shop the rider collects from, the farthest first; null for a single-origin delivery and while there is no current quote for this bag.",
    anyOf: [
      {
        type: "array",
        items: m3bObject(["sellerName", "distanceBand", "feeRwf"], {
          sellerName: m3b2Text(),
          distanceBand: m3bNullable(m3b2Text("The distance band of this leg's fee, in plain words.")),
          feeRwf: m3bRwf,
        }),
      },
      { type: "null" },
    ],
  },
  extraStopFeeAbsorbedRwf: { ...m3bRwf, description: "CC-55: what BeautyBOX pays for the rider's extra stops instead of the shopper; 0 when there are none or the shopper is charged for them." },
});

const m3b2Trip = {
  id: m3bUuid,
  sequence: m3bInt(1),
  heldAtHub: { type: "boolean" },
  deliveredAt: m3bNullable(m3bTime),
};
schemas.Order.required.push("estimatedDeliveryWindow", "fulfillments", "shopperChoice", "vendorSlices");
Object.assign(schemas.Order.properties, {
  estimatedDeliveryWindow: m3bNullable(m3b2Text("CC-55: what the shopper was told at payment about when the bag arrives; null when nothing was promised.")),
  fulfillments: {
    type: "array",
    description: "CC-55: every rider trip of the order, in order, with the shops whose goods it carries by name. The existing fulfillment field is still the first trip.",
    items: m3bObject(["id", "sequence", "state", "heldAtHub", "deliveredAt", "promisedWindowStart", "promisedWindowEnd", "shopNames"], {
      ...m3b2Trip,
      state: m3b2Text(),
      promisedWindowStart: m3bNullable(m3bTime),
      promisedWindowEnd: m3bNullable(m3bTime),
      shopNames: { type: "array", items: m3b2Text() },
    }),
  },
  shopperChoice: m3bObject(
    ["state", "deadlineAt", "remainingProductsRwf", "cancelledShopNames"],
    {
      state: { type: "string", enum: ["NONE", "PENDING", "DELIVER_REMAINING", "CANCEL_REST", "EXPIRED"], description: "PENDING: answer with POST /orders/{orderId}/choice before deadlineAt. EXPIRED: no answer came in time and the rest was cancelled." },
      deadlineAt: m3bNullable(m3bTime),
      remainingProductsRwf: { ...m3bRwf, description: "The goods of the shops that have not cancelled." },
      cancelledShopNames: { type: "array", items: m3b2Text() },
    },
    "CC-55: the choice asked of the shopper when a shop cancels the larger part of the order.",
  ),
  vendorSlices: {
    type: "array",
    description: "CC-55: each shop's part of the order as it stands now. Never a commission, a shop's earnings, a seller id or a pickup code. Empty for an order from before the marketplace.",
    items: m3bObject(["reference", "shopName", "state", "subtotalRwf"], {
      reference: m3b2Text("Such as BB-7K3M-9QXP-R1-2."),
      shopName: m3b2Text(),
      state: vendorOrderStateEnum,
      subtotalRwf: m3bRwf,
    }),
  },
});

schemas.StaffOrder.required.push("hasThirdParty", "complaintPayoutHoldActive", "shopperChoiceState", "shopperChoiceDeadlineAt", "estimatedDeliveryWindow", "isDeliveryOverridden", "effectiveDeliveryRwf", "vendorSlices", "fulfillments");
Object.assign(schemas.StaffOrder.properties, {
  hasThirdParty: { type: "boolean", description: "CC-55: the order has a marketplace shop's goods." },
  complaintPayoutHoldActive: { type: "boolean", description: "CC-55: payouts for this order are paused over a complaint." },
  shopperChoiceState: m3bNullable({ type: "string", enum: ["PENDING", "DELIVER_REMAINING", "CANCEL_REST", "AUTO_CANCELLED"] }),
  shopperChoiceDeadlineAt: m3bNullable(m3bTime),
  estimatedDeliveryWindow: m3bNullable(m3b2Text("CC-55: what the shopper was told at payment.")),
  isDeliveryOverridden: { type: "boolean", description: "CC-55: Staff set the delivery fee by hand." },
  effectiveDeliveryRwf: m3bNullable({ ...m3bRwf, description: "CC-55: the delivery fee that still applies after cancelled slices; null for an order from before the marketplace engine." }),
  vendorSlices: {
    type: "array",
    description: "CC-55: the order's current slices, one per seller, each with its rider pickup. A pickup code is never part of it.",
    items: m3bObject(
      ["id", "reference", "sellerId", "sellerName", "sellerType", "sellerStatus", "state", "subtotalRwf", "slaDeadlineAt", "acceptedAt", "readyForPickupAt", "pickedUpAt", "deliveredConfirmedAt", "cancelledAt", "cancellationReason", "stop"],
      {
        id: m3bUuid,
        reference: m3b2Text(),
        sellerId: m3bUuid,
        sellerName: m3b2Text(),
        sellerType: { type: "string", enum: ["FIRST_PARTY", "THIRD_PARTY"] },
        sellerStatus: { type: "string", enum: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "SUSPENDED", "CLOSED"] },
        state: vendorOrderStateEnum,
        subtotalRwf: m3bRwf,
        slaDeadlineAt: m3bNullable(m3bTime),
        acceptedAt: m3bNullable(m3bTime),
        readyForPickupAt: m3bNullable(m3bTime),
        pickedUpAt: m3bNullable(m3bTime),
        deliveredConfirmedAt: m3bNullable(m3bTime),
        cancelledAt: m3bNullable(m3bTime),
        cancellationReason: m3bNullable(m3b2Text()),
        stop: {
          description: "The live pickup of the slice, else its latest cancelled one; null until a trip is planned.",
          anyOf: [
            m3bObject(["id", "fulfillmentId", "fulfillmentSequence", "state", "sequence", "pickupCodeAttempts", "pickupCodeLocked"], {
              id: m3bUuid,
              fulfillmentId: m3bUuid,
              fulfillmentSequence: m3bInt(1),
              state: stopStateEnum,
              sequence: m3bInt(1),
              pickupCodeAttempts: m3bInt(0),
              pickupCodeLocked: { type: "boolean", description: "Too many wrong codes: only Operations can confirm this pickup now." },
            }),
            { type: "null" },
          ],
        },
      },
    ),
  },
  fulfillments: {
    type: "array",
    description: "CC-55: every rider trip of the order, in order. riderReference and deliveryState are still the first trip's.",
    items: m3bObject(["id", "sequence", "state", "riderReference", "heldAtHub", "splitReason", "collectedAt", "deliveredAt", "deliveredConfirmedAt"], {
      ...m3b2Trip,
      state: m3b2Text(),
      riderReference: m3bNullable(m3b2Text()),
      splitReason: m3bNullable(m3b2Text()),
      collectedAt: m3bNullable(m3bTime),
      deliveredConfirmedAt: m3bNullable(m3bTime),
    }),
  },
});

schemas.StaffVendorDetail.required.push("visibleToShoppers", "payoutDestinationVersion", "payoutDestinationVerifiedAt");
Object.assign(schemas.StaffVendorDetail.properties, {
  visibleToShoppers: { type: "boolean", description: "CC-55: the shop's own switch (POST /staff/vendors/{sellerId}/visibility). Shoppers see the shop only while this is on and the marketplace is open." },
  payoutDestinationVersion: { ...m3bVersion, description: "CC-55: goes up each time the shop changes where it is paid; POST /staff/vendors/{sellerId}/payout-destination/verify names it." },
  payoutDestinationVerifiedAt: m3bNullable({ ...m3bTime, description: "CC-55: when Finance confirmed the current destination; null when it has not." }),
});

Object.assign(contract.paths, {
  "/shops": {
    get: vendorOperation({
      operationId: "listShops",
      summary: "CC-55: the shops shoppers can see",
      description:
        "BeautyBOX's own shop first, then the marketplace shops by name. A marketplace shop is listed only while the marketplace is open, the shop is approved, active, not paused and switched visible. Not paged: at most 200 shops. Public and cached for a short time.",
      security: [],
      response: vendorRef("PublicShopList"),
    }),
  },
  "/shops/{slug}": {
    get: vendorOperation({
      operationId: "getShop",
      summary: "CC-55: one shop's page",
      description:
        "status OPEN with the shop, or status PAUSED with only its name and page address when its owner has paused it. A shop that does not exist, is hidden, suspended or closed, and any marketplace shop while the marketplace is off, is 404, exactly like a missing one. The shop's products are read with GET /catalog/products?shop={slug}. Public and cached for a short time.",
      security: [],
      parameters: [{ name: "slug", in: "path", required: true, schema: m3b2ShopSlug }],
      response: vendorRef("PublicShopResult"),
    }),
  },
  "/cart/save-shop": {
    post: vendorOperation({
      operationId: "saveShopForLater",
      summary: "CC-55: set one shop's lines aside for later",
      description:
        "Moves every line of the named shop out of the active cart into the lines set aside for this session (the same place Buy Now uses; POST /cart/saved/restore brings them back). Only lines the shopper can see are moved. A shop that is unknown or hidden, or that has no line in the cart, is 404. Versioned and idempotent: an out-of-date expectedVersion is 409 VERSION_CONFLICT, a replay returns the cart as it is now, and the same key with a different body is 409 IDEMPOTENCY_CONFLICT. Refused while the cart has a payment pending. An unknown field is 422.",
      security: [{ GuestSession: [] }],
      parameters: [...vendorIdempotency],
      body: vendorRef("SaveShopInput"),
      responseDescription: "The cart without the shop's lines",
      response: vendorRef("Cart"),
    }),
  },
  "/vendor/money": {
    get: vendorOperation({
      operationId: "getVendorMoney",
      summary: "CC-55: the signed-in shop's balances, ledger entries and payouts",
      description:
        "The shop always comes from the session, never from the request. Read-only and never cached. An unknown query parameter is 422; expectedSellerId for another account is 409 ACCOUNT_CHANGED.",
      parameters: [vendorExpectedSellerQuery],
      response: vendorRef("VendorMoney"),
    }),
  },
});
contract.info.version = "1.2.19";
contract.info.description +=
  "\n\nv1.2.19: CC-55 adds what the marketplace pages read: GET /shops and GET /shops/{slug}, the shop query on GET /catalog/products, POST /cart/save-shop and GET /vendor/money. Product gains seller; CartLine gains seller and parcelClass; Cart gains marketplace; Checkout gains hasThirdPartyItems, requiresRecipientEmail, estimatedDeliveryWindow, deliveryLegs and extraStopFeeAbsorbedRwf; Order gains estimatedDeliveryWindow, fulfillments, shopperChoice and vendorSlices; StaffOrder gains hasThirdParty, complaintPayoutHoldActive, shopperChoiceState, shopperChoiceDeadlineAt, estimatedDeliveryWindow, isDeliveryOverridden, effectiveDeliveryRwf, vendorSlices and fulfillments; StaffVendorDetail gains visibleToShoppers, payoutDestinationVersion and payoutDestinationVerifiedAt. Everything is additive.";

// CC-56 (Phase 2 M3c Task 1): Neza 2.0. Staff write and publish what Neza knows (neza.knowledgeWrite:
// ADMIN and OPERATIONS) and read its aggregate counters; staff settings gain nezaMarketplaceEnabled;
// and NezaChatReply (generated above from src/modules/neza/chat.ts) gains the optional shops, bundles
// and deliveryEstimate cards and the optional seller of a product card. Everything is additive.
schemas.Settings.properties.nezaMarketplaceEnabled = {
  type: "boolean",
  description:
    "CC-56: let Neza talk about marketplace shops, bundles and delivery. Off by default, and independent of marketplaceEnabled: a shop or product shoppers cannot see stays hidden from Neza too. Optional on update; left out, the current value is kept.",
};
// The switch for the shopper accounts of CC-57 (DR-199), below.
schemas.Settings.properties.shopperAccountsEnabled = {
  type: "boolean",
  description:
    "CC-57: optional shopper accounts. Off by default; guest checkout never needs one. On a hosted shop it can be switched on only while customer e-mail is on and the Cloudflare security check is in use. Optional on update; left out, the current value is kept.",
};
// Phase 2 M4b, DR-204: the switch for verified reviews, and the rating a product shows.
schemas.Settings.properties.reviewsEnabled = {
  type: "boolean",
  description:
    "Verified reviews by shoppers with an account. Off by default; writing one also needs shopperAccountsEnabled. Optional on update; left out, the current value is kept.",
};
schemas.Product.properties.ratingCount = {
  type: "integer", minimum: 0, description: "Customers whose review of this product counts. 0 while reviews are switched off.",
};
schemas.Product.properties.ratingAverage = {
  type: ["number", "null"], minimum: 1, maximum: 5, description: "One decimal place; null until the product has a rating, and while reviews are switched off.",
};
// The switch for the return requests of Phase 2 M4b (DR-203).
schemas.Settings.properties.returnRequestsEnabled = {
  type: "boolean",
  description: "Let shoppers ask for a return from their order page. Off by default. Optional on update; left out, the current value is kept.",
};
const nezaKnowledgeTopics = ["DELIVERY", "PAYMENT", "RETURNS", "MARKETPLACE", "SHOPS", "SELLERS", "POLICY", "FAQ"];
const nezaKnowledgeStatuses = ["DRAFT", "PUBLISHED", "ARCHIVED"];
const nezaMetricEvents = [
  "MESSAGE_ANSWERED", "MESSAGE_FIXED", "MESSAGE_UNAVAILABLE", "PRODUCT_OPEN", "ORDER_CHECK", "PERSON_OPEN",
  "CRITERION_EDIT", "GUIDED_FALLBACK", "UNRESOLVED_TOPIC", "TURN_COMPLETED",
  "ZERO_MATCH_CATEGORY", "NOT_SURE", "HANDOVER", "VENDOR_ONBOARDING",
];
const nezaLocale = { type: "string", enum: ["en", "fr"] };
const nezaKnowledgeTopic = { type: "string", enum: nezaKnowledgeTopics };
const nezaKnowledgeStatus = {
  type: "string",
  enum: nezaKnowledgeStatuses,
  description: "Neza answers only from PUBLISHED entries. An ARCHIVED entry is kept, never deleted, and can be published again.",
};
const nezaMetricEvent = { type: "string", enum: nezaMetricEvents };
const nezaKnowledgePlainText =
  " Plain words only: markup or a < or > sign, a web address, a phone number, an e-mail address, an order number, a written-out password or PIN, or an ID or account number is 422.";
const nezaKnowledgeSlug = {
  type: "string",
  minLength: 2,
  maxLength: 80,
  pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
  description: "Lower-case name of the entry. One entry per slug in each language; it never changes.",
};
const nezaKnowledgeTitle = { type: "string", minLength: 3, maxLength: 140, description: "Trimmed. One line." + nezaKnowledgePlainText };
const nezaKnowledgeBody = { type: "string", minLength: 10, maxLength: 2000, description: "Trimmed; line breaks are kept." + nezaKnowledgePlainText };
const nezaKnowledgeHref = {
  type: "string",
  maxLength: 200,
  pattern: "^/(?!/)[A-Za-z0-9\\-._~/?#&=%+:@,;!*()]*$",
  description: "The button's page on this site: one leading slash, never //host, no backslash or white space.",
};
const nezaKnowledgeLabel = { type: "string", minLength: 1, maxLength: 80, description: "Trimmed. The button's words." + nezaKnowledgePlainText };
const nezaKnowledgeButton = " ctaHref and ctaLabel go together: both set, or both null.";
const nezaDay = { type: "string", format: "date", description: "A UTC day, YYYY-MM-DD." };
Object.assign(schemas, {
  NezaKnowledgeEntry: m3bObject(
    [
      "id", "slug", "locale", "topic", "title", "body", "ctaHref", "ctaLabel", "status", "version", "createdAt", "updatedAt",
      "publishedAt", "archivedAt", "createdByName", "updatedByName", "publishedByName",
    ],
    {
      id: m3bUuid,
      slug: nezaKnowledgeSlug,
      locale: nezaLocale,
      topic: nezaKnowledgeTopic,
      title: { type: "string" },
      body: { type: "string" },
      ctaHref: m3bNullable({ type: "string" }),
      ctaLabel: m3bNullable({ type: "string" }),
      status: nezaKnowledgeStatus,
      version: { ...m3bVersion, description: "Goes up with every change. Send it back as expectedVersion." },
      createdAt: m3bTime,
      updatedAt: m3bTime,
      publishedAt: m3bNullable({ ...m3bTime, description: "When it was last published; kept when it is archived." }),
      archivedAt: m3bNullable(m3bTime),
      createdByName: { type: "string", description: "The staff member's display name." },
      updatedByName: { type: "string" },
      publishedByName: m3bNullable({ type: "string" }),
    },
    "CC-56: one piece of shop information in one language, written by staff for Neza to answer from.",
  ),
  NezaKnowledgePage: m3bObject(["items", "nextCursor"], {
    items: { type: "array", maxItems: 100, items: vendorRef("NezaKnowledgeEntry") },
    nextCursor: m3bNullable({ ...m3bUuid, description: "Send it back as cursor for the next page; null on the last page." }),
  }),
  NezaKnowledgeCreateInput: m3bObject(
    ["slug", "locale", "topic", "title", "body"],
    {
      slug: nezaKnowledgeSlug,
      locale: nezaLocale,
      topic: nezaKnowledgeTopic,
      title: nezaKnowledgeTitle,
      body: nezaKnowledgeBody,
      ctaHref: m3bNullable(nezaKnowledgeHref),
      ctaLabel: m3bNullable(nezaKnowledgeLabel),
    },
    "CC-56: a new entry. It starts as a DRAFT." + nezaKnowledgeButton + " Left out, the entry has no button.",
  ),
  NezaKnowledgeUpdateInput: m3bObject(
    ["expectedVersion", "reason"],
    {
      expectedVersion: m3bVersion,
      reason: staffVendorReason,
      topic: nezaKnowledgeTopic,
      title: nezaKnowledgeTitle,
      body: nezaKnowledgeBody,
      ctaHref: m3bNullable(nezaKnowledgeHref),
      ctaLabel: m3bNullable(nezaKnowledgeLabel),
    },
    "CC-56: at least one of topic, title, body, ctaHref and ctaLabel. A field left out keeps its value." + nezaKnowledgeButton + " The slug and the language never change.",
  ),
  NezaKnowledgeTransitionInput: m3bObject(["expectedVersion", "reason"], { expectedVersion: m3bVersion, reason: staffVendorReason }),
  NezaKnowledgeCounters: m3bObject(
    ["from", "to", "totals", "items", "truncated"],
    {
      from: nezaDay,
      to: nezaDay,
      totals: {
        type: "array",
        maxItems: nezaMetricEvents.length,
        description: "One total per counted event over the range, zero when nothing was counted; only the event asked for when event is given.",
        items: m3bObject(["event", "count"], { event: nezaMetricEvent, count: m3bInt(0) }),
      },
      items: {
        type: "array",
        maxItems: 2000,
        description: "Per day, language, event and topic code, the latest day first. Latency buckets are summed.",
        items: m3bObject(["day", "locale", "event", "topic", "count"], {
          day: nezaDay,
          locale: nezaLocale,
          event: nezaMetricEvent,
          topic: { type: "string", maxLength: 32, description: "A coarse code such as a category slug or a tool name; empty when the event has none. Never text a shopper typed." },
          count: m3bInt(0),
        }),
      },
      truncated: { type: "boolean", description: "True when the range had more than 2,000 rows; choose a shorter range or a filter." },
    },
    "CC-56: Neza's aggregate counters. Codes and numbers only: no message, shopper or session is counted by name.",
  ),
});
const nezaKnowledgeRoles = ["ADMIN", "OPERATIONS"];
const nezaKnowledgeAccess = " Needs neza.knowledgeWrite (ADMIN and OPERATIONS; 403 for other roles). Never cached (private, no-store).";
const nezaKnowledgeWriteNotes =
  nezaKnowledgeAccess +
  " Requires an Idempotency-Key; a replay returns the entry as it stands, and the same key with a different body is 409 IDEMPOTENCY_CONFLICT. Audited. An unknown field is 422.";
const nezaKnowledgeIdNotes = " An out-of-date expectedVersion is 409 VERSION_CONFLICT. An unknown or malformed id is 404.";
Object.assign(contract.paths, {
  "/staff/neza-knowledge": {
    get: staffVendorOperation(nezaKnowledgeRoles, {
      operationId: "listNezaKnowledge",
      summary: "CC-56: what staff have written for Neza, the latest change first",
      description:
        "50 at a time unless limit says otherwise; cursor is the id of the last entry of the previous page (404 when it names no entry). Filter by language, status or topic. An unknown or repeated query parameter is 422." +
        nezaKnowledgeAccess,
      parameters: [
        { name: "locale", in: "query", required: false, schema: nezaLocale },
        { name: "status", in: "query", required: false, schema: { type: "string", enum: nezaKnowledgeStatuses } },
        { name: "topic", in: "query", required: false, schema: nezaKnowledgeTopic },
        m3bCursor,
        { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100 } },
      ],
      response: vendorRef("NezaKnowledgePage"),
    }),
    post: staffVendorOperation(nezaKnowledgeRoles, {
      operationId: "createNezaKnowledge",
      summary: "CC-56: write a new draft entry",
      description:
        "Neza does not read a draft. A slug already used in the same language is 409 CONFLICT. Text that is not plain words (see the fields) is 422 with the field named." +
        nezaKnowledgeWriteNotes,
      parameters: [...vendorIdempotency],
      body: vendorRef("NezaKnowledgeCreateInput"),
      status: "201",
      responseDescription: "Draft written.",
      response: vendorRef("NezaKnowledgeEntry"),
    }),
  },
  "/staff/neza-knowledge/{entryId}": {
    patch: staffVendorOperation(nezaKnowledgeRoles, {
      operationId: "updateNezaKnowledge",
      summary: "CC-56: change an entry's topic, words or button",
      description:
        "A published entry stays published, so the change is what Neza says next. An ARCHIVED entry is 409 ACTION_NOT_ALLOWED: publish it again first. A request that changes nothing keeps the version." +
        nezaKnowledgeIdNotes +
        nezaKnowledgeWriteNotes,
      parameters: [vendorId("entryId"), ...vendorIdempotency],
      body: vendorRef("NezaKnowledgeUpdateInput"),
      response: vendorRef("NezaKnowledgeEntry"),
    }),
  },
  "/staff/neza-knowledge/{entryId}/publish": {
    post: staffVendorOperation(nezaKnowledgeRoles, {
      operationId: "publishNezaKnowledge",
      summary: "CC-56: publish a draft, or an archived entry again",
      description:
        "From then on Neza may answer from it, in its own language only. An entry that is already PUBLISHED is 409 ACTION_NOT_ALLOWED." +
        nezaKnowledgeIdNotes +
        nezaKnowledgeWriteNotes,
      parameters: [vendorId("entryId"), ...vendorIdempotency],
      body: vendorRef("NezaKnowledgeTransitionInput"),
      response: vendorRef("NezaKnowledgeEntry"),
    }),
  },
  "/staff/neza-knowledge/{entryId}/archive": {
    post: staffVendorOperation(nezaKnowledgeRoles, {
      operationId: "archiveNezaKnowledge",
      summary: "CC-56: archive an entry so Neza stops answering from it",
      description:
        "Takes effect at once. Nothing is deleted. An entry that is already ARCHIVED is 409 ACTION_NOT_ALLOWED." +
        nezaKnowledgeIdNotes +
        nezaKnowledgeWriteNotes,
      parameters: [vendorId("entryId"), ...vendorIdempotency],
      body: vendorRef("NezaKnowledgeTransitionInput"),
      response: vendorRef("NezaKnowledgeEntry"),
    }),
  },
  "/staff/neza-knowledge/counters": {
    get: staffVendorOperation(nezaKnowledgeRoles, {
      operationId: "getNezaKnowledgeCounters",
      summary: "CC-56: Neza's aggregate counters over a range of days",
      description:
        "An inclusive range of UTC days: the last 30 days when neither from nor to is given, 30 days from a single bound, and 93 days at most (422 beyond, or when to is before from). Filter by language or event. An unknown or repeated query parameter is 422." +
        nezaKnowledgeAccess,
      parameters: [
        { name: "from", in: "query", required: false, schema: nezaDay },
        { name: "to", in: "query", required: false, schema: nezaDay },
        { name: "locale", in: "query", required: false, schema: nezaLocale },
        { name: "event", in: "query", required: false, schema: nezaMetricEvent },
      ],
      response: vendorRef("NezaKnowledgeCounters"),
    }),
  },
});
contract.info.version = "1.2.20";
contract.info.description +=
  "\n\nv1.2.20: CC-56 adds Neza 2.0's staff knowledge routes (GET and POST /staff/neza-knowledge, PATCH /staff/neza-knowledge/{entryId}, POST publish and archive, and GET /staff/neza-knowledge/counters; ADMIN and OPERATIONS), the nezaMarketplaceEnabled setting (off by default; optional on update), and on NezaChatReply the optional shops, bundles and deliveryEstimate cards and the optional seller of a product card. Everything is additive.";

// CC-57 (Phase 2 M4a, DR-199 to DR-202): optional shopper accounts (sign-in by e-mailed code, order history
// and claims, reorder, saved addresses, favourites, deletion) and the shops' monthly statements.
contract.components.securitySchemes.AccountSession = {
  type: "apiKey",
  in: "cookie",
  name: "bb_account",
  description:
    "CC-57: a signed-in shopper: an opaque, HttpOnly token that lasts 30 days, ended by signing out or deleting the account. It never replaces the guest session, a private order link, a staff or a seller session, and no guest route needs it.",
};
const accountSecurity = [{ AccountSession: [] }];
const accountText = (maxLength, description) => ({ type: "string", minLength: 1, maxLength, ...(description ? { description } : {}) });
const accountCode = { type: "string", pattern: "^[0-9]{6}$", description: "The 6 digits from the e-mail. Works once, for 10 minutes, only in the browser that asked for it." };
const accountSignedRwf = { type: "integer", minimum: -9007199254740991, maximum: 9007199254740991 };
const accountPoint = m3bObject(["lat", "lng"], { lat: { type: "number", minimum: -90, maximum: 90 }, lng: { type: "number", minimum: -180, maximum: 180 } });
const accountPhone = { type: "string", pattern: "^\\+2507[0-9]{8}$" };
const accountMonth = { type: "string", pattern: "^[0-9]{4}-(0[1-9]|1[0-2])$", description: "A calendar month in Kigali time, YYYY-MM." };
const accountMonthParameter = { name: "month", in: "path", required: true, schema: accountMonth };
const accountTurnstile = { type: "string", minLength: 1, maxLength: 2048, description: "Cloudflare Turnstile token for the action shopper_login; 403 FORBIDDEN when it fails." };
const reorderedLine = {
  variantId: m3bUuid,
  title: { type: "string" },
  attributes: { type: "object", additionalProperties: { type: "string" } },
  quantity: { ...m3bInt(0), description: "How many were added. Zero, only in adjusted, when the cart already holds all that is left." },
  orderedQuantity: m3bInt(1),
  unitPriceRwf: { ...m3bRwf, description: "Today's price." },
  orderedUnitPriceRwf: m3bRwf,
  bundleSavingRwf: { ...m3bRwf, description: "What the ordered quantity (orderedQuantity) saves today through a bundle. Less than orderedBundleSavingRwf means that the bundle has ended or changed." },
  orderedBundleSavingRwf: { ...m3bRwf, description: "What the ordered quantity (orderedQuantity) saved through a bundle in the order." },
};
const reorderedLineRequired = Object.keys(reorderedLine);
const statementTotals = ["openingRwf", "salesRwf", "feesRwf", "returnsRwf", "collectionFeesRwf", "deliveryRefundsRwf", "adjustmentsRwf", "payoutsRwf", "closingRwf"];
Object.assign(schemas, {
  ShopperCustomer: m3bObject(["email", "displayName"], { email: { type: "string", format: "email" }, displayName: m3bNullable({ type: "string" }) }),
  ShopperSession: m3bObject(["customer"], { customer: m3bNullable(vendorRef("ShopperCustomer")) }, "CC-57: who is signed in as a shopper in this browser; customer is null for a guest."),
  ShopperCodeIssued: m3bObject(
    ["codeId", "expiresAt", "resendAfterSeconds", "message"],
    {
      codeId: { ...m3bUuid, description: "Names the request, never the code itself." },
      expiresAt: m3bTime,
      resendAfterSeconds: { ...m3bInt(0), description: "Another code can be asked for after this many seconds." },
      message: { type: "string" },
    },
    "CC-57: the same answer whether or not an e-mail was sent.",
  ),
  ShopperCodeInput: {
    description: "CC-57: a sign-in code for an address, or a code to connect the Google account this browser has just returned with. The address of the second comes from that return, never from the request.",
    anyOf: [
      m3bObject(["email", "turnstileToken"], { purpose: { type: "string", const: "SIGN_IN" }, email: { type: "string", format: "email", maxLength: 254, description: "Trimmed and lower-cased." }, turnstileToken: accountTurnstile }),
      m3bObject(["purpose", "turnstileToken"], { purpose: { type: "string", const: "CONNECT_GOOGLE" }, turnstileToken: accountTurnstile }),
    ],
  },
  ShopperSignInInput: m3bObject(["codeId", "code"], { codeId: m3bUuid, code: accountCode, purpose: { type: "string", enum: ["SIGN_IN", "CONNECT_GOOGLE"], default: "SIGN_IN" } }),
  ShopperGoogleIntentInput: m3bObject(["turnstileToken"], { turnstileToken: accountTurnstile }),
  ShopperGoogleIntent: m3bObject(["status", "attempt"], { status: { type: "string", const: "READY" }, attempt: { type: "string", description: "Goes into the return address of the Google request; it must match the signed intent cookie." } }),
  ShopperOrderSummary: m3bObject(
    ["id", "reference", "createdAt", "state", "paymentState", "totalRwf", "itemTitles", "moreItems"],
    {
      id: m3bUuid,
      reference: { type: "string" },
      createdAt: m3bTime,
      state: { type: "string", enum: ["AWAITING_PAYMENT", "PAID", "PREPARING", "ON_HOLD", "DISPATCHED", "DELIVERED", "CANCELLED"] },
      paymentState: { type: "string", enum: ["UNPAID", "PENDING", "PAID", "PARTIALLY_REFUNDED", "REFUNDED", "EXCEPTION"], description: "An order in state PAID is confirmed only while its payment is PAID." },
      totalRwf: m3bRwf,
      itemTitles: { type: "array", maxItems: 3, items: { type: "string" }, description: "The first product names; a product is named once." },
      moreItems: { ...m3bInt(0), description: "How many products are not named in itemTitles." },
    },
    "CC-57: enough to recognise an order. Who receives it, and where, is only on the order's own page.",
  ),
  ShopperOrderPage: m3bObject(["items", "nextCursor", "onThisBrowser"], {
    items: { type: "array", maxItems: 20, items: vendorRef("ShopperOrderSummary"), description: "Orders saved to the account, the last saved first." },
    nextCursor: m3bNullable({ ...m3bUuid, description: "Send it back as cursor for the next page; null on the last page." }),
    onThisBrowser: { type: "array", maxItems: 20, items: vendorRef("ShopperOrderSummary"), description: "Orders this browser can open that no account has saved. First page only; empty on every other page." },
  }),
  ShopperOrderClaim: m3bObject(["orderId"], { orderId: m3bUuid }),
  ShopperClaimCodeInput: m3bObject(["code"], { code: accountCode }),
  ReorderInput: m3bObject(["expectedVersion"], { expectedVersion: { ...m3bVersion, description: "The version of the cart." } }),
  ReorderResult: m3bObject(
    ["cart", "added", "adjusted", "skipped"],
    {
      cart: vendorRef("Cart"),
      added: { type: "array", items: m3bObject(reorderedLineRequired, reorderedLine), description: "Added as ordered." },
      adjusted: {
        type: "array",
        items: m3bObject([...reorderedLineRequired, "reason"], { ...reorderedLine, reason: { type: "string", enum: ["PRICE_CHANGED", "FEWER_LEFT"], description: "PRICE_CHANGED also covers a bundle saving that is smaller or gone." } }),
        description: "Added, with a difference the shopper must see.",
      },
      skipped: { type: "array", items: m3bObject(["title", "reason"], { title: { type: "string" }, reason: { type: "string", enum: ["SOLD_OUT", "NO_LONGER_SOLD"] } }) },
    },
    "CC-57: what an earlier order put in the cart. With nothing left to sell, added and adjusted are empty and the cart is unchanged.",
  ),
  ShopperProfile: m3bObject(["email", "displayName", "googleConnected"], { email: { type: "string", format: "email" }, displayName: m3bNullable({ type: "string", maxLength: 80 }), googleConnected: { type: "boolean" } }),
  ShopperProfileInput: m3bObject(["displayName"], { displayName: m3bNullable({ type: "string", maxLength: 200, description: "Trimmed; more than 80 characters after that is 422. Empty or null removes the name." }) }),
  ShopperAddress: m3bObject(["id", "label", "recipient", "destination", "isDefault"], {
    id: m3bUuid,
    label: accountText(40),
    recipient: m3bObject(["name", "phone", "landmark", "instructions"], { name: { type: "string" }, phone: accountPhone, landmark: m3bNullable({ type: "string" }), instructions: m3bNullable({ type: "string" }) }),
    destination: accountPoint,
    isDefault: { type: "boolean" },
  }),
  ShopperAddressList: m3bObject(["items"], { items: { type: "array", maxItems: 5, items: vendorRef("ShopperAddress"), description: "The default first, then the newest." } }),
  ShopperAddressInput: m3bObject(["label", "recipient", "destination"], {
    label: accountText(40, "Trimmed."),
    recipient: m3bObject(["name", "phone"], { name: accountText(120), phone: accountPhone, landmark: { type: "string", maxLength: 240 }, instructions: { type: "string", maxLength: 500 } }),
    destination: accountPoint,
    isDefault: { type: "boolean", description: "True makes this the default. Left out or false never takes the default away." },
  }),
  ShopperFavorites: {
    description: "CC-57: the favourites the shop shows now or, with view=ids, every saved product id.",
    anyOf: [
      m3bObject(["items"], { items: { type: "array", maxItems: 200, items: vendorRef("Product") } }),
      m3bObject(["productIds"], { productIds: { type: "array", maxItems: 200, items: m3bUuid } }),
    ],
  },
  ShopperDeletionInput: m3bObject(["codeId", "code", "confirm"], { codeId: m3bUuid, code: accountCode, confirm: { type: "string", const: "DELETE" } }),
  SellerStatementMonths: m3bObject(["items"], { items: { type: "array", description: "The newest first.", items: m3bObject(["month", "isOpen"], { month: accountMonth, isOpen: { type: "boolean", description: "The running month, which can still change." } }) } }),
  SellerStatement: m3bObject(
    ["shopName", "month", "isOpen", ...statementTotals, "lines"],
    {
      shopName: { type: "string" },
      month: accountMonth,
      isOpen: { type: "boolean", description: "The running month, which can still change." },
      ...Object.fromEntries(statementTotals.map((name) => [name, accountSignedRwf])),
      lines: {
        type: "array",
        items: m3bObject(["at", "type", "orderReference", "note", "amountRwf"], {
          at: m3bTime,
          type: { type: "string", enum: ["SALE", "FEE", "RETURN_CLAWBACK", "RETURN_COLLECTION_FEE", "RETURN_DELIVERY_REFUND", "PAYOUT_DEBIT", "PAYOUT_REVERSAL", "MANUAL_ADJUSTMENT"] },
          orderReference: m3bNullable({ type: "string", description: "The shop's own order reference." }),
          note: m3bNullable({ type: "string" }),
          amountRwf: accountSignedRwf,
        }),
      },
    },
    "CC-57: one Kigali month of a shop's balance. Every total is signed whole RWF: openingRwf plus the seven totals is closingRwf. An earning is two lines, the sale and BeautyBOX's fee. No shopper detail and no payout destination.",
  ),
});
/** Success without a body, or with a file: vendorOperation only knows JSON. */
const accountAnswer = (operation, status, answer) => ({ ...operation, responses: { [status]: answer, default: vendorErrors } });
const accountNoContent = (spec) => accountAnswer(vendorOperation(spec), "204", { description: spec.responseDescription ?? "Done. No body." });
const statementCsv = {
  description: "The statement as a UTF-8 CSV file (Content-Disposition attachment). Text that a spreadsheet could read as a formula is made harmless.",
  content: { "text/csv": { schema: { type: "string" } } },
};
const accountOff = " 404 NOT_FOUND while shopperAccountsEnabled is off, before anything else is read. Never cached (private, no-store).";
const accountReadNotes = " Needs a signed-in shopper: 401 UNAUTHORIZED with the reason SESSION_ENDED otherwise. 120 requests per session in 10 minutes." + accountOff;
const accountWriteNotes = " From this site only (403), with an Idempotency-Key." + accountReadNotes;
const accountChangeNotes = " Profile, address and favourite changes share a limit of 60 per session in 10 minutes." + accountWriteNotes;
const accountCodeNotes = " Asked again within a minute it is 429 RATE_LIMITED with Retry-After; it is also limited per address and per network. 503 PROVIDER_UNAVAILABLE while customer e-mail is off.";
const accountProofNotes = " A wrong, used or expired code is 401 with the reason PROOF_REJECTED, always in the same words; five wrong tries end a code.";
const statementNotes = " A month without a statement, a malformed one, or one still to come is 404. Never cached.";
Object.assign(contract.paths, {
  "/account/codes": {
    post: vendorOperation({
      operationId: "requestShopperCode",
      summary: "CC-57: e-mail a 6-digit code to sign in, or to connect Google",
      description: "Needs no session. The same 202 answer for a new, a known, a staff and a seller address." + accountCodeNotes + " CONNECT_GOOGLE is 404 while Google sign-in is off. Sets the HttpOnly cookie bb_code, which ties the code to this browser. Same origin and an Idempotency-Key are required; the key is not replayed." + accountOff,
      security: [], parameters: [...vendorIdempotency], body: vendorRef("ShopperCodeInput"), status: "202", response: vendorRef("ShopperCodeIssued"),
    }),
  },
  "/account/session": {
    get: vendorOperation({
      operationId: "getShopperSession",
      summary: "CC-57: who is signed in as a shopper in this browser",
      description: "customer is null for a guest. The page asks only when the readable cookie bb_account_hint is there, so a guest causes no request. When the session of the cookie ended elsewhere (signed out everywhere, or the account deleted), customer is null and this browser leaves the account as with DELETE: it no longer opens orders that are saved to the account, and its open checkout loses the recipient, the destination and the quote. After a deletion only the checkout is emptied. The cart stays, and a payment being checked is not changed. The cookies are then cleared; if the server was too busy to do this they stay, and the next request tries again." + accountOff,
      security: [{}, { AccountSession: [] }], response: vendorRef("ShopperSession"),
    }),
    post: vendorOperation({
      operationId: "signInShopper",
      summary: "CC-57: sign in with an e-mailed code",
      description: "Creates the account at the first sign-in. A staff address is 403." + accountProofNotes + " Repeating a request never opens a second session: a used code is 401. Sets bb_account (HttpOnly, 30 days), bb_account_hint (readable, proves nothing) and bb_known (HttpOnly, 180 days: gives this browser sign-in limits of its own). The guest cart stays. When somebody else was signed in on this browser before, also when that session has already ended, this browser no longer opens the orders saved to the earlier account and its open checkout loses the recipient, the destination and the quote. If the earlier account no longer exists, only the checkout is emptied. The same shopper signing in again changes nothing." + accountOff,
      security: [], parameters: [...vendorIdempotency], body: vendorRef("ShopperSignInInput"), response: vendorRef("ShopperSession"),
    }),
    delete: accountNoContent({
      operationId: "signOutShopper",
      summary: "CC-57: sign out of this browser, or of every browser",
      description: "This browser then no longer opens orders that are saved to the account, paid or not, and its open checkout loses the recipient, the destination and the quote. The cart stays. The same happens when another customer signs in here, and when the account is deleted. Signing out twice is fine. With the cookie of a session that ended elsewhere it does the same for this browser as GET. If the server was too busy to do that, the answer is the same but the cookies stay, and the next request tries again. With everywhere=true a live session is needed: without one the answer is 401 SESSION_ENDED, because nothing could be ended. If a row it needs, such as one of the shopper's orders, is being changed at that moment, the answer is 409 CONFLICT after a few seconds. Nothing has changed: the shopper is still signed in and can try again. Any other query is 422." + accountOff,
      security: [{}, { AccountSession: [] }],
      parameters: [{ name: "everywhere", in: "query", required: false, schema: { type: "string", enum: ["true"] } }, ...vendorIdempotency],
      responseDescription: "Signed out. No body.",
    }),
  },
  "/account/google/intent": {
    post: vendorOperation({
      operationId: "startShopperGoogleSignIn",
      summary: "CC-57: start shopper Google sign-in after the security check",
      description: "404 NOT_FOUND while the server setting SHOPPER_GOOGLE_SIGN_IN is unset or off, before anything else is read. Sets a signed, HttpOnly intent cookie for 10 minutes; Google returns to the page route GET /login/google/callback, which answers 303 to one fixed address: /account, /login?connect=google, or /login with error=staff-address, not-allowed, restart, cancelled or unavailable. A Google account whose address already has a shopper account is connected only after a code sent to that address." + accountOff,
      security: [], parameters: [...vendorIdempotency], body: vendorRef("ShopperGoogleIntentInput"), response: vendorRef("ShopperGoogleIntent"),
    }),
  },
  "/account/orders": {
    get: vendorOperation({
      operationId: "listShopperOrders",
      summary: "CC-57: the orders saved to the account, and those of this browser",
      description: "20 a page. Only orders that were saved to the account: never one whose address merely looks the same. A cursor that names no saved order is 404." + accountReadNotes,
      security: accountSecurity, parameters: [m3bCursor], response: vendorRef("ShopperOrderPage"),
    }),
  },
  "/account/claim-codes": {
    post: vendorOperation({
      operationId: "requestOrderClaimCode",
      summary: "CC-57: e-mail a code to the address on an order, to save that order",
      description: "The same 202 answer whether or not the reference and phone belong to an order, and whether or not it has an address; the e-mail is sent after the answer." + accountCodeNotes + accountWriteNotes,
      security: accountSecurity, parameters: [...vendorIdempotency], body: vendorRef("OrderAccessLookupInput"), status: "202", response: vendorRef("ShopperCodeIssued"),
    }),
  },
  "/account/claim-codes/{codeId}/verify": {
    post: vendorOperation({
      operationId: "claimOrderWithCode",
      summary: "CC-57: save an order with the code sent to its address",
      description: "409 CONFLICT when another account has saved it." + accountProofNotes + accountWriteNotes,
      security: accountSecurity, parameters: [vendorId("codeId"), ...vendorIdempotency], body: vendorRef("ShopperClaimCodeInput"), response: vendorRef("ShopperOrderClaim"),
    }),
  },
  "/orders/{orderId}/claim": {
    post: vendorOperation({
      operationId: "claimOrder",
      summary: "CC-57: save an order this browser can open to the account",
      description: "Besides the account, the browser must show that it can open the order by itself: with the guest session that placed it, or with the order session of its private link. An order this browser cannot open is 404, like one that does not exist. 409 CONFLICT when another account has saved it. Saving it again changes nothing." + accountWriteNotes,
      security: [{ AccountSession: [], GuestSession: [] }, { AccountSession: [], OrderSession: [] }], parameters: [vendorId("orderId"), ...vendorIdempotency], response: vendorRef("ShopperOrderClaim"),
    }),
  },
  "/orders/{orderId}/reorder": {
    post: vendorOperation({
      operationId: "reorder",
      summary: "CC-57: put the items of an earlier order in the cart, at today's price",
      description: "No account is needed: any session that may open the order can use it. The items go into the cart of the guest session (POST /session), so that session is always needed; an order session or an account session comes with it when the guest session alone cannot open the order. An order still waiting for payment is 409 ACTION_NOT_ALLOWED. Adds up to what is in stock and never changes the lines already there. An out-of-date expectedVersion is 409 VERSION_CONFLICT; a replay returns the first answer with the cart as it is now. Counts towards the cart limit. From this site only." + accountOff,
      security: [{ GuestSession: [] }, { GuestSession: [], OrderSession: [] }, { GuestSession: [], AccountSession: [] }], parameters: [vendorId("orderId"), ...vendorIdempotency], body: vendorRef("ReorderInput"), response: vendorRef("ReorderResult"),
    }),
  },
  "/account/profile": {
    get: vendorOperation({ operationId: "getShopperProfile", summary: "CC-57: the shopper's address, name and Google connection", description: accountReadNotes.trim(), security: accountSecurity, response: vendorRef("ShopperProfile") }),
    patch: vendorOperation({
      operationId: "updateShopperProfile", summary: "CC-57: change or remove the shopper's name", description: "The e-mail address cannot be changed." + accountChangeNotes,
      security: accountSecurity, parameters: [...vendorIdempotency], body: vendorRef("ShopperProfileInput"), response: vendorRef("ShopperProfile"),
    }),
  },
  "/account/addresses": {
    get: vendorOperation({ operationId: "listShopperAddresses", summary: "CC-57: the saved delivery addresses", description: accountReadNotes.trim(), security: accountSecurity, response: vendorRef("ShopperAddressList") }),
    post: vendorOperation({
      operationId: "createShopperAddress", summary: "CC-57: save a delivery address",
      description: "At most 5 (409 ACTION_NOT_ALLOWED). The first becomes the default. Checked by the rules of checkout; the delivery area and the fee are still checked at checkout. A replay returns the address saved the first time." + accountChangeNotes,
      security: accountSecurity, parameters: [...vendorIdempotency], body: vendorRef("ShopperAddressInput"), status: "201", response: vendorRef("ShopperAddress"),
    }),
  },
  "/account/addresses/{addressId}": {
    put: vendorOperation({
      operationId: "replaceShopperAddress", summary: "CC-57: replace a saved address", description: "The whole address. Another shopper's address is 404. No earlier order changes." + accountChangeNotes,
      security: accountSecurity, parameters: [vendorId("addressId"), ...vendorIdempotency], body: vendorRef("ShopperAddressInput"), response: vendorRef("ShopperAddress"),
    }),
    delete: accountNoContent({
      operationId: "removeShopperAddress", summary: "CC-57: remove a saved address", description: "When it was the default, the newest of the others becomes the default. A repeat is 404: it is already gone." + accountChangeNotes,
      security: accountSecurity, parameters: [vendorId("addressId"), ...vendorIdempotency], responseDescription: "Removed. No body.",
    }),
  },
  "/account/favorites": {
    get: vendorOperation({
      operationId: "listShopperFavorites", summary: "CC-57: the favourite products", description: "Products the shop does not show now are left out of items and come back when it shows them again." + accountReadNotes,
      security: accountSecurity, parameters: [{ name: "view", in: "query", required: false, schema: { type: "string", enum: ["ids"] } }], response: vendorRef("ShopperFavorites"),
    }),
  },
  "/account/favorites/{productId}": {
    put: accountNoContent({
      operationId: "addShopperFavorite", summary: "CC-57: save a product as a favourite", description: "At most 200 (409 ACTION_NOT_ALLOWED). A product shoppers cannot see is 404. Repeating it changes nothing." + accountChangeNotes,
      security: accountSecurity, parameters: [vendorId("productId"), ...vendorIdempotency], responseDescription: "Saved. No body.",
    }),
    delete: accountNoContent({
      operationId: "removeShopperFavorite", summary: "CC-57: remove a favourite", description: "Repeating it changes nothing." + accountChangeNotes,
      security: accountSecurity, parameters: [vendorId("productId"), ...vendorIdempotency], responseDescription: "Removed. No body.",
    }),
  },
  "/account/deletion-code": {
    post: vendorOperation({
      operationId: "requestAccountDeletionCode", summary: "CC-57: e-mail a code for deleting the account", description: "Goes to the account's own address and works for this session only." + accountCodeNotes + accountWriteNotes,
      security: accountSecurity, parameters: [...vendorIdempotency], status: "202", response: vendorRef("ShopperCodeIssued"),
    }),
  },
  "/account/deletion": {
    post: accountNoContent({
      operationId: "deleteShopperAccount", summary: "CC-57: delete the account for good",
      description: "Removes the address, name, Google connection, saved addresses, favourites and sessions. Orders stay for the tax records, with a record that they once belonged to an account that no longer exists. 409 ACTION_NOT_ALLOWED while a saved order or its refund is not finished; the message names the order. A repeat is 401 SESSION_ENDED: the account is gone." + accountProofNotes + accountWriteNotes,
      security: accountSecurity, parameters: [...vendorIdempotency], body: vendorRef("ShopperDeletionInput"), responseDescription: "Deleted. No body.",
    }),
  },
  "/vendor/statements": {
    get: vendorOperation({
      operationId: "listVendorStatements", summary: "CC-57: the months the signed-in shop has a statement for", description: "From the month of the first ledger entry to the running month. The shop always comes from the session. An unknown query is 422; expectedSellerId for another account is 409 ACCOUNT_CHANGED. Never cached.",
      parameters: [vendorExpectedSellerQuery], response: vendorRef("SellerStatementMonths"),
    }),
  },
  "/vendor/statements/{month}": {
    get: vendorOperation({
      operationId: "getVendorStatement", summary: "CC-57: one month of the signed-in shop's statement", description: "The shop always comes from the session. An unknown query is 422; expectedSellerId for another account is 409 ACCOUNT_CHANGED." + statementNotes,
      parameters: [accountMonthParameter, vendorExpectedSellerQuery], response: vendorRef("SellerStatement"),
    }),
  },
  "/vendor/statements/{month}/csv": {
    get: accountAnswer(
      vendorOperation({
        operationId: "downloadVendorStatement", summary: "CC-57: the same statement as a CSV file", description: "The shop always comes from the session. An unknown query is 422; expectedSellerId for another account is 409 ACCOUNT_CHANGED." + statementNotes,
        parameters: [accountMonthParameter, vendorExpectedSellerQuery],
      }),
      "200", statementCsv,
    ),
  },
  "/staff/vendors/{sellerId}/statements/{month}/csv": {
    get: accountAnswer(
      staffVendorOperation(["ADMIN", "FINANCE"], {
        operationId: "downloadStaffVendorStatement", summary: "CC-57: a shop's monthly statement as a CSV file, for staff", description: "Needs payouts.read (ADMIN and FINANCE; 403 for other roles). The same file as the shop's own. An unknown shop and BeautyBOX's own shop are 404." + statementNotes,
        parameters: [vendorId("sellerId"), accountMonthParameter],
      }),
      "200", statementCsv,
    ),
  },
});
schemas.Error.properties.reason.description +=
  " CC-57: shopper accounts use PROOF_REJECTED (a wrong, used or expired code) and SESSION_ENDED (sign in again) in the same way.";
contract.info.version = "1.2.21";
contract.info.description +=
  "\n\nv1.2.21: CC-57 adds optional shopper accounts, off by default (shopperAccountsEnabled): the AccountSession cookie; POST /account/codes; GET, POST and DELETE /account/session; POST /account/google/intent; GET /account/orders; POST /account/claim-codes and its verify; POST /orders/{orderId}/claim and /orders/{orderId}/reorder; GET and PATCH /account/profile; the /account/addresses and /account/favorites routes; and POST /account/deletion-code and /account/deletion. It also adds the shops' monthly statements: GET /vendor/statements, /vendor/statements/{month} and its csv, and GET /staff/vendors/{sellerId}/statements/{month}/csv. Guest checkout is unchanged and never needs an account. Everything is additive.";

// CC-58 (Phase 2 M4b, DR-203 and DR-204): return requests and verified reviews. Two switches of their own, both off
// by default: returnRequestsEnabled and reviewsEnabled. A request moves no money: the refund comes from the return
// that staff record (CC-53), which now names the request. Everything is additive.
const returnRequestStates = ["REQUESTED", "APPROVED", "COMPLETED", "DECLINED", "CANCELLED"];
const returnedLine = {
  orderLineId: m3bUuid,
  title: { type: "string" },
  attributes: { type: "object", additionalProperties: { type: "string" } },
  quantity: m3bInt(1),
};
const returnRequestProperties = {
  id: m3bUuid,
  orderId: m3bUuid,
  reason: returnReasonEnum,
  sealed: { type: "boolean", description: "What the shopper said. It matters only for a change of mind." },
  details: { type: "string", maxLength: 500, description: "The shopper's own words, as plain text; empty when there are none. They may be personal." },
  state: { type: "string", enum: returnRequestStates, description: "REQUESTED and APPROVED are open. DECLINED also covers an approved request that staff closed." },
  staffMessage: m3bNullable({ type: "string", maxLength: 300, description: "What staff wrote to the shopper, as plain text." }),
  version: m3bVersion,
  createdAt: m3bTime,
  updatedAt: m3bTime,
  lines: { type: "array", minItems: 1, items: m3bObject([...Object.keys(returnedLine), "recordedQuantity"], { ...returnedLine, recordedQuantity: { ...m3bInt(0), description: "How many staff have recorded as returned for this request." } }) },
  estimate: m3bNullable(vendorRef("ReturnEstimate")),
};
const reviewKind = { type: "string", enum: ["PRODUCT", "SHOP"] };
const reviewStars = { type: "integer", minimum: 1, maximum: 5 };
const reviewRatingState = { type: "string", enum: ["COUNTED", "HELD", "HIDDEN"], description: "COUNTED: it is part of the rating. HELD: staff look at it first. HIDDEN: staff took it away." };
const reviewTextState = { type: "string", enum: ["NONE", "PENDING", "PUBLISHED", "HIDDEN"], description: "NONE: only stars. PENDING: staff read the words before others do." };
const reviewText = m3bNullable({ type: "string", maxLength: 1000 });
const reviewName = m3bNullable({ type: "string", maxLength: 40 });
const reviewProperties = {
  reviewId: m3bUuid, kind: reviewKind, stars: reviewStars, body: reviewText, displayName: reviewName,
  ratingState: reviewRatingState, textState: reviewTextState, version: m3bVersion, createdAt: m3bTime, updatedAt: m3bTime,
};
const reviewDecisions = ["PUBLISH_TEXT", "HIDE_TEXT", "HIDE_REVIEW", "RESTORE", "KEEP"];
const reviewReportReasons = ["NOT_ABOUT_PRODUCT", "OFFENSIVE", "PRIVATE_INFORMATION", "LOOKS_FAKE", "OTHER"];
const reviewable = {
  title: { type: "string" },
  canReview: { type: "boolean" },
  refusal: m3bNullable({ type: "string", enum: ["NOT_DELIVERED", "TOO_LATE", "RETURNED", "OWN_SHOP", "ALREADY_REVIEWED"], description: "Why it cannot be reviewed now; null when it can. TOO_LATE: more than 90 days after the delivery. RETURNED: sent back after a change of mind." }),
  review: m3bNullable(vendorRef("Review")),
  expectedVersion: m3bNullable({ ...m3bVersion, description: "What the next PUT must send. After a removal it is the version of the row that stays." }),
};
Object.assign(schemas, {
  ReturnEstimate: m3bObject(["itemsRwf", "deliveryRefundRwf", "maxCollectionFeeRwf", "minRefundRwf", "maxRefundRwf"], {
    itemsRwf: { ...m3bRwf, description: "What was paid for the units still to be recorded." },
    deliveryRefundRwf: { ...m3bRwf, description: "The delivery fee, paid back once per order when the reason is not a change of mind." },
    maxCollectionFeeRwf: { ...m3bRwf, description: "The most the shopper pays for the collection after a change of mind; otherwise 0." },
    minRefundRwf: m3bRwf,
    maxRefundRwf: m3bRwf,
  }, "CC-58: what an open request would give back, for the reason the shopper gave. Staff confirm the amount after the check. null once the request is closed."),
  ReturnRequest: m3bObject(Object.keys(returnRequestProperties), returnRequestProperties, "CC-58: one request to send items back."),
  StaffReturnRequest: m3bObject([...Object.keys(returnRequestProperties), "orderReference", "decidedByStaffId", "recordedRefundRwf"], {
    ...returnRequestProperties, orderReference: { type: "string" }, decidedByStaffId: m3bNullable(m3bUuid),
    recordedRefundRwf: { ...m3bRwf, description: "The refunds of the returns recorded for this request so far. For staff only: a shopper is told no amount before Finance has approved it." },
  }, "CC-58: the same request, for staff."),
  ReturnOptions: m3bObject(["orderId", "currency", "canAsk", "askBy", "deliveryRefundRwf", "maxCollectionFeeRwf", "lines", "requests"], {
    orderId: m3bUuid,
    currency: { type: "string", enum: ["RWF"] },
    canAsk: { type: "boolean", description: "False while returnRequestsEnabled is off, after the 7 days, after 5 requests, and when nothing is left to return." },
    askBy: m3bNullable({ ...m3bTime, description: "The last moment to ask; null before the delivery is confirmed." }),
    deliveryRefundRwf: { ...m3bRwf, description: "Added to the refund when the items are faulty, damaged, wrong or expired and asked for now." },
    maxCollectionFeeRwf: { ...m3bRwf, description: "The most the collection can cost the shopper after a change of mind." },
    lines: {
      type: "array",
      items: m3bObject([...Object.keys(returnedLine), "requestableQuantity", "valueRwf"], {
        ...returnedLine,
        requestableQuantity: { ...m3bInt(0), description: "0 for every line while canAsk is false." },
        valueRwf: { type: "array", items: m3bRwf, description: "The value of 1, 2, ... units back, up to requestableQuantity." },
      }),
    },
    requests: { type: "array", maxItems: 5, items: vendorRef("ReturnRequest"), description: "The newest first." },
  }, "CC-58: what can still be sent back, until when, and every request so far."),
  ReturnRequestInput: m3bObject(["reason", "sealed", "lines", "details"], {
    reason: returnReasonEnum,
    sealed: { type: "boolean", description: "A change of mind is accepted only for an unopened, sealed item (409 ACTION_NOT_ALLOWED otherwise)." },
    lines: { type: "array", minItems: 1, maxItems: 100, items: vendorRef("ReturnLineInput"), description: "Each order line once, at most its requestableQuantity." },
    details: { type: "string", maxLength: 2000, description: "May be empty. Invisible characters are removed; more than 500 characters after that is 422." },
  }),
  ReturnDecisionInput: m3bObject(["decision", "message", "expectedVersion"], {
    decision: { type: "string", enum: ["APPROVE", "DECLINE", "CLOSE"], description: "APPROVE and DECLINE answer a REQUESTED request. CLOSE ends an APPROVED one whose items were not accepted or never came." },
    message: { type: "string", maxLength: 1000, description: "Shown to the shopper on the order. Needed for DECLINE and CLOSE, may be empty for APPROVE. More than 300 characters once cleaned is 422." },
    expectedVersion: m3bVersion,
  }),
  StaffReturnRequestPage: m3bObject(["items", "nextCursor"], {
    items: { type: "array", maxItems: 50, items: vendorRef("StaffReturnRequest"), description: "The oldest first; with a closed state as the filter, the newest first." },
    nextCursor: m3bNullable(m3bUuid),
  }),
  Review: m3bObject(Object.keys(reviewProperties), reviewProperties, "CC-58: the shopper's own review."),
  ReviewableOrder: m3bObject(["orderId", "products", "shops"], {
    orderId: m3bUuid,
    products: { type: "array", items: m3bObject(["orderLineId", "shopName", ...Object.keys(reviewable)], { orderLineId: m3bUuid, shopName: { type: "string" }, ...reviewable }) },
    shops: { type: "array", items: m3bObject(["vendorOrderId", ...Object.keys(reviewable)], { vendorOrderId: m3bUuid, ...reviewable }) },
  }, "CC-58: the products and the shops of one order, and what the shopper wrote about each."),
  ReviewInput: m3bObject(["stars", "expectedVersion"], {
    stars: reviewStars,
    body: { type: "string", maxLength: 4000, description: "Invisible characters are removed; more than 1,000 characters after that is 422, and so are phone numbers, e-mail addresses, links and order numbers. Left out or empty: only stars." },
    displayName: { type: "string", maxLength: 200, description: "The name others see, at most 40 characters once cleaned, with the same checks. Left out or empty: no name." },
    expectedVersion: m3bNullable({ ...m3bVersion, description: "The expectedVersion of GET; null for a first review." }),
  }),
  PublicReviews: m3bObject(["ratingCount", "ratingAverage", "items", "nextCursor"], {
    ratingCount: { ...m3bInt(0), description: "Customers whose review counts: each customer once." },
    ratingAverage: m3bNullable({ type: "number", minimum: 1, maximum: 5, description: "One decimal place." }),
    items: {
      type: "array", maxItems: 10, description: "The newest first.",
      items: m3bObject(["reviewId", "stars", "displayName", "body", "month", "label"], {
        reviewId: { ...m3bUuid, description: "For reporting it." },
        stars: reviewStars,
        displayName: reviewName,
        body: { ...reviewText, description: "null, like the name, until staff have published the words." },
        month: { type: "string", pattern: "^\\d{4}-(0[1-9]|1[0-2])$", description: "YYYY-MM in Kigali. Never an exact time." },
        label: { type: "string", enum: ["Verified purchase"] },
      }),
    },
    nextCursor: m3bNullable(m3bUuid),
  }, "CC-58: what everybody sees. Nothing leads back to the order or the shopper."),
  ReviewReportInput: m3bObject(["reason"], { reason: { type: "string", enum: reviewReportReasons } }),
  ReviewReportResult: m3bObject(["reviewId", "kind", "received"], { reviewId: m3bUuid, kind: reviewKind, received: { type: "boolean", const: true } }),
  StaffReview: m3bObject([...Object.keys(reviewProperties), "flag", "removed", "about", "orderReference", "openReports", "reportReasons", "decisions"], {
    ...reviewProperties,
    flag: m3bNullable({ type: "string", enum: ["SELLER"], description: "SELLER: written by somebody who has a shop here." }),
    removed: { type: "boolean", description: "The shopper removed it; the words and the name are gone." },
    about: m3bObject(["title", "shopName"], { title: { type: "string" }, shopName: { type: "string" } }),
    orderReference: { type: "string" },
    openReports: m3bInt(0),
    reportReasons: { type: "array", items: { type: "string", enum: reviewReportReasons }, description: "Of the open reports, each reason once." },
    decisions: { type: "array", items: { type: "string", enum: reviewDecisions }, description: "What staff can decide now. Empty for a removed review." },
  }),
  StaffReviewPage: m3bObject(["items", "nextCursor"], {
    items: { type: "array", maxItems: 50, items: vendorRef("StaffReview") },
    nextCursor: m3bNullable({ type: "string", description: "Opaque. Send it back as cursor with the same filter." }),
  }),
  ReviewDecisionInput: m3bObject(["decision", "reason", "expectedVersion"], {
    decision: { type: "string", enum: reviewDecisions, description: "PUBLISH_TEXT and HIDE_TEXT are about the words, HIDE_REVIEW and RESTORE about the whole review. KEEP leaves a held review as it is and only closes its reports. Any decision closes the open reports." },
    reason: { ...m3bReason, description: "Trimmed; recorded in the audit trail. A phone number or a similar identifier is refused." },
    expectedVersion: m3bVersion,
  }),
  DecidedReview: m3bObject(["reviewId", "kind", "ratingState", "textState", "version"], {
    reviewId: m3bUuid, kind: reviewKind, ratingState: reviewRatingState, textState: reviewTextState, version: m3bVersion,
  }),
});
schemas.RecordReturnInput.properties.returnRequestId = {
  type: "string", format: "uuid",
  description: "CC-58: the open return request of this order that the return answers. The 7 days are then counted to the day the shopper asked. Each line must be in the request and at most what is still to be recorded of it. The request is completed when nothing of it is left. A request that is closed or of another order is refused. Reason, sealed and quantities may differ from what the shopper wrote.",
};
const orderViewerSecurity = [{ GuestSession: [] }, { OrderSession: [] }, { AccountSession: [] }];
const keyNotes = " A missing or malformed Idempotency-Key is 400; the same key with another request is 409 IDEMPOTENCY_CONFLICT. From this site only (403).";
const returnOffNotes = " While returnRequestsEnabled is off this is 404 NOT_FOUND, before anything else is read, unless somebody has already asked for a return";
const orderOpenNotes = " An order this browser cannot open is 404, like one that does not exist.";
const orderActionNotes = " Shares the limit of 20 order actions per network address in 10 minutes (429 RATE_LIMITED).";
const busyNotes = " 409 CONFLICT when the order is being changed at that moment; nothing has changed, so try again.";
const reviewBusyNotes = " 409 CONFLICT when the product, the shop or the order is being changed at that moment; nothing has changed, so try again.";
const reviewOffNotes = " 404 NOT_FOUND while reviewsEnabled is off, before anything else is read.";
const ownReviewNotes = " The order must be saved to the account: any other order, line or shop is 404. Needs a signed-in shopper: 401 UNAUTHORIZED with the reason SESSION_ENDED otherwise." + reviewOffNotes + " It is 404 while shopperAccountsEnabled is off, too.";
const publicReviewNotes = " 10 a page. An unknown cursor is 400 VALIDATION_ERROR. May be cached for 30 seconds (public)." + reviewOffNotes;
const reviewTargetOperations = (subject, name) => ({
  put: vendorOperation({
    operationId: `save${name}Review`,
    summary: `CC-58: write or change the review of ${subject}`,
    description: "Only what was delivered can be reviewed, for 90 days after the delivery: 409 ACTION_NOT_ALLOWED otherwise, with the reason in the message. The stars count at once; the words show after staff have read them, also after a change. The review of a shopper who has a shop here is held until staff have looked at it. An out-of-date expectedVersion is 409 VERSION_CONFLICT." + reviewBusyNotes + keyNotes + " Shares the limit of 60 account changes per session in 10 minutes (429)." + ownReviewNotes,
    security: accountSecurity, parameters: [vendorId("orderId"), vendorId("targetId"), ...vendorIdempotency], body: vendorRef("ReviewInput"), response: vendorRef("Review"),
  }),
  delete: accountNoContent({
    operationId: `remove${name}Review`,
    summary: `CC-58: remove the shopper's own review of ${subject}`,
    description: "Also after the 90 days. The words and the name are erased and the stars no longer count. Repeating it changes nothing." + reviewBusyNotes + keyNotes + " Shares the limit of 60 account changes per session in 10 minutes (429)." + ownReviewNotes,
    security: accountSecurity, parameters: [vendorId("orderId"), vendorId("targetId"), ...vendorIdempotency], responseDescription: "Removed. No body.",
  }),
});
Object.assign(contract.paths, {
  "/orders/{orderId}/return-requests": {
    get: vendorOperation({
      operationId: "getReturnOptions",
      summary: "CC-58: what of an order can still be returned, and its return requests",
      description: "For everybody who can open the order." + orderOpenNotes + " 600 requests per network address in 10 minutes (429). Never cached." + returnOffNotes + " on this order.",
      security: orderViewerSecurity, parameters: [vendorId("orderId")], response: vendorRef("ReturnOptions"),
    }),
    post: vendorOperation({
      operationId: "createReturnRequest",
      summary: "CC-58: ask to return items of a delivered order",
      description: "It moves no money: staff answer, and record what comes back. 409 ACTION_NOT_ALLOWED before the delivery is confirmed, after 7 days, for a change of mind about an opened item, and from the sixth request on one order. Too many units, or a line of another order, is 422 with a field error. While the request is open, a marketplace shop's earnings from this order are not paid out." + busyNotes + keyNotes + orderActionNotes + orderOpenNotes + " 404 NOT_FOUND while returnRequestsEnabled is off, before anything else is read.",
      security: orderViewerSecurity, parameters: [vendorId("orderId"), ...vendorIdempotency], body: vendorRef("ReturnRequestInput"), status: "201", response: vendorRef("ReturnRequest"),
    }),
  },
  "/orders/{orderId}/return-requests/{requestId}/cancel": {
    post: vendorOperation({
      operationId: "cancelReturnRequest",
      summary: "CC-58: cancel an open return request",
      description: "Needs no body. 409 ACTION_NOT_ALLOWED once it is closed, or once a part of it has been recorded. Cancelling it again changes nothing." + busyNotes + keyNotes + orderActionNotes + orderOpenNotes + returnOffNotes + " on this order.",
      security: orderViewerSecurity, parameters: [vendorId("orderId"), vendorId("requestId"), ...vendorIdempotency], response: vendorRef("ReturnRequest"),
    }),
  },
  "/staff/return-requests": {
    get: staffVendorOperation(["ADMIN", "OPERATIONS", "SUPPORT"], {
      operationId: "listReturnRequests",
      summary: "CC-58: the shoppers' return requests, the oldest first and closed ones the newest first",
      description: "Needs orders.readContact, because the shopper's words may be personal (403 for other roles). The oldest first; with state COMPLETED, DECLINED or CANCELLED the newest first. 25 a page unless limit says otherwise. An unknown filter is 422; a cursor that names no request is 404. Never cached." + returnOffNotes + " on any order.",
      parameters: [{ name: "state", in: "query", required: false, schema: { type: "string", enum: returnRequestStates } }, { name: "orderId", in: "query", required: false, schema: m3bUuid }, m3bCursor, m3bLimit],
      response: vendorRef("StaffReturnRequestPage"),
    }),
  },
  "/staff/return-requests/{requestId}/decision": {
    post: staffVendorOperation(["ADMIN", "OPERATIONS"], {
      operationId: "decideReturnRequest",
      summary: "CC-58: approve, decline or close a return request",
      description: "It moves no money: recordOrderReturn with returnRequestId does, and completes the request. An out-of-date expectedVersion is 409 VERSION_CONFLICT; a decision the state does not allow is 409 ACTION_NOT_ALLOWED. The shopper gets an e-mail when the order has an address." + busyNotes + keyNotes + " 60 decisions per staff member in 10 minutes (429)." + returnOffNotes + " on any order.",
      parameters: [vendorId("requestId"), ...vendorIdempotency], body: vendorRef("ReturnDecisionInput"), response: vendorRef("ReturnRequest"),
    }),
  },
  "/orders/{orderId}/reviews": {
    get: vendorOperation({
      operationId: "getOrderReviews",
      summary: "CC-58: what of an order the shopper can review, and what they wrote",
      description: "120 requests per session in 10 minutes (429). Never cached." + ownReviewNotes,
      security: accountSecurity, parameters: [vendorId("orderId")], response: vendorRef("ReviewableOrder"),
    }),
  },
  "/orders/{orderId}/reviews/products/{targetId}": reviewTargetOperations("one product of an order (targetId is its orderLineId)", "Product"),
  "/orders/{orderId}/reviews/shops/{targetId}": reviewTargetOperations("one shop of an order (targetId is its vendorOrderId)", "Shop"),
  "/catalog/products/{slug}/reviews": {
    get: vendorOperation({
      operationId: "listProductReviews",
      summary: "CC-58: the reviews of a product",
      description: "Only reviews that count. A product shoppers cannot see is 404." + publicReviewNotes,
      security: [], parameters: [{ name: "slug", in: "path", required: true, schema: { type: "string" } }, { name: "cursor", in: "query", required: false, schema: { type: "string" } }], response: vendorRef("PublicReviews"),
    }),
  },
  "/shops/{slug}/reviews": {
    get: vendorOperation({
      operationId: "listShopReviews",
      summary: "CC-58: the reviews of a shop",
      description: "Only reviews that count. A shop nobody can buy from now, also a paused one, is 404." + publicReviewNotes,
      security: [], parameters: [{ name: "slug", in: "path", required: true, schema: m3b2ShopSlug }, { name: "cursor", in: "query", required: false, schema: { type: "string" } }], response: vendorRef("PublicReviews"),
    }),
  },
  "/reviews/{reviewId}/reports": {
    post: vendorOperation({
      operationId: "reportReview",
      summary: "CC-58: report a review to staff",
      description: "Needs no session. It puts the review in front of staff and changes nothing else. A second report of the same review from the same network address gets the same answer and is not kept. A review that is not public is 404." + keyNotes + " 10 reports per network address in 10 minutes (429)." + reviewOffNotes,
      security: [], parameters: [vendorId("reviewId"), ...vendorIdempotency], body: vendorRef("ReviewReportInput"), response: vendorRef("ReviewReportResult"),
    }),
  },
  "/staff/reviews": {
    get: staffVendorOperation(["ADMIN", "OPERATIONS", "SUPPORT"], {
      operationId: "listStaffReviews",
      summary: "CC-58: the reviews staff have to look at, or all of them",
      description: "Needs reviews.moderate (403 for other roles). WAITING (the default): words to read and held reviews, the oldest first. REPORTED: the one reported first comes first. ALL: the newest first, removed ones too. 25 a page unless limit says otherwise. An unknown filter is 422; a malformed cursor is 400. Never cached." + reviewOffNotes,
      parameters: [{ name: "filter", in: "query", required: false, schema: { type: "string", enum: ["WAITING", "REPORTED", "ALL"] } }, { name: "cursor", in: "query", required: false, schema: { type: "string", maxLength: 200 } }, m3bLimit],
      response: vendorRef("StaffReviewPage"),
    }),
  },
  "/staff/reviews/{reviewId}/decision": {
    post: staffVendorOperation(["ADMIN", "OPERATIONS", "SUPPORT"], {
      operationId: "decideReview",
      summary: "CC-58: publish or hide the words of a review, or hide or restore the review",
      description: "An out-of-date expectedVersion is 409 VERSION_CONFLICT; a decision that is not among the review's decisions now is 409 ACTION_NOT_ALLOWED." + reviewBusyNotes + keyNotes + " 120 decisions per staff member in 10 minutes (429)." + reviewOffNotes,
      parameters: [vendorId("reviewId"), ...vendorIdempotency], body: vendorRef("ReviewDecisionInput"), response: vendorRef("DecidedReview"),
    }),
  },
});
contract.info.version = "1.2.22";
contract.info.description +=
  "\n\nv1.2.22: CC-58 adds return requests and verified reviews, both off by default (returnRequestsEnabled, reviewsEnabled). Returns: GET and POST /orders/{orderId}/return-requests, its cancel, GET /staff/return-requests and its decision; RecordReturnInput gains the optional returnRequestId. Reviews: GET /orders/{orderId}/reviews; PUT and DELETE of a product's or a shop's review; GET /catalog/products/{slug}/reviews and /shops/{slug}/reviews; POST /reviews/{reviewId}/reports; GET /staff/reviews and its decision. A guest can ask for a return; only a signed-in shopper can write a review. Everything is additive.";

// CC-59 (Phase 2 M4, DR-208): Finance records what BeautyBOX has paid a shopper directly, and staff see who gets no e-mail.
schemas.StaffReturnRequest.required.push("hasEmail");
schemas.StaffReturnRequest.properties.hasEmail = { type: "boolean", description: "CC-59: false when the order has no e-mail address: the shopper then sees our answer only on the order page." };
Object.assign(schemas, {
  DirectRefundInput: m3bObject(["reference", "note"], {
    reference: { type: "string", minLength: 1, maxLength: 120, description: "The transfer reference from the bank or mobile money statement; never a phone number." },
    note: { type: "string", minLength: 1, maxLength: 500 },
  }, "CC-59: the money BeautyBOX sent. The amount is always the whole of what is owed."),
  DirectRefund: m3bObject(["id", "orderId", "orderReference", "currency", "amountRwf", "reason", "createdAt", "payment"], {
    id: { ...m3bUuid, description: "The refund obligation." }, orderId: m3bUuid, orderReference: { type: "string" }, currency: { type: "string", const: "RWF" }, amountRwf: m3bRwf,
    reason: { type: "string", description: "Why the refund case was opened." }, createdAt: { type: "string", format: "date-time" },
    payment: m3bNullable(m3bObject(["reference", "note", "recordedAt"], { reference: { type: "string" }, note: { type: "string" }, recordedAt: { type: "string", format: "date-time" } }, "null until the payment is recorded.")),
  }, "CC-59: what BeautyBOX pays a shopper itself, outside pawaPay, because the payment can no longer refund it."),
});
Object.assign(contract.paths, {
  "/staff/refund-obligations/{obligationId}/payment": {
    post: staffVendorOperation(["ADMIN", "FINANCE"], {
      operationId: "recordDirectRefund",
      summary: "CC-59: record that BeautyBOX has paid a shopper directly",
      description: "Needs refunds.approve (ADMIN and FINANCE; 403 for other roles). Only for what BeautyBOX pays itself; any other id is 404. Recorded once, for the whole amount: a second time is 409 ACTION_NOT_ALLOWED. Audited; it never moves money." + keyNotes,
      parameters: [vendorId("obligationId"), ...vendorIdempotency], body: vendorRef("DirectRefundInput"), response: vendorRef("DirectRefund"),
    }),
  },
});
contract.info.version = "1.2.23";
contract.info.description +=
  "\n\nv1.2.23: CC-59 adds POST /staff/refund-obligations/{obligationId}/payment, with which Finance records that BeautyBOX has paid a shopper directly what the payment could no longer refund, and hasEmail on StaffReturnRequest. While returnRequestsEnabled is off, the return routes now go on once somebody has asked for a return, also after the last request is closed. Everything is additive.";

// CC-60 (Phase 2, DR-213): a seller moves the shop's pickup address with an e-mailed code, and BeautyBOX
// Operations confirms the move. The address stays as it is until Operations confirms.
const pickupAddressFields = {
  label: { type: "string", minLength: 2, maxLength: 80 },
  addressText: { type: "string", minLength: 5, maxLength: 240 },
  lat: { type: "number", minimum: -2.9, maximum: -1.0 },
  lng: { type: "number", minimum: 28.8, maximum: 31.0 },
};
const pickupAddressNotes =
  " Only the owner of an APPROVED shop (403 FORBIDDEN otherwise). The address must be new (409 ACTION_NOT_ALLOWED when it is the current one or when another request is already waiting), asked against the current version of the shop's pickup point (409 VERSION_CONFLICT) and inside the delivery area (422 OUTSIDE_COVERAGE). Opening hours are not part of it.";
schemas.VendorStepUpIssueInput.properties.action.enum.push("VENDOR_PICKUP_ADDRESS");
schemas.VendorStepUpIssueInput.properties.expectedVersion = {
  ...m3bVersion,
  description: "CC-60: required with action VENDOR_PICKUP_ADDRESS and refused with the other actions. The version of the shop's pickup address (PickupAddress.current.version) the seller is looking at.",
};
schemas.VendorStepUpIssueInput.properties.address = {
  type: "object",
  additionalProperties: false,
  required: ["label", "addressText", "lat", "lng"],
  properties: structuredClone(pickupAddressFields),
  description: "CC-60: required with action VENDOR_PICKUP_ADDRESS and refused with the other actions. The exact new address the code is tied to.",
};
contract.paths["/vendor/step-up"].post.description +=
  " CC-60: action VENDOR_PICKUP_ADDRESS e-mails a code bound to one exact new pickup address (address) and the version it was asked against (expectedVersion)." + pickupAddressNotes + " The same one-minute wait and limits apply.";
Object.assign(schemas, {
  PickupAddressPoint: m3bObject(["label", "addressText", "lat", "lng", "version"], {
    ...structuredClone(pickupAddressFields),
    version: { ...m3bVersion, description: "Changes every time the pickup address is moved. Every delivery quote made from the old address stops working then." },
  }, "CC-60: where riders collect the shop's orders."),
  PickupAddressRequest: m3bObject(["id", "label", "addressText", "lat", "lng", "state", "decisionNote", "decidedAt", "version", "createdAt"], {
    id: m3bUuid, ...structuredClone(pickupAddressFields),
    state: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED", "CANCELLED"], description: "PENDING waits for BeautyBOX. APPROVED and REJECTED are decided by Operations; CANCELLED is withdrawn by the owner." },
    decisionNote: m3bNullable({ type: "string", description: "The reason Operations gave. Shown to the shop's owner." }),
    decidedAt: m3bNullable(m3bTime),
    version: m3bVersion,
    createdAt: m3bTime,
  }, "CC-60: one request to move the pickup address."),
  VendorPickupAddress: m3bObject(["current", "pending", "lastDecision"], {
    current: m3bNullable(vendorRef("PickupAddressPoint")),
    pending: m3bNullable({ ...vendorRef("PickupAddressRequest"), description: "The request waiting for BeautyBOX. At most one." }),
    lastDecision: m3bNullable({ ...vendorRef("PickupAddressRequest"), description: "The last request Operations decided, kept so the shop can read a refusal and its reason." }),
  }, "CC-60: the signed-in shop's pickup address and where a request to move it stands."),
  VendorPickupAddressInput: m3bObject(["expectedVersion", "address", "stepUp"], {
    expectedSellerId: structuredClone(vendorExpectedSeller),
    expectedVersion: { ...m3bVersion, description: "The PickupAddressPoint.version the seller is looking at, the one the code was issued for." },
    address: { type: "object", additionalProperties: false, required: ["label", "addressText", "lat", "lng"], properties: structuredClone(pickupAddressFields) },
    stepUp: m3bObject(["challengeId", "code"], {
      challengeId: m3bUuid,
      code: { type: "string", pattern: "^[0-9]{6}$" },
    }, "The code from POST /vendor/step-up with action VENDOR_PICKUP_ADDRESS, for exactly this address and version. Spent by this request."),
  }, "CC-60: ask BeautyBOX to move the pickup address."),
  VendorPickupAddressCancelInput: m3bObject(["changeId", "expectedVersion"], {
    expectedSellerId: structuredClone(vendorExpectedSeller),
    changeId: m3bUuid,
    expectedVersion: { ...m3bVersion, description: "The request's own version." },
  }, "CC-60: withdraw a request BeautyBOX has not decided."),
  StaffPickupAddressRequest: m3bObject(["id", "label", "addressText", "lat", "lng", "state", "decisionNote", "decidedAt", "version", "createdAt", "baseVersion", "stale"], {
    id: m3bUuid, ...structuredClone(pickupAddressFields),
    state: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED", "CANCELLED"] },
    decisionNote: m3bNullable({ type: "string" }),
    decidedAt: m3bNullable(m3bTime),
    version: { ...m3bVersion, description: "Sent back as expectedVersion with the decision." },
    createdAt: m3bTime,
    baseVersion: { ...m3bVersion, description: "The version of the shop's pickup address the shop asked against." },
    stale: { type: "boolean", description: "True when the pickup address has changed since: the request can only be sent back." },
  }, "CC-60: a request waiting for Operations."),
  StaffPickupAddress: m3bObject(["current", "pending", "lastDecision", "openOrders"], {
    current: m3bNullable(vendorRef("PickupAddressPoint")),
    pending: m3bNullable(vendorRef("StaffPickupAddressRequest")),
    lastDecision: m3bNullable(vendorRef("PickupAddressRequest")),
    openOrders: { ...m3bInt(0), description: "Paid orders of this shop that nobody has collected yet. The goods may still be at the old address." },
  }, "CC-60: the shop's pickup address and the request to move it, for staff."),
  StaffPickupAddressDecisionInput: m3bObject(["expectedVersion", "decision", "reason"], {
    expectedVersion: { ...m3bVersion, description: "The request's own version." },
    decision: { type: "string", enum: ["APPROVE", "REJECT"] },
    reason: m3bReason,
  }, "CC-60: confirm the move or send it back."),
});
Object.assign(contract.paths, {
  "/vendor/pickup-address": {
    get: vendorOperation({
      operationId: "getVendorPickupAddress",
      summary: "CC-60: the shop's pickup address and any request to move it",
      description: "The shop comes from the session. Any member of the shop may read it; only the owner may ask to move it." + " A different expectedSellerId returns 409 ACCOUNT_CHANGED.",
      parameters: [structuredClone(vendorExpectedSellerQuery)],
      response: vendorRef("VendorPickupAddress"),
    }),
    post: vendorOperation({
      operationId: "requestVendorPickupAddressChange",
      summary: "CC-60: ask BeautyBOX to move the shop's pickup address",
      description:
        "Needs the e-mailed code from POST /vendor/step-up with action VENDOR_PICKUP_ADDRESS, for exactly this address and version (401 UNAUTHORIZED with the reason PROOF_REJECTED for a wrong, expired, spent or other-address code; five wrong guesses use the code up). Idempotent: repeating the same request with the same Idempotency-Key returns the same request without spending a second code. Creates a PENDING request and e-mails the shop's owners and contact address. Nothing changes for shoppers or riders until Operations confirms: the current address stays in use." +
        pickupAddressNotes,
      parameters: vendorIdempotency,
      body: vendorRef("VendorPickupAddressInput"),
      status: "201",
      responseDescription: "The request, waiting for BeautyBOX.",
      response: vendorRef("PickupAddressRequest"),
    }),
  },
  "/vendor/pickup-address/cancel": {
    post: vendorOperation({
      operationId: "cancelVendorPickupAddressChange",
      summary: "CC-60: withdraw a request to move the pickup address",
      description: "Only the owner. No code is needed, because it changes nothing live. Versioned (409 VERSION_CONFLICT) and idempotent. A request that Operations has already decided is 409 ACTION_NOT_ALLOWED; another shop's request is 404.",
      parameters: vendorIdempotency,
      body: vendorRef("VendorPickupAddressCancelInput"),
      response: vendorRef("PickupAddressRequest"),
    }),
  },
  "/staff/vendors/{sellerId}/pickup-address": {
    get: staffVendorOperation(["ADMIN", "OPERATIONS", "FINANCE", "SUPPORT"], {
      operationId: "getStaffVendorPickupAddress",
      summary: "CC-60: a shop's pickup address and the request to move it",
      description: "Needs vendors.read (all four roles). A malformed id, an unknown id and the BeautyBOX seller are all 404.",
      parameters: [vendorId("sellerId")],
      response: vendorRef("StaffPickupAddress"),
    }),
  },
  "/staff/vendors/{sellerId}/pickup-address/{changeId}/decision": {
    post: staffVendorOperation(staffReviewers, {
      operationId: "decideStaffVendorPickupAddress",
      summary: "CC-60: confirm a shop's new pickup address, or send it back",
      description:
        "Needs vendors.approve (ADMIN and OPERATIONS; 403 for other roles). Versioned (409 VERSION_CONFLICT) and idempotent; a reason is required. Confirming updates the shop's one pickup point in place and raises its version, which ends every delivery quote made from the old address at payment; orders already paid keep the origin they were quoted from. A request already decided or withdrawn is 409 ACTION_NOT_ALLOWED, and so is a request that was asked against an older version of the pickup address (it can only be sent back). The shop's owners and contact address are e-mailed. Audited with the reason." + keyNotes,
      parameters: [vendorId("sellerId"), vendorId("changeId"), ...vendorIdempotency],
      body: vendorRef("StaffPickupAddressDecisionInput"),
      response: vendorRef("StaffPickupAddress"),
    }),
  },
});
contract.info.version = "1.2.24";
contract.info.description +=
  "\n\nv1.2.24: CC-60 adds the pickup-address move. A seller asks with an e-mailed code (POST /vendor/step-up with action VENDOR_PICKUP_ADDRESS, then GET and POST /vendor/pickup-address and POST /vendor/pickup-address/cancel); BeautyBOX Operations confirms or sends it back (GET /staff/vendors/{sellerId}/pickup-address and POST its decision). Everything is additive.";

// CC-61 (Phase 2, DR-214): the owner of an approved shop pauses it and opens it again. A paused shop is hidden from
// shoppers and takes no new order; orders shoppers have already paid for go on. A pause BeautyBOX set cannot be
// undone here.
const shopStatusNotes =
  " Only the owner of an APPROVED shop (403 FORBIDDEN otherwise, also for a suspended or closed shop). The shop is the session's; a different expectedSellerId returns 409 ACCOUNT_CHANGED.";
Object.assign(schemas, {
  VendorShopStatus: m3bObject(["state", "version"], {
    state: { type: "string", enum: ["OPEN", "PAUSED"], description: "PAUSED hides the shop from shoppers. It says nothing about who paused it: only a pause the owner made can be undone with POST /vendor/shop-status." },
    version: { ...m3bVersion, description: "The shop's version. Send it back with the change." },
  }, "CC-61: whether the signed-in shop is open to shoppers."),
  VendorShopStatusInput: m3bObject(["expectedVersion", "state"], {
    expectedSellerId: structuredClone(vendorExpectedSeller),
    expectedVersion: { ...m3bVersion, description: "The VendorShopStatus.version the owner is looking at." },
    state: { type: "string", enum: ["OPEN", "PAUSED"], description: "The state to move the shop to." },
  }, "CC-61: pause the shop, or open it again."),
});
Object.assign(contract.paths, {
  "/vendor/shop-status": {
    get: vendorOperation({
      operationId: "getVendorShopStatus",
      summary: "CC-61: whether the shop is open to shoppers or paused",
      description: "Any member of the shop may read it; only the owner may change it." + " A different expectedSellerId returns 409 ACCOUNT_CHANGED.",
      parameters: [structuredClone(vendorExpectedSellerQuery)],
      response: vendorRef("VendorShopStatus"),
    }),
    post: vendorOperation({
      operationId: "setVendorShopStatus",
      summary: "CC-61: pause the shop, or open it again",
      description:
        "No code is asked for: it hides the shop, moves no money and is undone with one tap. Versioned (409 VERSION_CONFLICT) and idempotent: repeating the same request with the same Idempotency-Key returns where the shop stands now and changes nothing. Asking for the state the shop is already in is 409 ACTION_NOT_ALLOWED, and so is opening a shop that BeautyBOX paused (its owner can only ask BeautyBOX to open it). Pausing hides the shop and its products from shoppers and takes no new order; orders shoppers have already paid for go on, and the shop can still accept, prepare and hand them over, and cancel one it cannot fill. The shop's owners and contact address are e-mailed, and the change is audited." +
        shopStatusNotes,
      parameters: vendorIdempotency,
      body: vendorRef("VendorShopStatusInput"),
      response: vendorRef("VendorShopStatus"),
    }),
  },
});
contract.info.version = "1.2.25";
contract.info.description +=
  "\n\nv1.2.25: CC-61 adds GET and POST /vendor/shop-status, with which the owner of an approved shop pauses it and opens it again. Everything is additive.";

// CC-62 (Phase 2, DR-215): the owner of an approved shop closes it for good. The owner types the word CLOSE and
// confirms with an e-mailed code; BeautyBOX staff cannot open a closed shop again. A closed shop's owner can still
// read the shop's money and statements.
const closeShopBlockerCodes = ["ACTIVE_ORDERS", "BALANCE_BELOW_ZERO", "RETURN_PERIOD_OPEN", "OPEN_RETURN_REQUESTS", "PAYOUT_ACCOUNT_MISSING"];
const closeShopNotes =
  " Only the owner of an APPROVED shop (403 FORBIDDEN otherwise, also for a suspended shop, and for a closed one except when POST repeats the request that closed it). The shop is the session's; a different expectedSellerId returns 409 ACCOUNT_CHANGED.";
schemas.VendorStepUpIssueInput.properties.action.enum.push("VENDOR_CLOSE_SHOP");
schemas.VendorStepUpIssueInput.properties.expectedVersion.description =
  "CC-60 and CC-62: required with action VENDOR_PICKUP_ADDRESS (the version of the shop's pickup address, PickupAddress.current.version) and with action VENDOR_CLOSE_SHOP (the shop's version, VendorCloseShop.version), and refused with the other actions.";
contract.paths["/vendor/step-up"].post.description +=
  " CC-62: action VENDOR_CLOSE_SHOP e-mails a code bound to closing this shop at the version it was asked against (expectedVersion). It is refused with 409 ACTION_NOT_ALLOWED, and no code is sent, while anything in VendorCloseShop.blockers stands in the way." + closeShopNotes + " The same one-minute wait and limits apply. Address is refused with this action.";
Object.assign(schemas, {
  VendorCloseShopBlocker: m3bObject(["code", "message"], {
    code: { type: "string", enum: closeShopBlockerCodes, description: "ACTIVE_ORDERS: an order is paid and not yet delivered or cancelled, or a payment is still in flight. BALANCE_BELOW_ZERO: the shop owes BeautyBOX. RETURN_PERIOD_OPEN: the last delivered order can still be returned (seven days). OPEN_RETURN_REQUESTS: a shopper has asked to return something and nobody has decided. PAYOUT_ACCOUNT_MISSING: the shop has money to be paid and no verified payout account." },
    message: { type: "string", description: "What the owner is told, in plain words." },
  }, "CC-62: one thing that stands in the way of closing."),
  VendorCloseShop: m3bObject(["version", "balanceRwf", "blockers"], {
    version: { ...m3bVersion, description: "The shop's version. Send it back with the request for a code and with the closing." },
    balanceRwf: { type: "integer", description: "What BeautyBOX holds for the shop, in whole RWF. Below zero when the shop owes BeautyBOX." },
    blockers: { type: "array", items: vendorRef("VendorCloseShopBlocker"), description: "Empty when the shop can be closed." },
  }, "CC-62: whether the signed-in shop can be closed, and what stands in the way."),
  VendorCloseShopInput: m3bObject(["expectedVersion", "confirm", "stepUp"], {
    expectedSellerId: structuredClone(vendorExpectedSeller),
    expectedVersion: { ...m3bVersion, description: "The VendorCloseShop.version the owner is looking at, the one the code was issued for." },
    confirm: { type: "string", enum: ["CLOSE"], description: "The word the owner types." },
    stepUp: m3bObject(["challengeId", "code"], {
      challengeId: m3bUuid,
      code: { type: "string", pattern: "^[0-9]{6}$" },
    }, "The code from POST /vendor/step-up with action VENDOR_CLOSE_SHOP, for exactly this shop and version. Spent by this request."),
  }, "CC-62: close the shop for good."),
  VendorShopClosed: m3bObject(["state", "version"], {
    state: { type: "string", enum: ["CLOSED"] },
    version: { ...m3bVersion, description: "The shop's version after closing." },
  }, "CC-62: the shop is closed."),
});
Object.assign(contract.paths, {
  "/vendor/close-shop": {
    get: vendorOperation({
      operationId: "getVendorCloseShop",
      summary: "CC-62: whether the shop can be closed and what stands in the way",
      description: "Any member of the shop may read it; only the owner may close the shop. Read-only and never cached." + closeShopNotes,
      parameters: [structuredClone(vendorExpectedSellerQuery)],
      response: vendorRef("VendorCloseShop"),
    }),
    post: vendorOperation({
      operationId: "closeVendorShop",
      summary: "CC-62: close the shop for good",
      description:
        "Needs the typed word (confirm: CLOSE) and the e-mailed code from POST /vendor/step-up with action VENDOR_CLOSE_SHOP, for exactly this shop and version (401 UNAUTHORIZED with the reason PROOF_REJECTED for a wrong, expired, spent or other-shop code; five wrong guesses use the code up). Versioned (409 VERSION_CONFLICT) and idempotent: repeating the same request with the same Idempotency-Key returns the same answer, also from a session the closing has just ended, and spends no second code. Refused with 409 ACTION_NOT_ALLOWED while anything in VendorCloseShop.blockers stands in the way; the answer says what. Closing hides the shop and its products from shoppers at once (the public shop page answers 404), ends a pause, schedules every KYC document for deletion 90 days later, e-mails the shop's owners and contact address and is audited. BeautyBOX staff cannot open a closed shop again. The shop's balance is paid on the next payout day, below the usual minimum too. A closed shop's owner can still read GET /vendor/money and GET /vendor/statements, and nothing else answers for the shop." +
        closeShopNotes,
      parameters: vendorIdempotency,
      body: vendorRef("VendorCloseShopInput"),
      response: vendorRef("VendorShopClosed"),
    }),
  },
});
for (const route of ["/vendor/money", "/vendor/statements", "/vendor/statements/{month}", "/vendor/statements/{month}/csv"]) {
  contract.paths[route].get.description += " CC-62: the owner of a closed shop can still read this.";
}
contract.info.version = "1.2.26";
contract.info.description +=
  "\n\nv1.2.26: CC-62 adds GET and POST /vendor/close-shop, with which the owner of an approved shop closes it for good, and action VENDOR_CLOSE_SHOP on POST /vendor/step-up. The money and statement reads now also answer for a closed shop's owner. Everything is additive.";

// CC-63 (Phase 2, DR-216): BeautyBOX closes a shop for good (Seller Agreement 11.4). An administrator gives the shop 14
// days' notice and closes it once the period has run, or closes it at once for a serious breach, a product that is not
// allowed, fraud, or when the law or a regulator requires it. Closing waits until no order is left to finish.
const staffCloseBases = ["NOTICE", "SERIOUS_BREACH", "PRODUCT_NOT_ALLOWED", "FRAUD", "LAW_OR_REGULATOR"];
const staffCloseNotes =
  " Needs vendors.close (ADMIN only; 403 for every other role). Only an APPROVED or SUSPENDED shop can be given notice or closed (409 ACTION_NOT_ALLOWED otherwise). An out-of-date expectedVersion is 409 VERSION_CONFLICT; an unknown field is 422; a malformed id, an unknown id and the BeautyBOX seller are all 404." + keyNotes;
Object.assign(schemas, {
  StaffVendorCloseBlocker: m3bObject(["code", "message"], {
    code: { type: "string", enum: ["ACTIVE_ORDERS"], description: "ACTIVE_ORDERS: an order is paid and not yet delivered or cancelled, or a payment is still in progress. It is the only thing that stops BeautyBOX closing a shop." },
    message: { type: "string", description: "What the staff member is told, in plain words, including what to do first." },
  }, "CC-63: something that stops the shop being closed."),
  StaffVendorCloseWarning: m3bObject(["code", "message"], {
    code: { type: "string", enum: ["BALANCE_BELOW_ZERO", "RETURN_PERIOD_OPEN", "OPEN_RETURN_REQUESTS", "PAYOUT_ACCOUNT_UNCHECKED"] },
    message: { type: "string" },
  }, "CC-63: something to know before closing. It never stops the closing."),
  StaffVendorCloseNotice: m3bObject(["givenAt", "closeableFrom", "periodOver"], {
    givenAt: m3bTime,
    closeableFrom: { ...m3bTime, description: "givenAt plus 14 days (Seller Agreement 11.4). Before this, basis NOTICE is refused." },
    periodOver: { type: "boolean", description: "True once closeableFrom has passed." },
  }, "CC-63: the 14 days' notice BeautyBOX gave the shop."),
  StaffVendorClose: m3bObject(["canClose", "blockers", "warnings", "notice", "balanceRwf"], {
    canClose: { type: "boolean", description: "True when blockers is empty." },
    blockers: { type: "array", items: vendorRef("StaffVendorCloseBlocker") },
    warnings: { type: "array", items: vendorRef("StaffVendorCloseWarning") },
    notice: m3bNullable(vendorRef("StaffVendorCloseNotice")),
    balanceRwf: { type: "integer", description: "What BeautyBOX holds for the shop, in whole RWF. Below zero when the shop owes BeautyBOX." },
  }, "CC-63: what closing this shop would meet, and where the notice stands."),
  StaffVendorCloseInput: m3bObject(["expectedVersion", "basis", "reason", "confirm"], {
    expectedVersion: { ...m3bVersion, description: "The StaffVendorDetail.version the staff member is looking at." },
    basis: {
      type: "string",
      enum: staffCloseBases,
      description: "Why BeautyBOX closes the shop, as Seller Agreement 11.4 says. NOTICE needs notice given at least 14 days ago (409 ACTION_NOT_ALLOWED before that, or without notice). The other four close the shop at once.",
    },
    reason: m3bReason,
    confirm: { type: "string", enum: ["CLOSE"], description: "The word the staff member types." },
  }, "CC-63: close the shop for good."),
  StaffVendorCloseNoticeInput: m3bObject(["expectedVersion", "action", "reason"], {
    expectedVersion: { ...m3bVersion, description: "The StaffVendorDetail.version the staff member is looking at." },
    action: { type: "string", enum: ["GIVE", "WITHDRAW"], description: "GIVE starts the 14 days. WITHDRAW takes the notice back." },
    reason: m3bReason,
  }, "CC-63: give a shop notice that BeautyBOX will close it, or withdraw it."),
});
schemas.StaffVendorDetail.required.push("close");
schemas.StaffVendorDetail.properties.close = {
  ...m3bNullable(vendorRef("StaffVendorClose")),
  description: "CC-63: what closing this shop would meet. Null unless the shop is APPROVED or SUSPENDED and the role has vendors.close (ADMIN), because it shows what the shop is owed.",
};
Object.assign(contract.paths, {
  "/staff/vendors/{sellerId}/close-notice": {
    post: staffVendorOperation(["ADMIN"], {
      operationId: "setStaffVendorCloseNotice",
      summary: "CC-63: give a shop 14 days' notice that BeautyBOX will close it, or withdraw the notice",
      description:
        "GIVE records the time and e-mails the shop's owners and contact address that BeautyBOX will close the shop, which it may do 14 days after the notice (Seller Agreement 11.4). The shop's status does not change (an approved shop stays approved, a suspended one stays suspended). 409 ACTION_NOT_ALLOWED when the shop already has notice, and when seller e-mail is switched off or the shop has no usable e-mail address: the 14 days start only when the shop has been told, so nothing is recorded or sent then. WITHDRAW takes it back and e-mails the same addresses (409 ACTION_NOT_ALLOWED when there is none). A reason is required and audited; it is not in the e-mail. Returns the shop's detail." +
        staffCloseNotes,
      parameters: [vendorId("sellerId"), ...vendorIdempotency],
      body: vendorRef("StaffVendorCloseNoticeInput"),
      response: vendorRef("StaffVendorDetail"),
    }),
  },
  "/staff/vendors/{sellerId}/close": {
    post: staffVendorOperation(["ADMIN"], {
      operationId: "closeStaffVendor",
      summary: "CC-63: close a shop for good",
      description:
        "Closes the shop for good: it is hidden from shoppers at once, a pause or suspension ends, every KYC document is scheduled for deletion 90 days later, the shop's owners and contact address are e-mailed, and it is audited with the basis and the reason. A closed shop is never opened again, and its owner reads its money and statements. Refused with 409 ACTION_NOT_ALLOWED while StaffVendorClose.blockers is not empty (an order is left to finish: pausing the shop, the staff decision SUSPEND, stops new orders and locks the shop out of its orders but does not hold them; Operations then cancels the shop's items on each order the rider has not collected with cancelSuspendedOrderSlice, and the orders the rider already has are delivered), and for basis NOTICE before the 14 days have run or without notice. Money owed to the shop is paid on the next payout day once Finance has checked its payout account, which Finance can do after the closing. A closed shop cannot add or change its payout account, so one with none, or a wrong one, cannot be paid; the warning says so before the closing. Money the shop owes BeautyBOX stays owed. The requested shop's detail is returned." +
        staffCloseNotes,
      parameters: [vendorId("sellerId"), ...vendorIdempotency],
      body: vendorRef("StaffVendorCloseInput"),
      response: vendorRef("StaffVendorDetail"),
    }),
  },
});
contract.paths["/staff/vendors/{sellerId}/payout-destination/verify"].post.description +=
  " CC-63: also for a CLOSED shop, so Finance can check the account of a shop BeautyBOX closed and still owes money.";
contract.info.version = "1.2.27";
contract.info.description +=
  "\n\nv1.2.27: CC-63 adds POST /staff/vendors/{sellerId}/close-notice and POST /staff/vendors/{sellerId}/close, with which an administrator gives a shop 14 days' notice and closes it (Seller Agreement 11.4), and the nullable close on StaffVendorDetail. Verifying a payout account now also works for a closed shop. Everything is additive.";

// CC-64 (DR-218): the shop link is generated from the name.
contract.info.version = "1.2.28";
contract.info.description +=
  "\n\nv1.2.28: CC-64 removes slug from PUT /vendor/onboarding requests. The server generates it from shopName and returns it in the application.";

// ---- v1.2.29 (CC-65, DR-219): a payment and a shop that stops taking orders ----------------------
// No path, operation or schema is added or changed: two operations answer differently in a case
// that had no rule before.
contract.paths["/checkouts/{checkoutId}/payments"].post.description =
  (contract.paths["/checkouts/{checkoutId}/payments"].post.description ?? "") +
  " CC-65: a marketplace shop of the bag that was closed, suspended or paused in the moment before the payment is refused with 409 STOCK_CHANGED, like any item that can no longer be bought, and no money is requested.";
{
  const operation = contract.paths["/staff/orders/{orderId}/cancel-suspended-slice"].post;
  const before = "The shop must be a marketplace shop that is SUSPENDED now (409 ACTION_NOT_ALLOWED otherwise).";
  if (!operation.description.includes(before)) throw new Error("CC-65: the sentence to reword is not in the cancel-suspended-slice description.");
  operation.description =
    operation.description.replace(before, "The shop must be a marketplace shop that is SUSPENDED now, or its items must be ON_HOLD (409 ACTION_NOT_ALLOWED otherwise).") +
    " CC-65: it also cancels a shop's items that are ON_HOLD, whatever the shop's status is now. A shop's items are ON_HOLD when the shop stopped taking orders (closed, suspended, paused or switched off) before the payment was confirmed; the shop was not asked to accept them, no pickup was planned, and they are cancelled automatically, so this is only for the case in which that did not go through.";
}
contract.info.version = "1.2.29";
contract.info.description +=
  "\n\nv1.2.29: CC-65 changes no path, operation or schema. A payment for a bag with a marketplace shop that stopped taking orders in the moment before is refused (409 STOCK_CHANGED). When a shop stops while a payment is with the provider, its part of the order becomes ON_HOLD when the payment is confirmed and is cancelled at once, with its refund owed, also when the paid order itself waits for stock; POST /staff/orders/{orderId}/cancel-suspended-slice also cancels such a part.";

// ---- v1.2.30 (CC-66, DR-222): the payout account of an approved or closed shop -------------------
// Until now a shop gave its payout account in the application and could not change it afterwards, and a closed
// shop BeautyBOX still owed money had no way to give one. The owner now changes it with an e-mailed code.
const payoutAccountNotes =
  " Only the owner of an APPROVED or CLOSED shop (403 FORBIDDEN otherwise: a shop that is still applying gives its account with PUT /vendor/onboarding, and a suspended shop cannot change it). The shop is the session's; a different expectedSellerId returns 409 ACCOUNT_CHANGED.";
const payoutAccountMethods = ["MTN_MOMO_RWA", "AIRTEL_RWA", "BANK_TRANSFER"];
const payoutAccountEdit = (description) => ({ ...structuredClone(schemas.VendorOnboardingDraftInput.properties.payout), description });
schemas.VendorStepUpIssueInput.properties.action.enum.push("VENDOR_PAYOUT_DESTINATION");
schemas.VendorStepUpIssueInput.properties.expectedVersion.description =
  "CC-60, CC-62 and CC-66: required with action VENDOR_PICKUP_ADDRESS (the version of the shop's pickup address, PickupAddress.current.version), with action VENDOR_CLOSE_SHOP (the shop's version, VendorCloseShop.version) and with action VENDOR_PAYOUT_DESTINATION (the shop's version, VendorPayoutAccount.version), and refused with the other actions.";
schemas.VendorStepUpIssueInput.properties.payout = payoutAccountEdit(
  "CC-66: required with action VENDOR_PAYOUT_DESTINATION and refused with the other actions. The exact new payout account the code is tied to: a Rwanda mobile number for mobile money, or 6 to 34 letters and digits for a bank transfer (spaces and hyphens are ignored).",
);
contract.paths["/vendor/step-up"].post.description +=
  " CC-66: action VENDOR_PAYOUT_DESTINATION e-mails a code bound to one exact new payout account (payout) and the version of the shop it was asked against (expectedVersion; 409 VERSION_CONFLICT, and no code is sent, when the shop has changed since)." + payoutAccountNotes + " It is the only action the owner of a CLOSED shop may ask a code for: every other action answers 403 FORBIDDEN for a closed shop. The same one-minute wait and limits apply. Address and payload are refused with this action.";
Object.assign(schemas, {
  VendorPayoutAccount: m3bObject(["version", "shopStatus", "account", "payoutsWaitUntil"], {
    version: { ...m3bVersion, description: "The shop's version. Send it back with the request for a code and with the change." },
    shopStatus: { type: "string", enum: ["APPROVED", "CLOSED"] },
    account: m3bNullable(m3bObject(["method", "destinationMasked", "accountHolderName", "verifiedAt", "updatedAt"], {
      method: { type: "string", enum: payoutAccountMethods },
      destinationMasked: m3b2Text("Masked: never the full number."),
      accountHolderName: m3b2Text(),
      verifiedAt: m3bNullable({ ...m3bTime, description: "When BeautyBOX Finance checked this account; null while it has not. Nothing is paid to an account Finance has not checked." }),
      updatedAt: m3bNullable({ ...m3bTime, description: "When the account was last changed." }),
    }, "The account BeautyBOX holds for the shop; null when it holds none.")),
    payoutsWaitUntil: m3bNullable({ ...m3bTime, description: "Payouts wait 24 hours after the account changes. The time that wait ends, or null when it is over or there is no account." }),
  }, "CC-66: the payout account of the signed-in shop, masked, and whether BeautyBOX can pay it yet."),
  VendorPayoutAccountInput: m3bObject(["expectedVersion", "payout", "stepUp"], {
    expectedSellerId: structuredClone(vendorExpectedSeller),
    expectedVersion: { ...m3bVersion, description: "The VendorPayoutAccount.version the owner is looking at, the one the code was issued for." },
    payout: payoutAccountEdit("The new payout account, exactly as it was sent for the code. Stored encrypted; only a masked form is ever returned."),
    stepUp: m3bObject(["challengeId", "code"], {
      challengeId: m3bUuid,
      code: { type: "string", pattern: "^[0-9]{6}$" },
    }, "The code from POST /vendor/step-up with action VENDOR_PAYOUT_DESTINATION, for exactly this account and version. Spent by this request."),
  }, "CC-66: change the shop's payout account."),
});
Object.assign(contract.paths, {
  "/vendor/payout-account": {
    get: vendorOperation({
      operationId: "getVendorPayoutAccount",
      summary: "CC-66: the shop's payout account, masked",
      description: "Read-only and never cached. The full account number is never returned." + payoutAccountNotes,
      parameters: [structuredClone(vendorExpectedSellerQuery)],
      response: vendorRef("VendorPayoutAccount"),
    }),
    post: vendorOperation({
      operationId: "changeVendorPayoutAccount",
      summary: "CC-66: change the shop's payout account",
      description:
        "Needs the e-mailed code from POST /vendor/step-up with action VENDOR_PAYOUT_DESTINATION, for exactly this account and version of the shop (401 UNAUTHORIZED with the reason PROOF_REJECTED for a wrong, expired, spent or other-account code; five wrong guesses use the code up). Versioned (409 VERSION_CONFLICT) and idempotent: repeating the same request with the same Idempotency-Key returns the account as it is now and spends no second code. After a change the account is no longer verified: payouts wait 24 hours (payoutsWaitUntil) and until BeautyBOX Finance has checked it (POST /staff/vendors/{sellerId}/payout-destination/verify), a payout that was being prepared for the old account is cancelled and its money goes back to the shop's balance, the shop's owners and contact address are e-mailed without any detail of the account, and the change is audited without it. Saving the account the shop already has changes nothing, tells nobody and does not restart the wait." +
        payoutAccountNotes,
      parameters: vendorIdempotency,
      body: vendorRef("VendorPayoutAccountInput"),
      response: vendorRef("VendorPayoutAccount"),
    }),
  },
});
contract.info.version = "1.2.30";
contract.info.description +=
  "\n\nv1.2.30: CC-66 adds GET and POST /vendor/payout-account, with which the owner of an approved or closed shop reads and changes the shop's payout account, and action VENDOR_PAYOUT_DESTINATION on POST /vendor/step-up, the one code a closed shop's owner may ask for. Everything is additive.";

// ---- v1.2.31 (CC-67, DR-223): a seller whose shop is closed applies for a new shop --------------------
// A closed shop is never opened again (Seller Agreement 11.3). Its owner now applies for a new shop with the same
// sign-in, once the closed shop is settled, and goes on reading the closed shop's money and statements.
const newShopNotes =
  " Only the owner of a CLOSED shop (403 FORBIDDEN otherwise).";
const formerSellerQuery = {
  name: "formerSellerId",
  in: "query",
  required: false,
  schema: m3bUuid,
  description:
    "CC-67: read an earlier, closed shop of the same sign-in in place of the session's shop: one the signed-in owner had before applying for a new shop (VendorNewShop). 404 NOT_FOUND for any other shop, so the answer never says whether another shop exists. With it the session may also belong to a shop that is still applying. expectedSellerId stays the session's shop.",
};
for (const route of ["/vendor/money", "/vendor/statements", "/vendor/statements/{month}", "/vendor/statements/{month}/csv"]) {
  const get = contract.paths[route].get;
  get.parameters = [...get.parameters, structuredClone(formerSellerQuery)];
  get.description += " CC-67: formerSellerId reads an earlier, closed shop of the same sign-in.";
}
Object.assign(schemas, {
  VendorNewShopBlocker: m3bObject(["code", "message"], {
    code: { type: "string", enum: ["APPLICATIONS_CLOSED", "ACTIVE_ORDERS", "BALANCE_OWED_TO_SHOP", "BALANCE_BELOW_ZERO", "RETURN_PERIOD_OPEN", "OPEN_RETURN_REQUESTS", "PAYOUT_IN_PROGRESS"] },
    message: m3b2Text("A sentence to show the owner."),
  }, "CC-67: one thing that stands in the way of applying for a new shop."),
  VendorNewShop: m3bObject(["closedSellerId", "blockers"], {
    closedSellerId: { ...m3bUuid, description: "The closed shop of the session. Send it back with the request." },
    blockers: { type: "array", items: vendorRef("VendorNewShopBlocker"), description: "Empty when the owner can apply for a new shop now." },
  }, "CC-67: whether the owner of the signed-in closed shop can apply for a new shop."),
  VendorNewShopInput: m3bObject(["closedSellerId"], {
    closedSellerId: { ...m3bUuid, description: "VendorNewShop.closedSellerId: the closed shop the owner was looking at." },
  }, "CC-67: start a new application with the same sign-in."),
  VendorNewShopStarted: m3bObject(["sellerId"], {
    sellerId: { ...m3bUuid, description: "The new shop, a DRAFT. The sign-in now belongs to it." },
  }, "CC-67: the new application was started."),
  StaffEarlierShop: m3bObject(["sellerId", "name", "closedByShop", "closeReason", "until"], {
    sellerId: m3bUuid,
    name: m3b2Text(),
    closedByShop: { type: "boolean", description: "True when the owner closed the shop; false when BeautyBOX closed it." },
    closeReason: m3bNullable(m3b2Text("What BeautyBOX recorded when it closed the shop; null when the owner closed it.")),
    until: { ...m3bTime, description: "When the owner applied again, which ended their sign-in for this shop." },
  }, "CC-67: a closed shop the owner of this shop had before."),
});
Object.assign(contract.paths, {
  "/vendor/new-shop": {
    get: vendorOperation({
      operationId: "getVendorNewShop",
      summary: "CC-67: whether the owner of a closed shop can apply for a new shop, and what stands in the way",
      description: "Read-only and never cached. The shop is the session's; a different expectedSellerId returns 409 ACCOUNT_CHANGED." + newShopNotes,
      parameters: [structuredClone(vendorExpectedSellerQuery)],
      response: vendorRef("VendorNewShop"),
    }),
    post: vendorOperation({
      operationId: "startVendorNewShop",
      summary: "CC-67: start a new application with the same sign-in",
      description:
        "Makes a new DRAFT shop owned by the same sign-in and ends the sign-in's membership of the closed shop: from then on the session is the new shop's, and the application is filled in and sent like any other (PUT /vendor/onboarding, POST /vendor/onboarding/submit) and reviewed by BeautyBOX staff. Nothing of the closed shop is carried over except the sign-in itself (its e-mail address, sign-in method and two-step verification): no shop link, product, document, pickup address, payout account or acceptance of the Seller Agreement. The closed shop is never opened again, and after this nothing of it can be changed, its payout account included; its money and statements stay readable with formerSellerId on GET /vendor/money and GET /vendor/statements. Refused with 409 ACTION_NOT_ALLOWED while anything in VendorNewShop.blockers stands in the way (403 FORBIDDEN while seller applications are closed), and while two-step verification is being reset; 409 ACCOUNT_CHANGED when closedSellerId is not the session's shop; the vendor sign-up rate limit applies (429). Idempotent: repeating the same request with the same Idempotency-Key returns the same new shop, also from the session of that new shop. Audited on both shops." +
        newShopNotes,
      parameters: vendorIdempotency,
      body: vendorRef("VendorNewShopInput"),
      status: "201",
      response: vendorRef("VendorNewShopStarted"),
    }),
  },
});
schemas.StaffVendorDetail.required.push("earlierShops", "laterShop");
Object.assign(schemas.StaffVendorDetail.properties, {
  earlierShops: { type: "array", items: vendorRef("StaffEarlierShop"), description: "CC-67: the closed shops the owner of this shop had before, the latest first. Empty for a first application." },
  laterShop: m3bNullable(m3bObject(["sellerId", "name", "status"], {
    sellerId: m3bUuid,
    name: m3b2Text(),
    status: structuredClone(staffVendorStatus),
  }, "CC-67: the shop the owner of this closed shop signs in for now, after applying again (the latest one, if the owner applied more than once); null when the owner has not applied again.")),
});
contract.paths["/staff/vendors/{sellerId}/mfa-reset"].post.description +=
  " CC-67: 409 ACTION_NOT_ALLOWED for a closed shop whose owner has since applied with a new shop (laterShop): reset two-step verification from that shop.";
contract.info.version = "1.2.31";
contract.info.description +=
  "\n\nv1.2.31: CC-67 adds GET and POST /vendor/new-shop, with which the owner of a closed shop applies for a new shop with the same sign-in, the formerSellerId query on the money and statement reads for an earlier closed shop of the same sign-in, and earlierShops and laterShop on StaffVendorDetail. Everything is additive.";

// ---- v1.2.32 (CC-68, DR-224): the owner of a shop BeautyBOX closed applies again only when BeautyBOX agrees ----
// Seller Agreement 11.4. An administrator records the agreement on the closed shop, and can take it back until the
// owner has applied. The owner of a shop that closed it themselves (11.3) needs no agreement, unless they closed it
// while BeautyBOX's notice to close it was in force.
schemas.VendorNewShopBlocker.properties.code.enum.unshift("NEEDS_BEAUTYBOX_AGREEMENT");
for (const method of ["get", "post"]) {
  contract.paths["/vendor/new-shop"][method].description +=
    " CC-68: when BeautyBOX closed the shop, or its owner closed it while BeautyBOX's notice to close it was in force, its owner applies only after BeautyBOX has agreed to it (StaffVendorDetail.newShopConsent). Until then the blocker NEEDS_BEAUTYBOX_AGREEMENT is listed first" +
    (method === "post" ? ", and the request is refused with 403 FORBIDDEN." : ".");
}
Object.assign(schemas, {
  StaffVendorNewShopConsentInput: m3bObject(["expectedVersion", "action", "reason"], {
    expectedVersion: { ...m3bVersion, description: "The StaffVendorDetail.version the staff member is looking at." },
    action: { type: "string", enum: ["ALLOW", "WITHDRAW"], description: "ALLOW records that BeautyBOX agrees. WITHDRAW takes the agreement back." },
    reason: m3bReason,
  }, "CC-68: give BeautyBOX's consent for the owner of a closed shop to apply for a new shop, or withdraw it."),
});
schemas.StaffVendorDetail.required.push("newShopConsent");
schemas.StaffVendorDetail.properties.newShopConsent = m3bNullable(m3bObject(["allowedAt", "ownerClosedUnderNoticeAt"], {
  allowedAt: { type: ["string", "null"], format: "date-time", description: "When BeautyBOX agreed; null while it has not, or after it took the agreement back." },
  ownerClosedUnderNoticeAt: { type: ["string", "null"], format: "date-time", description: "Why the agreement is needed. When the owner closed the shop while BeautyBOX's notice to close it was in force: the time that notice was given. Null when BeautyBOX closed the shop." },
}, "CC-68: for a CLOSED shop whose owner needs BeautyBOX's agreement to apply for a new shop (BeautyBOX closed it, or its owner closed it while BeautyBOX's notice to close it was in force), whether BeautyBOX has given it. Null for every other shop: an owner who closed the shop themselves with no notice in force needs no agreement."));
Object.assign(contract.paths, {
  "/staff/vendors/{sellerId}/new-shop-consent": {
    post: staffVendorOperation(["ADMIN"], {
      operationId: "setStaffVendorNewShopConsent",
      summary: "CC-68: agree that the owner of a shop BeautyBOX closed applies for a new shop, or take that back",
      description:
        "ALLOW records the time on the closed shop; from then on its owner can start a new application (POST /vendor/new-shop) once the closed shop is settled and while applications are open. It approves nothing: the application is reviewed like any other, and its reviewer sees the closed shop and why it was closed (earlierShops). WITHDRAW clears the time. Either way the shop's owners and contact address are e-mailed (while seller e-mail is off nothing is queued or sent; the change is still recorded, and the audit says that nobody was e-mailed), and it is audited with the reason, which is not in the e-mail. 409 ACTION_NOT_ALLOWED when the shop is not CLOSED, when its owner closed it themselves with no notice from BeautyBOX in force (newShopConsent is null), when the owner has already applied with a new shop (laterShop), when ALLOW is sent for a shop that already has the agreement, and when WITHDRAW is sent for one that has not. 409 VERSION_CONFLICT when expectedVersion is not the shop's version. Idempotent: the same key and body returns the shop as it is and changes nothing more.",
      parameters: [vendorId("sellerId"), ...vendorIdempotency],
      body: vendorRef("StaffVendorNewShopConsentInput"),
      response: vendorRef("StaffVendorDetail"),
    }),
  },
});
schemas.StaffEarlierShop.properties.closeReason.anyOf[0].description =
  "What BeautyBOX recorded when it closed the shop. When the owner closed it: a sentence that says so if BeautyBOX's notice to close it was in force (CC-68), otherwise null.";
contract.info.version = "1.2.32";
contract.info.description +=
  "\n\nv1.2.32: CC-68 adds POST /staff/vendors/{sellerId}/new-shop-consent, with which an administrator agrees that the owner of a shop BeautyBOX closed may apply for a new shop, newShopConsent on StaffVendorDetail, and the blocker code NEEDS_BEAUTYBOX_AGREEMENT on VendorNewShopBlocker. The owner of a shop BeautyBOX closed, or of one they closed while BeautyBOX's notice to close it was in force, is now refused by POST /vendor/new-shop (403) until BeautyBOX has agreed. StaffEarlierShop.closeReason now also says when the owner closed a shop under such a notice. Nothing else changes.";

const output = JSON.stringify(contract, null, 2) + "\n";
const target = path.join(root, "docs/api/API-Contract-v1.2.openapi.json");
if (process.argv.includes("--check")) {
  if (fs.readFileSync(target, "utf8") !== output)
    throw new Error(
      "Contract differs from the pinned baseline; document and generate any additions explicitly.",
    );
  console.log(
    "[contract] v1.2 matches generated additions to the pinned v1.1 baseline",
  );
} else {
  fs.writeFileSync(target, output);
  console.log("[contract] wrote v1.2 from pinned v1.1 baseline");
}
