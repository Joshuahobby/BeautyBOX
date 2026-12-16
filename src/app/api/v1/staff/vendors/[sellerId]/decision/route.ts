import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffVendorDecisionInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { applyVendorDecision } from "@/modules/staff/vendors";

export const dynamic = "force-dynamic";

// Contract decideStaffVendor (CC-49; ADMIN, OPERATIONS): approve or reject an application, suspend or
// resume an approved shop. Versioned and idempotent.
export const POST = withApi<{ sellerId: string }>(async (request: NextRequest, { sellerId }, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "vendors.approve", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, staffVendorDecisionInput);
  return jsonResponse(await applyVendorDecision(staff, sellerId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
