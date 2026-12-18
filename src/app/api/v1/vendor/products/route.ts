import { z } from "zod";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { listVendorProducts, submitVendorProduct } from "@/modules/vendors/products";
import { PRODUCT_BODY_BYTES, submitVendorProductInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

export const GET = withApi(async (request, _params, ctx) => {
  const vendor = await vendorFrom(request);
  assertExpectedSeller(vendor, request.nextUrl.searchParams.get("expectedSellerId"));
  const cursor = request.nextUrl.searchParams.get("cursor") ?? undefined;
  if (cursor !== undefined && !z.uuid().safeParse(cursor).success) throw notFound();
  return jsonResponse(await listVendorProducts(vendor, cursor), { requestId: ctx.requestId });
});

export const POST = withApi(async (request, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const input = await readJson(request, submitVendorProductInput, { maxBytes: PRODUCT_BODY_BYTES });
  assertExpectedSeller(vendor, input.expectedSellerId);
  const result = await submitVendorProduct(vendor, input, key, ctx.requestId);
  return jsonResponse(result, { status: 201, requestId: ctx.requestId });
});
