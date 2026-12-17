import type { NextRequest } from "next/server";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { createVendorBrandingIntent } from "@/modules/media/uploads";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorMediaIntentInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Branding is allowed during onboarding. Product photos require an approved shop.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, { allowDraft: true });
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, ...body } = await readJson(request, vendorMediaIntentInput);
  assertExpectedSeller(vendor, expectedSellerId);
  return jsonResponse(await createVendorBrandingIntent(vendor, body, key, ctx.requestId), { requestId: ctx.requestId });
});
