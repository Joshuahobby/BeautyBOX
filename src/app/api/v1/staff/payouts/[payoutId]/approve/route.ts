import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { payoutApproveInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { approvePayout } from "@/modules/payouts/payouts";
import { payoutJson } from "@/modules/payouts/read";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract approveStaffPayout (CC-54; ADMIN, FINANCE): a second person approves a draft payout
// (dual control). A refusal carries payoutCode.
export const POST = withApi<{ payoutId: string }>(async (request: NextRequest, { payoutId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(payoutId).success) throw notFound();
  const staff = await staffFrom(request, "payouts.execute", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, payoutApproveInput);
  return jsonResponse(payoutJson(await approvePayout(staff, payoutId, body, key, ctx.requestId)), { requestId: ctx.requestId });
});
