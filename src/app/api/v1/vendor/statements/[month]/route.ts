import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorMoneyQuery } from "@/server/http/vendor-schemas";
import { getStatement, type StatementMonth } from "@/modules/ledger/statements";
import { DomainError } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";

export const dynamic = "force-dynamic";

// One month of the signed-in shop's statement (DR-202). The shop is the session's. A closed shop's owner may still read it (DR-215).
export const GET = withApi<{ month: string }>(async (request: NextRequest, params, ctx) => {
  const vendor = await vendorFrom(request, { allowClosed: true });
  const parsed = vendorMoneyQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the page parameters.");
  assertExpectedSeller(vendor, parsed.data.expectedSellerId);
  return jsonResponse(await getStatement(vendor.sellerId, params.month as StatementMonth), { requestId: ctx.requestId });
});
