import { NextResponse, type NextRequest } from "next/server";
import { ownReviewId, removeReview, saveReview } from "@/modules/reviews/reviews";
import { assertReviewsOn } from "@/modules/reviews/rows";
import { jsonResponse, readJson, withApi } from "@/server/http/api";
import { customerChanging } from "@/server/http/customer";
import { reviewInput } from "@/server/http/schemas";

export const dynamic = "force-dynamic";

type Params = { orderId: string; targetId: string };
const target = (targetId: string) => ({ kind: "SHOP" as const, vendorOrderId: targetId });

// Writes or changes the review of one shop's part of an order (DR-204). Something of another customer answers 404.
export const PUT = withApi<Params>(async (request: NextRequest, { orderId, targetId }, ctx) => {
  await assertReviewsOn();
  const { customer, idempotencyKey } = await customerChanging(request, "accountChange");
  const review = await saveReview(customer, orderId, target(targetId), await readJson(request, reviewInput), idempotencyKey, ctx.requestId);
  return jsonResponse(review, { requestId: ctx.requestId });
});

export const DELETE = withApi<Params>(async (request: NextRequest, { orderId, targetId }, ctx) => {
  await assertReviewsOn();
  const { customer, idempotencyKey } = await customerChanging(request, "accountChange");
  await removeReview(customer, await ownReviewId(customer, orderId, target(targetId)), idempotencyKey, ctx.requestId);
  return new NextResponse(null, { status: 204, headers: { "Cache-Control": "private, no-store, max-age=0" } });
});
