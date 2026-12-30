import type { NextRequest } from "next/server";
import { withApi } from "@/server/http/api";
import { statementCsvResponse } from "@/server/http/statement-csv";
import { vendorFrom } from "@/server/http/vendor";
import { vendorMoneyQuery } from "@/server/http/vendor-schemas";
import { DomainError } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";

export const dynamic = "force-dynamic";

// The signed-in shop's statement for one month as a CSV file (DR-202). The shop is the session's. A closed shop's owner may still read it (DR-215).
export const GET = withApi<{ month: string }>(async (request: NextRequest, params, ctx) => {
  const vendor = await vendorFrom(request, { allowClosed: true });
  const parsed = vendorMoneyQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the page parameters.");
  assertExpectedSeller(vendor, parsed.data.expectedSellerId);
  return statementCsvResponse(vendor.sellerId, params.month, ctx.requestId);
});
