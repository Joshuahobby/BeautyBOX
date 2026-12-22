import type { NextRequest } from "next/server";
import { z } from "zod";
import { assertSameOrigin, clientAddress, idempotencyKeyFrom, jsonResponse, readJson, withApi } from "@/server/http/api";
import { rateLimit } from "@/server/http/rate-limit";
import { guestFrom } from "@/server/http/session";
import { staffFrom } from "@/server/http/staff";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { respondToShopperChoice } from "@/modules/orders/choice";
import { notFound } from "@/modules/shared/errors";
import { resolveStaff } from "@/modules/staff/identity";

export const dynamic = "force-dynamic";

const shopperChoiceInput = z.strictObject({
  expectedVersion: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  choice: z.enum(["DELIVER_REMAINING", "CANCEL_REST"]),
  reason: z.string().trim().max(500).optional(),
});

// Contract respondToShopperChoice (CC-54): after part of an order was cancelled, the shopper chooses
// to have the rest delivered or to cancel it all. The order's own guest session may answer, and so
// may staff with orders.cancel, for the shopper. A signed-in staff member is always treated as
// staff (a role without orders.cancel is refused with 403, and the refusal is audited); anyone else
// needs the guest session, and another shopper's order is 404, like one that does not exist.
export const POST = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  assertSameOrigin(request);
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const staffState = await resolveStaff({
    cookies: { getAll: () => request.cookies.getAll().map((c) => ({ name: c.name, value: c.value })) },
    headers: request.headers,
  });
  let actor;
  if (staffState.kind === "OK") {
    actor = await staffFrom(request, "orders.cancel", ctx.requestId);
  } else {
    await rateLimit("orderAction", clientAddress(request));
    actor = await guestFrom(request);
  }
  const key = validateIdempotencyKey(idempotencyKeyFrom(request));
  const body = await readJson(request, shopperChoiceInput);
  const result = await respondToShopperChoice(actor, { orderId, ...body }, key, ctx.requestId);
  return jsonResponse(result, { requestId: ctx.requestId });
});
