import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffRequoteInput } from "@/server/http/staff-schemas";
import { rateLimit } from "@/server/http/rate-limit";
import { requoteStaffOrder } from "@/modules/payments/staff-request";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const staff = await staffFrom(request, "orders.payment", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedVersion } = await readJson(request, staffRequoteInput);
  await rateLimit("quote", `staff:${staff.staffId}`);
  return jsonResponse(await requoteStaffOrder(staff, orderId, expectedVersion, key, ctx.requestId), { requestId: ctx.requestId });
});
