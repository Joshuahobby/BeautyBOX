import { z } from "zod";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { getVendorProduct, updateVendorProduct } from "@/modules/vendors/products";
import { PRODUCT_BODY_BYTES, updateVendorProductInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

export const GET = withApi<{ productId: string }>(async (request, { productId }, ctx) => {
  const vendor = await vendorFrom(request);
  assertExpectedSeller(vendor, request.nextUrl.searchParams.get("expectedSellerId"));
  if (!z.uuid().safeParse(productId).success) throw notFound();
  return jsonResponse(await getVendorProduct(vendor, productId), { requestId: ctx.requestId });
});

export const PATCH = withApi<{ productId: string }>(async (request, { productId }, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  if (!z.uuid().safeParse(productId).success) throw notFound();
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const input = await readJson(request, updateVendorProductInput, { maxBytes: PRODUCT_BODY_BYTES });
  assertExpectedSeller(vendor, input.expectedSellerId);
  const result = await updateVendorProduct(vendor, productId, input, key, ctx.requestId);
  return jsonResponse(result, { requestId: ctx.requestId });
});
