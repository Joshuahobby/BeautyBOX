import type { NextRequest } from "next/server";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { z } from "zod";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { finalizeVendorBranding } from "@/modules/media/uploads";
import { notFound } from "@/modules/shared/errors";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorMediaFinalizeInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract finalizeVendorMedia: decode and verify the bytes, then store a private WebP derivative.
export const POST = withApi<{ uploadId: string }>(async (request: NextRequest, { uploadId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(uploadId).success) throw notFound();
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true });
  assertExpectedSeller(vendor, request.nextUrl.searchParams.get("expectedSellerId"));
  validateIdempotencyKey(idempotencyKeyFrom(request));
  const { alt } = await readJson(request, vendorMediaFinalizeInput);
  return jsonResponse(await finalizeVendorBranding(vendor, uploadId, alt, ctx.requestId), { requestId: ctx.requestId });
});
