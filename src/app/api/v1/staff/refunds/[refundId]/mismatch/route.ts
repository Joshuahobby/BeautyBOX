import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { refundMismatchInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { resolveRefundMismatch } from "@/modules/refunds/mismatch";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract resolveRefundMismatch (CC-54; ADMIN, FINANCE): Finance settles a refund whose amount at
// the provider differs from the amount approved.
export const POST = withApi<{ refundId: string }>(async (request: NextRequest, { refundId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(refundId).success) throw notFound();
  const staff = await staffFrom(request, "refunds.approve", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, refundMismatchInput);
  return jsonResponse(await resolveRefundMismatch(staff, refundId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
