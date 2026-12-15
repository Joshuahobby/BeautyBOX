import type { NextRequest } from "next/server";
import { markVendorMfaVerified, vendorMfaStatus } from "@/modules/vendors/mfa";
import { assertSameOrigin, jsonResponse, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";

export const dynamic = "force-dynamic";

// Only these two endpoints accept a vendor in recovery, so they can finish re-enrolling.
const access = { allowDraft: true, allowPending: true, allowRecoveryEnrollment: true } as const;

// Contract getVendorMfa
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const vendor = await vendorFrom(request, ctx.requestId, access);
  return jsonResponse(await vendorMfaStatus(vendor), { requestId: ctx.requestId });
});

// Contract markVendorMfaVerified: records that this session carries password and authenticator
// factors. The server reads the factors from the verified session; the body is not used.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, ctx.requestId, access);
  await markVendorMfaVerified(vendor, ctx.requestId);
  return jsonResponse(await vendorMfaStatus(vendor), { requestId: ctx.requestId });
});
