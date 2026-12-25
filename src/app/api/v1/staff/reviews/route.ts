import type { NextRequest } from "next/server";
import { staffReviews } from "@/modules/reviews/moderation";
import { assertReviewsOn } from "@/modules/reviews/rows";
import { DomainError } from "@/modules/shared/errors";
import { jsonResponse, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffReviewQuery } from "@/server/http/staff-schemas";

export const dynamic = "force-dynamic";

// Staff → Reviews (DR-204; reviews.moderate): waiting for a check, reported, or all.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  await assertReviewsOn();
  const staff = await staffFrom(request, "reviews.moderate", ctx.requestId);
  const parsed = staffReviewQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the filters.");
  return jsonResponse(await staffReviews(staff, parsed.data), { requestId: ctx.requestId });
});
