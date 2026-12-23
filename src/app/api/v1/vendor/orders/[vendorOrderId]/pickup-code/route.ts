import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorPickupCodeInput } from "@/server/http/vendor-schemas";
import { confirmStopPickupByCode } from "@/modules/fulfillment/stops";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { vendorOrderActionResult, vendorSliceOrderId } from "@/modules/orders/vendor-views";
import { notFound } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";

export const dynamic = "force-dynamic";

// Contract confirmVendorOrderPickup (CC-54): the shop types the four digits the rider reads out, and
// the goods are handed over. The code is checked by the module and is never logged, audited or
// echoed here; too many wrong codes lock the pickup for Operations. Another shop's slice is 404.
export const POST = withApi<{ vendorOrderId: string }>(async (request: NextRequest, { vendorOrderId }, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  if (!z.uuid().safeParse(vendorOrderId).success) throw notFound();
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, vendorPickupCodeInput);
  assertExpectedSeller(vendor, body.expectedSellerId);
  const orderId = await vendorSliceOrderId(vendor, vendorOrderId);
  await confirmStopPickupByCode(vendor, { orderId, vendorOrderId, code: body.code }, key, ctx.requestId);
  return jsonResponse(await vendorOrderActionResult(vendor, vendorOrderId), { requestId: ctx.requestId });
});
