import type { NextRequest } from "next/server";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { createKycUploadIntent } from "@/modules/vendors/kyc";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorKycIntentInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract createVendorKycUploadIntent: identity and business documents go to a quarantine area first.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true });
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, ...body } = await readJson(request, vendorKycIntentInput);
  assertExpectedSeller(vendor, expectedSellerId);
  return jsonResponse(await createKycUploadIntent(vendor, body, key, ctx.requestId), { requestId: ctx.requestId });
});
