import { vendorAppConfig } from "@/modules/vendors/push";
import { jsonResponse, withApi } from "@/server/http/api";

export const dynamic = "force-dynamic";

// Contract getVendorAppConfig (CC-51): the seller app's settings, with no session and no personal data.
// The push key appears only while seller push is on and VAPID is configured; the support contact is
// the public business number only. Never cached (private, no-store), so a switch change applies at once.
export const GET = withApi(async (_request, _params, ctx) =>
  jsonResponse(await vendorAppConfig(), { requestId: ctx.requestId }),
);
