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
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    productId: { type: "string", format: "uuid" },
    productTitle: { type: "string" },
    productBrand: { type: "string" },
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
  required: ["id", "name", "percentOff", "products", "startsAt", "endsAt", "endedAt", "status", "isDemo", "version"],
  properties: {
    id: { type: "string", format: "uuid" },
    name: { type: "string", minLength: 1, maxLength: 80 },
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
const vendorSlug = {
  type: "string",
  minLength: 3,
  maxLength: 60,
  pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
  description:
    "Lower-case shop address. Not one of: shop, staff, vendor, sell, api, media, admin, beautybox, help, cart, checkout, orders, payment, order-access, launching-soon, and not used by another shop.",
};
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
      shopName: { type: "string", minLength: 2, maxLength: 80 },
      slug: vendorSlug,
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
      slug: { type: ["string", "null"] },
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
    "CC-50: the name on the seller's ID or certificate, as they typed it. M2c Task 9 (N4): null for roles without vendors.readKyc or payouts.read (SUPPORT); holderNameMismatch is still returned to every role.",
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
