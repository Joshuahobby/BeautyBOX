import { shopperConfig } from "@/modules/settings/mobile";
import { jsonResponse, withApi } from "@/server/http/api";

export const dynamic = "force-dynamic";
export const GET = withApi(async (_request, _params, ctx) =>
  jsonResponse(await shopperConfig(), { requestId: ctx.requestId }),
);
