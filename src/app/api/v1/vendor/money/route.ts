import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorMoneyQuery } from "@/server/http/vendor-schemas";
import { getVendorMoney } from "@/modules/vendors/money";
import { DomainError } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";

export const dynamic = "force-dynamic";

// Contract getVendorMoney (CC-55): the signed-in shop's own balances, ledger entries and payouts.
// The shop is the session's; no parameter selects another one. A closed shop's owner may still read it (DR-215).
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const vendor = await vendorFrom(request, { allowClosed: true });
  const parsed = vendorMoneyQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the page parameters.");
  assertExpectedSeller(vendor, parsed.data.expectedSellerId);
  return jsonResponse(await getVendorMoney(vendor), { requestId: ctx.requestId });
});
