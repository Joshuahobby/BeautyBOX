import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { vendorMoneyReader } from "@/server/http/vendor-reader";
import { listStatementMonths } from "@/modules/ledger/statements";

export const dynamic = "force-dynamic";

// The months the signed-in shop has a statement for, newest first (DR-202). The shop is the session's. A closed
// shop's owner may still read it (DR-215), and the owner of an earlier closed shop reads that shop with
// formerSellerId (DR-223).
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const { sellerId } = await vendorMoneyReader(request);
  return jsonResponse({ items: await listStatementMonths(sellerId) }, { requestId: ctx.requestId });
});
