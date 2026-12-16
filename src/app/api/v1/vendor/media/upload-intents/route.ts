import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { createVendorBrandingIntent } from "@/modules/media/uploads";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorMediaIntentInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract createVendorMediaUploadIntent: shop logo or banner. The server picks the storage key.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, ctx.requestId, { allowDraft: true });
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, vendorMediaIntentInput);
  return jsonResponse(await createVendorBrandingIntent(vendor, body, key, ctx.requestId), { requestId: ctx.requestId });
});
