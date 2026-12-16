import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { getVendorOnboarding, saveVendorOnboardingDraft } from "@/modules/vendors/onboarding";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorOnboardingDraftInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract getVendorOnboarding: the signed-in vendor's own application, with personal data masked.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true, allowPending: true });
  return jsonResponse(await getVendorOnboarding(vendor), { requestId: ctx.requestId });
});

// Contract saveVendorOnboardingDraft: a version-guarded partial update of the vendor's own draft.
// The shop comes from the session, never from the URL, a header or the body.
export const PUT = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true });
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, vendorOnboardingDraftInput);
  return jsonResponse(await saveVendorOnboardingDraft(vendor, body, key, ctx.requestId), { requestId: ctx.requestId });
});
