import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { createVendorOffer } from "@/modules/vendors/promotions";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorOfferInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

export const POST = withApi(async (request, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, ...input } = await readJson(request, vendorOfferInput);
  assertExpectedSeller(vendor, expectedSellerId);
  const result = await createVendorOffer(vendor, input, key, ctx.requestId);
  return jsonResponse(result, { status: 201, requestId: ctx.requestId });
});
