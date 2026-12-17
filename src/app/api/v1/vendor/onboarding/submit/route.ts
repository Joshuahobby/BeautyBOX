import type { NextRequest } from "next/server";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { submitVendorOnboarding } from "@/modules/vendors/onboarding";
import { assertSameOrigin, clientAddress, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorSubmitInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract submitVendorOnboarding: needs the e-mailed code, Turnstile and the agreement. A step-up
// proof is never accepted from the request: the code is verified by the server in this call.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true, allowPending: true });
  const idempotencyKey = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, ...body } = await readJson(request, vendorSubmitInput);
  assertExpectedSeller(vendor, expectedSellerId);
  return jsonResponse(
    await submitVendorOnboarding(vendor, body, idempotencyKey, { remoteIp: clientAddress(request), requestId: ctx.requestId }),
    { requestId: ctx.requestId },
  );
});
