import type { NextRequest } from "next/server";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { z } from "zod";
import { MAX_UPLOAD_BYTES, receiveVendorBrandingContent } from "@/modules/media/uploads";
import { notFound } from "@/modules/shared/errors";
import { assertSameOrigin, jsonResponse, withApi } from "@/server/http/api";
import { boundedBody } from "@/server/http/upload-body";
import { vendorFrom } from "@/server/http/vendor";

export const dynamic = "force-dynamic";

// Local-storage upload target for an intent (hosted storage uses a signed URL instead).
// Only the vendor who created the intent can send its bytes.
export const PUT = withApi<{ uploadId: string }>(async (request: NextRequest, { uploadId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(uploadId).success) throw notFound();
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true });
  assertExpectedSeller(vendor, request.nextUrl.searchParams.get("expectedSellerId"));
  const bytes = await boundedBody(request, MAX_UPLOAD_BYTES, "Images must be 10 MB or smaller.");
  await receiveVendorBrandingContent(vendor, uploadId, request.headers.get("content-type"), bytes);
  return jsonResponse({ uploadId, received: true }, { requestId: ctx.requestId });
});
