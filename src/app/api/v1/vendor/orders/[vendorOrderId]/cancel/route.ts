import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorOrderCancelInput } from "@/server/http/vendor-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { cancelVendorOrder } from "@/modules/orders/slice-commands";
import { vendorOrderActionResult, vendorSliceOrderId } from "@/modules/orders/vendor-views";
import { notFound } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";

export const dynamic = "force-dynamic";

// Contract cancelVendorOrder (CC-54): the shop cancels its own order before the rider collects it.
// The answer says only where the shop's own slice stands: what the cancel means for the shopper's
// order (its delivery fee, its refund, its other shops) is not the shop's to see. Another shop's
// slice is 404: the slice is looked up for this shop before the command runs. The command gets the
// signed-in member itself, and checks under the seller lock that the shop and the member are still
// in good standing: a suspension or a credential reset that lands meanwhile is 403.
export const POST = withApi<{ vendorOrderId: string }>(async (request: NextRequest, { vendorOrderId }, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  if (!z.uuid().safeParse(vendorOrderId).success) throw notFound();
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, vendorOrderCancelInput);
  assertExpectedSeller(vendor, body.expectedSellerId);
  const orderId = await vendorSliceOrderId(vendor, vendorOrderId);
  await cancelVendorOrder(
    vendor,
    { orderId, vendorOrderId, expectedVersion: body.expectedOrderVersion, reason: body.reason },
    key,
    ctx.requestId,
  );
  return jsonResponse(await vendorOrderActionResult(vendor, vendorOrderId), { requestId: ctx.requestId });
});
