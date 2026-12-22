import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { payoutDestinationVerifyInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { verifyPayoutDestination } from "@/modules/payouts/destination";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract verifyStaffVendorPayoutDestination (CC-54; ADMIN, FINANCE): Finance confirms the shop's
// current payout destination. The destination itself is never sent or returned.
export const POST = withApi<{ sellerId: string }>(async (request: NextRequest, { sellerId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(sellerId).success) throw notFound();
  const staff = await staffFrom(request, "payouts.execute", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, payoutDestinationVerifyInput);
  return jsonResponse(await verifyPayoutDestination(staff, sellerId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
