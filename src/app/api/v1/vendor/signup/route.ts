import { NextResponse, type NextRequest } from "next/server";
import { TEST_VENDOR_COOKIE, TEST_VENDOR_COOKIE_OPTIONS } from "@/adapters/auth/test";
import { registerVendorAccount } from "@/modules/vendors/onboarding";
import { DomainError } from "@/modules/shared/errors";
import { serverEnv } from "@/server/env";
import { assertSameOrigin, clientAddress, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorSignupInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract createVendorAccount (CC-49). Closed until staff open vendor sign-up; needs a Turnstile token.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const body = await readJson(request, vendorSignupInput);
  const result = await registerVendorAccount(body, { remoteIp: clientAddress(request), requestId: ctx.requestId }).catch(error => {
    if (error instanceof DomainError && error.code === "ACTION_NOT_ALLOWED") {
      throw new DomainError("ACTION_NOT_ALLOWED", "We could not start your application. If you used Google, try Google again or contact BeautyBOX support.");
    }
    throw error;
  });
  const response: NextResponse = jsonResponse(
    { status: "DRAFT", emailConfirmationRequired: result.emailConfirmationRequired },
    { status: 201, requestId: ctx.requestId },
  );
  const env = serverEnv();
  // Local test authentication has no hosted sign-in, so it starts the test session here.
  if (env.STAFF_AUTH_PROVIDER === "test" && env.APP_ENV === "test") {
    response.cookies.set(TEST_VENDOR_COOKIE, `${result.authUserId}:aal1`, TEST_VENDOR_COOKIE_OPTIONS);
  }
  return response;
});
