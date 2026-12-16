import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { enrollVendorDevice, revokeVendorDevice, vendorDeviceEnrolled } from "@/modules/vendors/push";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorPushEnrollInput, vendorPushRevokeInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// A seller may turn alerts on from the first sign-in, while the application is a draft or in review.
const access = { allowDraft: true, allowPending: true } as const;

// Contract enrollVendorDevice (CC-51): turn on seller alerts on this browser for the signed-in member.
// The seller and member come from the session, never from the body.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, ctx.requestId, access);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, vendorPushEnrollInput);
  return jsonResponse(await enrollVendorDevice(vendor, body, key, ctx.requestId), { requestId: ctx.requestId });
});

// Contract checkVendorDevice (CC-51): is this exact browser subscription enrolled and active for the
// signed-in member? Reads only. The seller app shows alerts as on only when this answers true.
export const PUT = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, ctx.requestId, access);
  const body = await readJson(request, vendorPushEnrollInput);
  return jsonResponse(await vendorDeviceEnrolled(vendor, body), { requestId: ctx.requestId });
});

// Contract revokeVendorDevice (CC-51): turn alerts off on this browser. Another member's or another
// seller's browser is answered exactly like one that was never enrolled (404).
export const DELETE = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, ctx.requestId, access);
  const body = await readJson(request, vendorPushRevokeInput);
  await revokeVendorDevice(vendor, body, ctx.requestId);
  return jsonResponse({ enrolled: false }, { requestId: ctx.requestId });
});
