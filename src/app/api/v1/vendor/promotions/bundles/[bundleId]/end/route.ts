import { z } from "zod";
import { notFound } from "@/modules/shared/errors";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertExpectedSeller } from "@/modules/vendors/onboarding";
import { endVendorBundle } from "@/modules/vendors/promotions";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorEndPromotionInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

export const POST = withApi<{ bundleId: string }>(async (request, { bundleId }, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request);
  if (!z.uuid().safeParse(bundleId).success) throw notFound();
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedSellerId } = await readJson(request, vendorEndPromotionInput);
  assertExpectedSeller(vendor, expectedSellerId);
  await endVendorBundle(vendor, bundleId, key, ctx.requestId);
  return jsonResponse({}, { requestId: ctx.requestId });
});
