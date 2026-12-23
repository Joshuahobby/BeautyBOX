import { jsonResponse, withApi } from "@/server/http/api";
import { getPublicShopSummary } from "@/modules/shops/shops";

export const dynamic = "force-dynamic";

// The shop's products are read page by page from GET /catalog/products?shop=<slug>.
export const GET = withApi<{ slug: string }>(async (_request, { slug }, ctx) => {
  const result = await getPublicShopSummary(slug);
  const body =
    result.kind === "OPEN" ? { status: "OPEN" as const, shop: result.shop } : { status: "PAUSED" as const, shopName: result.shopName, slug: result.slug };
  return jsonResponse(body, { requestId: ctx.requestId, cache: "public-short" });
});
