import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorOrderQuery } from "@/server/http/vendor-schemas";
import { listVendorOrders } from "@/modules/orders/vendor-views";
import { DomainError } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";

export const dynamic = "force-dynamic";

// Contract listVendorOrders (CC-54): the signed-in shop's own orders, newest first. Each is the
// shop's slice of a shopper's order; the shopper's order, the recipient and other shops never appear.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const vendor = await vendorFrom(request);
  const parsed = vendorOrderQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the page parameters.");
  const { expectedSellerId, state, cursor, limit } = parsed.data;
  assertExpectedSeller(vendor, expectedSellerId);
  return jsonResponse(await listVendorOrders(vendor, { state, cursor: cursor ?? null, limit }), { requestId: ctx.requestId });
});
