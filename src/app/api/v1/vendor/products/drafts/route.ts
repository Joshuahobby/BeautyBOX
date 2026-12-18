import { z } from "zod";
import { notFound } from "@/modules/shared/errors";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { assertSameOrigin, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { getVendorProductDraft, saveVendorProductDraft } from "@/modules/vendors/products";
import { PRODUCT_BODY_BYTES, vendorProductDraftInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

export const GET = withApi(async (request, _params, ctx) => {
  const vendor = await vendorFrom(request);
  assertExpectedSeller(vendor, request.nextUrl.searchParams.get("expectedSellerId"));
  const id = request.nextUrl.searchParams.get("draftId") ?? undefined;
  if (id !== undefined && !z.uuid().safeParse(id).success) throw notFound();
  return jsonResponse(await getVendorProductDraft(vendor, id), { requestId: ctx.requestId });
});

export const PUT = withApi(async (request, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  const input = await readJson(request, vendorProductDraftInput, { maxBytes: PRODUCT_BODY_BYTES });
  assertExpectedSeller(vendor, input.expectedSellerId);
  return jsonResponse(await saveVendorProductDraft(vendor, input, ctx.requestId), { requestId: ctx.requestId });
});
