import type { NextRequest } from "next/server";
import { z } from "zod";
import { jsonResponse, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { getVendorOrder } from "@/modules/orders/vendor-views";
import { notFound } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";

export const dynamic = "force-dynamic";

// Contract getVendorOrder (CC-54): one of the shop's own orders with its lines and its pickup.
// Another shop's order is 404, exactly like one that does not exist.
export const GET = withApi<{ vendorOrderId: string }>(async (request: NextRequest, { vendorOrderId }, ctx) => {
  const vendor = await vendorFrom(request);
  assertExpectedSeller(vendor, request.nextUrl.searchParams.get("expectedSellerId"));
  if (!z.uuid().safeParse(vendorOrderId).success) throw notFound();
  return jsonResponse(await getVendorOrder(vendor, vendorOrderId), { requestId: ctx.requestId });
});
