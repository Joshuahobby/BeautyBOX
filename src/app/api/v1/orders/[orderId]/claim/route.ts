import type { NextRequest } from "next/server";
import { claimOrder } from "@/modules/customers/claims";
import { jsonResponse, withApi } from "@/server/http/api";
import { customerChanging } from "@/server/http/customer";
import { viewerFrom } from "@/server/http/session";

export const dynamic = "force-dynamic";

// Saves an order this browser can open to the signed-in account (DR-200). An order it cannot open is 404,
// like one that does not exist.
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  const { customer, idempotencyKey } = await customerChanging(request);
  return jsonResponse(await claimOrder(customer, orderId, await viewerFrom(request, customer), idempotencyKey, ctx.requestId), { requestId: ctx.requestId });
});
