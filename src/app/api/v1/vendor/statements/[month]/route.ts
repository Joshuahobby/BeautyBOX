import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { vendorMoneyReader } from "@/server/http/vendor-reader";
import { getStatement, type StatementMonth } from "@/modules/ledger/statements";

export const dynamic = "force-dynamic";

// One month of the signed-in shop's statement (DR-202). The shop is the session's. A closed shop's owner may still
// read it (DR-215), and the owner of an earlier closed shop reads that shop with formerSellerId (DR-223).
export const GET = withApi<{ month: string }>(async (request: NextRequest, params, ctx) => {
  const { sellerId } = await vendorMoneyReader(request);
  return jsonResponse(await getStatement(sellerId, params.month as StatementMonth), { requestId: ctx.requestId });
});
