import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, clientAddress, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffPayRequestInput } from "@/server/http/staff-schemas";
import { rateLimit } from "@/server/http/rate-limit";
import { afterResponse } from "@/server/http/after";
import { runDueJobs } from "@/modules/jobs/worker";
import { requestStaffPayment } from "@/modules/payments/staff-request";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const staff = await staffFrom(request, "orders.payment", ctx.requestId);
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const { expectedVersion, customerConfirmed: _customerConfirmed, ...body } = await readJson(request, staffPayRequestInput);
  await rateLimit("paymentSession", `staff:${staff.staffId}`);
  await rateLimit("paymentAddress", clientAddress(request));
  const result = await requestStaffPayment(staff, orderId, expectedVersion, body, key, ctx.requestId);
  if (!result.replayed) afterResponse(() => runDueJobs({ batchSize: 5, maxRuntimeMs: 10_000 }));
  return jsonResponse({ attemptId: result.attemptId, replayed: result.replayed }, { status: 202, requestId: ctx.requestId });
});
