import type { NextRequest } from "next/server";
import { favoriteIds, listFavorites } from "@/modules/customers/favorites";
import { jsonResponse, withApi } from "@/server/http/api";
import { customerReading } from "@/server/http/customer";

export const dynamic = "force-dynamic";

// The favourites the shop shows now, or with ?view=ids only the saved product ids, for marking hearts.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const customer = await customerReading(request);
  const body = request.nextUrl.searchParams.get("view") === "ids"
    ? { productIds: await favoriteIds(customer) }
    : { items: await listFavorites(customer) };
  return jsonResponse(body, { requestId: ctx.requestId });
});
