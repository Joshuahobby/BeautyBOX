import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { DomainError } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { getVendorPickupAddress, requestPickupAddressChange } from "@/modules/vendors/pickup-address";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorEndPromotionInput, vendorPickupAddressInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract getVendorPickupAddress (CC-60): the signed-in shop's pickup address and any request to move it
// that BeautyBOX has not decided. The shop is the session's; no parameter selects another one.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const vendor = await vendorFrom(request);
  const parsed = vendorEndPromotionInput.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the page parameters.");
  assertExpectedSeller(vendor, parsed.data.expectedSellerId);
  return jsonResponse(await getVendorPickupAddress(vendor), { requestId: ctx.requestId });
});

// Contract requestVendorPickupAddressChange (CC-60): asks BeautyBOX to move the pickup address, with the code
// e-mailed for exactly this address. The current address stays in use until BeautyBOX confirms the move.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, ...input } = await readJson(request, vendorPickupAddressInput);
  assertExpectedSeller(vendor, expectedSellerId);
  return jsonResponse(await requestPickupAddressChange(vendor, input, key, ctx.requestId), { status: 201, requestId: ctx.requestId });
});
