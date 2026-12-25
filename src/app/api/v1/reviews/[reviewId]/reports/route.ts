import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { reporterHash, reportReview } from "@/modules/reviews/public";
import { assertReviewsOn } from "@/modules/reviews/rows";
import { assertSameOrigin, clientAddress, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { rateLimit } from "@/server/http/rate-limit";
import { reviewReportInput } from "@/server/http/schemas";

export const dynamic = "force-dynamic";

// Any visitor can report a public review once (DR-204). It only puts the review in front of staff.
export const POST = withApi<{ reviewId: string }>(async (request: NextRequest, { reviewId }, ctx) => {
  await assertReviewsOn();
  assertSameOrigin(request);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const address = clientAddress(request);
  await rateLimit("reviewReport", address);
  const { reason } = await readJson(request, reviewReportInput);
  return jsonResponse(await reportReview(reviewId, reason, reporterHash(address), key, ctx.requestId), { requestId: ctx.requestId });
});
