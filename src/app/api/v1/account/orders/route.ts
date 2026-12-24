import type { NextRequest } from "next/server";
import { listCustomerOrders } from "@/modules/customers/orders";
import { jsonResponse, withApi } from "@/server/http/api";
import { requireCustomer } from "@/server/http/customer";
import { rateLimit } from "@/server/http/rate-limit";
import { viewerFrom } from "@/server/http/session";

export const dynamic = "force-dynamic";

// The orders saved to this account, 20 a page, and those this browser could still add (DR-200).
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const customer = await requireCustomer(request);
  await rateLimit("account", "customer:" + customer.customerId);
  const cursor = request.nextUrl.searchParams.get("cursor");
  return jsonResponse(await listCustomerOrders(customer, await viewerFrom(request, customer), cursor), { requestId: ctx.requestId });
});
