import type { NextRequest } from "next/server";
import { issueCode } from "@/modules/customers/codes";
import { clientAddress, jsonResponse, withApi } from "@/server/http/api";
import { codeBrowserToken, customerChanging, setCodeBrowserCookie } from "@/server/http/customer";
import { rateLimit } from "@/server/http/rate-limit";

export const dynamic = "force-dynamic";

// E-mails a 6-digit code to the account's own address, for deleting this account only (DR-201). A repeat is
// held back by the one-minute wait, so the Idempotency-Key is required but not replayed.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  const { customer } = await customerChanging(request);
  // As for a sign-in code: one network cannot send more by using many accounts or sessions.
  await rateLimit("customerCodeAddress", "ip:" + clientAddress(request));
  const browserToken = codeBrowserToken(request);
  const issued = await issueCode({
    purpose: "DELETE_ACCOUNT", email: customer.email, customerId: customer.customerId, sessionId: customer.sessionId, browserToken,
  });
  const response = jsonResponse(
    {
      codeId: issued.codeId, expiresAt: issued.expiresAt.toISOString(), resendAfterSeconds: issued.resendAfterSeconds,
      message: "Check your inbox for a 6-digit code. If it is not there, look in Spam or Promotions.",
    },
    { status: 202, requestId: ctx.requestId },
  );
  setCodeBrowserCookie(response, browserToken);
  return response;
});
