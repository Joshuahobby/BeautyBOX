import type { NextRequest } from "next/server";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { z } from "zod";
import { notFound } from "@/modules/shared/errors";
import { MAX_KYC_BYTES, uploadLocalKycQuarantine } from "@/modules/vendors/kyc";
import { assertSameOrigin, jsonResponse, withApi } from "@/server/http/api";
import { boundedBody } from "@/server/http/upload-body";
import { vendorFrom } from "@/server/http/vendor";

export const dynamic = "force-dynamic";

// Local-storage quarantine target (hosted storage uses a signed URL instead). Only the shop that
// created the document can send its bytes; another shop's document looks like a missing one.
export const PUT = withApi<{ docId: string }>(async (request: NextRequest, { docId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(docId).success) throw notFound();
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true });
  assertExpectedSeller(vendor, request.nextUrl.searchParams.get("expectedSellerId"));
  const bytes = await boundedBody(request, MAX_KYC_BYTES, "Documents must be 10 MB or smaller.");
  await uploadLocalKycQuarantine(vendor, docId, bytes, request.headers.get("content-type"));
  return jsonResponse({ docId, received: true }, { requestId: ctx.requestId });
});
