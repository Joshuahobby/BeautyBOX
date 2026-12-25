import type { NextRequest } from "next/server";
import { getOrderReviews } from "@/modules/reviews/reviews";
import { assertReviewsOn } from "@/modules/reviews/rows";
import { jsonResponse, withApi } from "@/server/http/api";
import { customerReading } from "@/server/http/customer";

export const dynamic = "force-dynamic";

// What the signed-in shopper can review on an order saved to their account, and what they wrote (DR-204).
export const GET = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  await assertReviewsOn();
  return jsonResponse(await getOrderReviews(await customerReading(request), orderId), { requestId: ctx.requestId });
});
