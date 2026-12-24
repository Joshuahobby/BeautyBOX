import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { deleteAccount } from "@/modules/customers/deletion";
import { GOOGLE_CONNECT_COOKIE, googleConnectCookieOptions } from "@/modules/customers/google";
import { readJson, withApi } from "@/server/http/api";
import {
  clearAccountCookie, clearCodeBrowserCookie, clearKnownBrowser, CODE_BROWSER_COOKIE, customerChanging,
} from "@/server/http/customer";
import { viewerFrom } from "@/server/http/session";

export const dynamic = "force-dynamic";

const input = z.strictObject({ codeId: z.uuid(), code: z.string().regex(/^[0-9]{6}$/), confirm: z.literal("DELETE") });

// Deletes the account for good (DR-201). The code works once and the session goes with the account, so a
// repeated request answers 401 and never touches another account.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  const { customer } = await customerChanging(request);
  const body = await readJson(request, input);
  // Without the cookie the empty token matches no code, and the answer is the same as for a wrong one.
  const browserToken = request.cookies.get(CODE_BROWSER_COOKIE)?.value ?? "";
  await deleteAccount(customer, body, browserToken, await viewerFrom(request, customer), ctx.requestId);
  const response = new NextResponse(null, { status: 204, headers: { "Cache-Control": "private, no-store, max-age=0" } });
  clearAccountCookie(response);
  clearCodeBrowserCookie(response);
  clearKnownBrowser(response);
  response.cookies.set(GOOGLE_CONNECT_COOKIE, "", { ...googleConnectCookieOptions(), maxAge: 0 });
  return response;
});
