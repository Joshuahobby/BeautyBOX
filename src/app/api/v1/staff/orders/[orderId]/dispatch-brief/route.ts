import type { NextRequest } from "next/server";
import { z } from "zod";
import { jsonResponse, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { getDispatchBrief } from "@/modules/fulfillment/stops";
import { notFound } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// Contract getOrderDispatchBrief (CC-54; ADMIN, OPERATIONS): the rider trips of an order, their
// pickups and the brief Operations sends the rider. It holds live pickup codes, so it needs
// fulfillment.write, is never cached and is never logged. The recipient is included only for a role
// that may read contact details (orders.readContact).
export const GET = withApi<{ orderId: string }>(async (request: NextRequest, { orderId }, ctx) => {
  if (!z.uuid().safeParse(orderId).success) throw notFound();
  const staff = await staffFrom(request, "fulfillment.write", ctx.requestId);
  return jsonResponse(await getDispatchBrief(staff, orderId), { requestId: ctx.requestId });
});
