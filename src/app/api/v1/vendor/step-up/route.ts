import type { NextRequest } from "next/server";
import { runDueJobs } from "@/modules/jobs/worker";
import { assertExpectedSeller, issueVendorOnboardingStepUp } from "@/modules/vendors/onboarding";
import { issueDiscountStepUp } from "@/modules/vendors/promotions";
import { afterResponse } from "@/server/http/after";
import { assertSameOrigin, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorStepUpIssueInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract issueVendorStepUp: e-mails a one-time code bound to this shop and its current version,
// or (VENDOR_STEEP_DISCOUNT) to one exact offer or bundle of an approved shop.
// The code is never returned. It is sent right after the response; the queued job is the retry path.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  // Who is asking is settled before the body is read. A draft shop may only ask for its application code;
  // issueDiscountStepUp refuses a shop that is not approved.
  const vendor = await vendorFrom(request, { allowDraft: true });
  const body = await readJson(request, vendorStepUpIssueInput);
  assertExpectedSeller(vendor, body.expectedSellerId);
  const { sendJobId, ...challenge } = body.action === "VENDOR_STEEP_DISCOUNT"
    ? await issueDiscountStepUp(vendor, body.payload)
    : await issueVendorOnboardingStepUp(vendor, body);
  // Only this send, so the seller is not left waiting for the next scheduler run.
  afterResponse(() => runDueJobs({ batchSize: 1, maxRuntimeMs: 10_000, onlyJobId: sendJobId }));
  return jsonResponse(challenge, { requestId: ctx.requestId });
});
