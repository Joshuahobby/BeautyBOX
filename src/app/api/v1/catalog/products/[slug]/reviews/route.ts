import type { NextRequest } from "next/server";
import { listProductReviews } from "@/modules/reviews/public";
import { assertReviewsOn } from "@/modules/reviews/rows";
import { jsonResponse, withApi } from "@/server/http/api";

export const dynamic = "force-dynamic";

// The reviews of a product, 10 a page, the newest first (DR-204). Cached as briefly as the product itself.
export const GET = withApi<{ slug: string }>(async (request: NextRequest, { slug }, ctx) => {
  await assertReviewsOn();
  const page = await listProductReviews(slug.slice(0, 120), request.nextUrl.searchParams.get("cursor"));
  return jsonResponse(page, { requestId: ctx.requestId, cache: "public-short" });
});
