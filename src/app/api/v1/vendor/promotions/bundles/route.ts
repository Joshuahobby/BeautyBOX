import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { createVendorBundle } from "@/modules/vendors/promotions";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorBundleInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

export const POST = withApi(async (request, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, ...input } = await readJson(request, vendorBundleInput);
  assertExpectedSeller(vendor, expectedSellerId);
  const result = await createVendorBundle(vendor, input, key, ctx.requestId);
  return jsonResponse(result, { status: 201, requestId: ctx.requestId });
});
