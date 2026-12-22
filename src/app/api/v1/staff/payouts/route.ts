import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { payoutReserveInput, staffPayoutQuery } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { reservePayout } from "@/modules/payouts/payouts";
import { listStaffPayouts, payoutJson } from "@/modules/payouts/read";
import { DomainError } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract listStaffPayouts (CC-54; ADMIN, FINANCE): the Finance payout queue, newest first. The
// destination is shown only as it was masked when the payout was reserved.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const staff = await staffFrom(request, "payouts.read", ctx.requestId);
  const parsed = staffPayoutQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the filters.");
  const { state, sellerId, cursor, limit } = parsed.data;
  return jsonResponse(await listStaffPayouts(staff, { state, sellerId, cursor: cursor ?? null, limit }), { requestId: ctx.requestId });
});

// Contract reserveStaffPayout (CC-54; ADMIN, FINANCE): reserves a payout of a shop's matured balance
// as a DRAFT. A refusal carries payoutCode, saying which rule refused it.
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "payouts.execute", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, payoutReserveInput);
  return jsonResponse(payoutJson(await reservePayout(staff, body, key, ctx.requestId)), { status: 201, requestId: ctx.requestId });
});
