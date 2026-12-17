import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffModerationDecisionInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { decideModeration } from "@/modules/staff/moderation";

export const dynamic = "force-dynamic";

// Approve, send back or pause a third-party product (Phase 2 M2c; ADMIN, OPERATIONS). Versioned and
// idempotent. Approval needs every check ticked; sending back and pausing need a note for the seller.
export const POST = withApi<{ productId: string }>(async (request: NextRequest, { productId }, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "catalog.moderate", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, staffModerationDecisionInput);
  return jsonResponse(await decideModeration(staff, productId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
