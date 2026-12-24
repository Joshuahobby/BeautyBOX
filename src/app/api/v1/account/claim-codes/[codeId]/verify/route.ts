import type { NextRequest } from "next/server";
import { z } from "zod";
import { claimWithCode } from "@/modules/customers/claims";
import { jsonResponse, readJson, withApi } from "@/server/http/api";
import { clearCodeBrowserCookie, CODE_BROWSER_COOKIE, customerChanging } from "@/server/http/customer";

export const dynamic = "force-dynamic";

const input = z.strictObject({ code: z.string().regex(/^[0-9]{6}$/) });

// Saves the order with the code that was e-mailed to its address (DR-200). A used code answers 401, also for
// a repeated request; the order is in the account by then.
export const POST = withApi<{ codeId: string }>(async (request: NextRequest, { codeId }, ctx) => {
  const { customer } = await customerChanging(request);
  const { code } = await readJson(request, input);
  // Without the cookie the empty token matches no code, and the answer is the same as for a wrong one.
  const browserToken = request.cookies.get(CODE_BROWSER_COOKIE)?.value ?? "";
  const response = jsonResponse(await claimWithCode(customer, { codeId, code }, browserToken, ctx.requestId), { requestId: ctx.requestId });
  clearCodeBrowserCookie(response);
  return response;
});
