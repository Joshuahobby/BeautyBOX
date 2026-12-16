import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffVendorMfaResetInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { resetVendorMfa } from "@/modules/staff/vendors";

export const dynamic = "force-dynamic";

// Contract resetStaffVendorMfa (CC-49; ADMIN): puts the owner into recovery, holds payouts and revokes
// the vendor's sessions. A provider failure is a retryable 503 under the same Idempotency-Key.
export const POST = withApi<{ sellerId: string }>(async (request: NextRequest, { sellerId }, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "staff.manage", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, staffVendorMfaResetInput);
  return jsonResponse(await resetVendorMfa(staff, sellerId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
