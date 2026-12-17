import type { NextRequest } from "next/server";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { z } from "zod";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";
import { finalizeKycDocument } from "@/modules/vendors/kyc";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";

export const dynamic = "force-dynamic";

// Contract finalizeVendorKycDocument: decode, flatten and re-encode the quarantined file. It
// takes no body and repeating it returns the same result.
export const POST = withApi<{ docId: string }>(async (request: NextRequest, { docId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(docId).success) throw notFound();
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true });
  assertExpectedSeller(vendor, request.nextUrl.searchParams.get("expectedSellerId"));
  validateIdempotencyKey(idempotencyKeyFrom(request));
  return jsonResponse(await finalizeKycDocument(vendor, docId, ctx.requestId), { requestId: ctx.requestId });
});
