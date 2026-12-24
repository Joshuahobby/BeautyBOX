import type { NextRequest } from "next/server";
import { withApi } from "@/server/http/api";
import { statementCsvResponse } from "@/server/http/statement-csv";
import { staffFrom } from "@/server/http/staff";

export const dynamic = "force-dynamic";

// A shop's statement for one month as a CSV file, for staff who may read payouts (Finance and
// administrators; DR-202). 404 for an unknown shop, BeautyBOX's own shop, or a month without one.
export const GET = withApi<{ sellerId: string; month: string }>(async (request: NextRequest, params, ctx) => {
  await staffFrom(request, "payouts.read", ctx.requestId);
  return statementCsvResponse(params.sellerId, params.month, ctx.requestId);
});
