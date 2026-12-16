import type { NextRequest } from "next/server";
import { runDueJobs } from "@/modules/jobs/worker";
import { issueVendorOnboardingStepUp } from "@/modules/vendors/onboarding";
import { afterResponse } from "@/server/http/after";
import { assertSameOrigin, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorStepUpIssueInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract issueVendorStepUp: e-mails a one-time code bound to this shop and its current version.
// The code is never returned. It is sent right after the response; the queued job is the retry path.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true });
  const body = await readJson(request, vendorStepUpIssueInput);
  const { sendJobId, ...challenge } = await issueVendorOnboardingStepUp(vendor, body);
  // Only this send, so the seller is not left waiting for the next scheduler run.
  afterResponse(() => runDueJobs({ batchSize: 1, maxRuntimeMs: 10_000, onlyJobId: sendJobId }));
  return jsonResponse(challenge, { requestId: ctx.requestId });
});
