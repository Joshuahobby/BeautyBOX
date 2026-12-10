import type { NextRequest } from "next/server";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffDraftInput } from "@/server/http/staff-schemas";
import { prepareStaffCheckout } from "@/modules/orders/staff-draft";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
export const dynamic = "force-dynamic";
export const POST = withApi(async (request: NextRequest, _params, ctx) => {
  assertSameOrigin(request);
  const staff = await staffFrom(request, "orders.payment", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, staffDraftInput);
  return jsonResponse(await prepareStaffCheckout(staff, body, key, ctx.requestId), { status: 201, requestId: ctx.requestId });
});
