import type { NextRequest } from "next/server";
import { recoveryMethod } from "@/modules/vendors/identity";
import { markVendorMfaVerified, vendorMfaStatus } from "@/modules/vendors/mfa";
import { assertSameOrigin, jsonResponse, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";

export const dynamic = "force-dynamic";

// Only these two endpoints accept a vendor in recovery, so they can finish re-enrolling. A closed shop's owner
// still signs in with two-step verification to read the shop's money (DR-215).
const access = { allowDraft: true, allowPending: true, allowClosed: true, allowRecoveryEnrollment: true } as const;

// Contract getVendorMfa
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  if (request.nextUrl.searchParams.get("purpose") === "password-reset") {
    const result = await recoveryMethod({ cookies: request.cookies, headers: request.headers });
    return jsonResponse(result, { requestId: ctx.requestId });
  }
  const vendor = await vendorFrom(request, access);
  return jsonResponse(await vendorMfaStatus(vendor), { requestId: ctx.requestId });
});

// Contract markVendorMfaVerified: records that this session carries password and authenticator
// factors. The server reads the factors from the verified session; the body is not used.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, access);
  await markVendorMfaVerified(vendor, ctx.requestId);
  return jsonResponse(await vendorMfaStatus(vendor), { requestId: ctx.requestId });
});
