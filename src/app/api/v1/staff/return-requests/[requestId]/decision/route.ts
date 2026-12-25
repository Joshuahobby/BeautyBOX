import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { rateLimit } from "@/server/http/rate-limit";
import { staffFrom } from "@/server/http/staff";
import { returnDecisionInput } from "@/server/http/staff-schemas";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { assertReturnRequestsOn, decideReturnRequest } from "@/modules/returns/requests";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Approves, declines or closes a return request (Phase 2 M4b, DR-203; ADMIN, OPERATIONS). It moves no money:
// what comes back is recorded with recordOrderReturn, which completes the request.
export const POST = withApi<{ requestId: string }>(async (request: NextRequest, { requestId }, ctx) => {
  // While the switch is off, for as long as any request is still open.
  await assertReturnRequestsOn("ANY");
  assertSameOrigin(request);
  if (!z.uuid().safeParse(requestId).success) throw notFound();
  const staff = await staffFrom(request, "fulfillment.write", ctx.requestId);
  await rateLimit("returnDecision", `staff:${staff.staffId}`);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, returnDecisionInput);
  return jsonResponse(await decideReturnRequest(staff, requestId, body, key, ctx.requestId), { requestId: ctx.requestId });
});
