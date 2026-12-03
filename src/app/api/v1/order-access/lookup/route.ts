import type { NextRequest } from "next/server";
import {
  assertSameOrigin,
  clientAddress,
  jsonResponse,
  readJson,
  withApi,
} from "@/server/http/api";
import { orderAccessLookupInput } from "@/server/http/schemas";
import { rateLimit } from "@/server/http/rate-limit";
import { viewerFrom } from "@/server/http/session";
import { lookupOrderAccess } from "@/modules/orders/private-links";

export const dynamic = "force-dynamic";

// CC-30 / DR-090 (lookupOrderAccess): verifies order reference + phone without leaking
// existence. Opens directly when the browser already holds access; otherwise queues a
// fresh private link to the order's e-mail address if matched.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  await rateLimit("orderLinkExchange", clientAddress(request));
  const body = await readJson(request, orderAccessLookupInput);
  const result = await lookupOrderAccess(body, await viewerFrom(request));
  return jsonResponse(result, { requestId: ctx.requestId });
});
