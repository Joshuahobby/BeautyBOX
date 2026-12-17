import type { NextRequest } from "next/server";
import { DomainError } from "@/modules/shared/errors";
import { findVendorOnboardingStepUp } from "@/modules/vendors/onboarding";
import { jsonResponse, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorStepUpIssueInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract getVendorActiveStepUp: which code is already open for this shop's draft, for a screen
// that was reloaded. Never the code, and never another shop's.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const vendor = await vendorFrom(request, { allowDraft: true });
  const query = vendorStepUpIssueInput.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!query.success) throw new DomainError("VALIDATION_ERROR", "Name the action the code is for.");
  return jsonResponse(await findVendorOnboardingStepUp(vendor, query.data.action, query.data.expectedSellerId), { requestId: ctx.requestId });
});
