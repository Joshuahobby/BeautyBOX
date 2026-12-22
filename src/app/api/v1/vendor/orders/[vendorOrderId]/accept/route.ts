import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorOrderStepInput } from "@/server/http/vendor-schemas";
import { acceptVendorOrder } from "@/modules/fulfillment/stops";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { vendorOrderActionResult, vendorSliceOrderId } from "@/modules/orders/vendor-views";
import { notFound } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";

export const dynamic = "force-dynamic";

// Contract acceptVendorOrder (CC-54): the shop accepts its own paid order. The order is found on
// the server from the shop's own slice, so another shop's slice is 404 before anything else.
export const POST = withApi<{ vendorOrderId: string }>(async (request: NextRequest, { vendorOrderId }, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  if (!z.uuid().safeParse(vendorOrderId).success) throw notFound();
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, vendorOrderStepInput);
  assertExpectedSeller(vendor, body.expectedSellerId);
  const orderId = await vendorSliceOrderId(vendor, vendorOrderId);
  await acceptVendorOrder(vendor, { orderId, vendorOrderId, expectedOrderVersion: body.expectedOrderVersion }, key, ctx.requestId);
  return jsonResponse(await vendorOrderActionResult(vendor, vendorOrderId), { requestId: ctx.requestId });
});
