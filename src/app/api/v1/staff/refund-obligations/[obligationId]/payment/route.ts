import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { directRefundInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { recordDirectRefund } from "@/modules/refunds/direct";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract recordDirectRefund (CC-59; ADMIN, FINANCE): records that BeautyBOX has paid a shopper directly what the
// payment could no longer refund. It moves no money.
export const POST = withApi<{ obligationId: string }>(async (request: NextRequest, { obligationId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(obligationId).success) throw notFound();
  const staff = await staffFrom(request, "refunds.approve", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, directRefundInput);
  return jsonResponse(await recordDirectRefund(staff, obligationId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
