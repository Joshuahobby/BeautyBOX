import { jsonResponse, withApi } from "@/server/http/api";
import { listPublicShops } from "@/modules/shops/shops";

export const dynamic = "force-dynamic";

export const GET = withApi(async (_request, _params, ctx) => {
  return jsonResponse({ items: await listPublicShops() }, { requestId: ctx.requestId, cache: "public-short" });
});
