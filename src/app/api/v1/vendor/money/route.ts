import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { vendorMoneyReader } from "@/server/http/vendor-reader";
import { getVendorMoney } from "@/modules/vendors/money";

export const dynamic = "force-dynamic";

// Contract getVendorMoney (CC-55): the signed-in shop's own balances, ledger entries and payouts.
// The shop is the session's. A closed shop's owner may still read it (DR-215), and the owner of an earlier closed
// shop reads that shop with formerSellerId (DR-223): only a shop the same sign-in owned, anything else is 404.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  return jsonResponse(await getVendorMoney(await vendorMoneyReader(request)), { requestId: ctx.requestId });
});
