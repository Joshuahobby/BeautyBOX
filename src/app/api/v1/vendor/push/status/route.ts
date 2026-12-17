import type { NextRequest } from "next/server";
import { vendorDeviceEnrolled } from "@/modules/vendors/push";
import { assertSameOrigin, jsonResponse, readJson, withApi } from "@/server/http/api";
import { vendorFrom } from "@/server/http/vendor";
import { vendorPushEnrollInput } from "@/server/http/vendor-schemas";

export const dynamic = "force-dynamic";

// Contract checkVendorDevice (CC-51): is this exact browser subscription enrolled and active for the
// signed-in member? No idempotency key: the only write is a "last seen" time on the member's own
// confirmed enrolment, at most once an hour, and repeating it changes nothing. POST, not GET, because
// the subscription keys must never travel in a URL. Its own rate limit (vendorPushStatus). The seller
// app shows alerts as on only when this answers true.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const vendor = await vendorFrom(request, { allowDraft: true, allowPending: true });
  const body = await readJson(request, vendorPushEnrollInput);
  return jsonResponse(await vendorDeviceEnrolled(vendor, body), { requestId: ctx.requestId });
});
