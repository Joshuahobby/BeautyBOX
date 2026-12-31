import type { NextRequest } from "next/server";
import { withApi } from "@/server/http/api";
import { statementCsvResponse } from "@/server/http/statement-csv";
import { vendorMoneyReader } from "@/server/http/vendor-reader";

export const dynamic = "force-dynamic";

// The signed-in shop's statement for one month as a CSV file (DR-202). The shop is the session's. A closed shop's
// owner may still read it (DR-215), and the owner of an earlier closed shop reads that shop with formerSellerId (DR-223).
export const GET = withApi<{ month: string }>(async (request: NextRequest, params, ctx) => {
  const { sellerId } = await vendorMoneyReader(request);
  return statementCsvResponse(sellerId, params.month, ctx.requestId);
});
