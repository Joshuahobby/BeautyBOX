import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { cancelPickupAddressChange } from "@/modules/vendors/pickup-address";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorPickupAddressCancelInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract cancelVendorPickupAddressChange (CC-60): the owner withdraws a request BeautyBOX has not decided.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, ...input } = await readJson(request, vendorPickupAddressCancelInput);
  assertExpectedSeller(vendor, expectedSellerId);
  return jsonResponse(await cancelPickupAddressChange(vendor, input, key, ctx.requestId), { requestId: ctx.requestId });
});
