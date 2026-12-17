import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffModerationQuery } from "@/server/http/staff-schemas";
import { DomainError } from "@/modules/shared/errors";
import { moderationQueue } from "@/modules/staff/moderation";

export const dynamic = "force-dynamic";

// Staff → Moderation queue (Phase 2 M2c; ADMIN, OPERATIONS): third-party products in one review
// state, the one waiting longest first.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const staff = await staffFrom(request, "catalog.moderate", ctx.requestId);
  const parsed = staffModerationQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the filters.");
  return jsonResponse(await moderationQueue(staff, parsed.data), { requestId: ctx.requestId });
});
