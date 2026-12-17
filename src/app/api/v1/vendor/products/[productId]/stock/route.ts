import { z } from "zod";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { changeVendorStock } from "@/modules/vendors/stock";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { changeVendorStockInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

export const POST = withApi<{ productId: string }>(async (request, { productId }, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  if (!z.uuid().safeParse(productId).success) throw notFound();
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId, ...input } = await readJson(request, changeVendorStockInput);
  assertExpectedSeller(vendor, expectedSellerId);
  const result = await changeVendorStock(vendor, { ...input, productId }, key, ctx.requestId);
  return jsonResponse(result, { requestId: ctx.requestId });
});
