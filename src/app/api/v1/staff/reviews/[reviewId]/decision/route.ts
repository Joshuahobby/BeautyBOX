import type { NextRequest } from "next/server";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { decideReview } from "@/modules/reviews/moderation";
import { assertReviewsOn } from "@/modules/reviews/rows";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { rateLimit } from "@/server/http/rate-limit";
import { staffFrom } from "@/server/http/staff";
import { staffReviewDecisionInput } from "@/server/http/staff-schemas";

export const dynamic = "force-dynamic";

// Publish or hide the words of a review, hide the whole review, or let it count again (DR-204;
// reviews.moderate). Versioned and idempotent, with a reason.
export const POST = withApi<{ reviewId: string }>(async (request: NextRequest, { reviewId }, ctx) => {
  await assertReviewsOn();
  assertSameOrigin(request);
  const staff = await staffFrom(request, "reviews.moderate", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  await rateLimit("reviewDecision", staff.staffId);
  const body = await readJson(request, staffReviewDecisionInput);
  return jsonResponse(await decideReview(staff, reviewId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
