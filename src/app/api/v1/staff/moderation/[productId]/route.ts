import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { moderationItem } from "@/modules/staff/moderation";

export const dynamic = "force-dynamic";

// One third-party product for review (Phase 2 M2c; ADMIN, OPERATIONS), with the checks it needs.
export const GET = withApi<{ productId: string }>(async (request: NextRequest, { productId }, ctx) => {
  const staff = await staffFrom(request, "catalog.moderate", ctx.requestId);
  return jsonResponse(await moderationItem(staff, productId), { requestId: ctx.requestId });
});
