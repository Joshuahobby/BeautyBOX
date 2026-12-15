import type { NextRequest } from "next/server";
import { issueVendorOnboardingStepUp } from "@/modules/vendors/onboarding";
import { assertSameOrigin, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorStepUpIssueInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract issueVendorStepUp: e-mails a one-time code bound to this shop and its current version.
// The code is never returned.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true });
  const body = await readJson(request, vendorStepUpIssueInput);
  return jsonResponse(await issueVendorOnboardingStepUp(vendor, body), { requestId: ctx.requestId });
});
