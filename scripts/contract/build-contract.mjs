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
