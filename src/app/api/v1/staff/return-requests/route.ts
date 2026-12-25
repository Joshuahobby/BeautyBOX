import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffReturnRequestQuery } from "@/server/http/staff-schemas";
import { assertReturnRequestsOn, listReturnRequests } from "@/modules/returns/requests";
import { DomainError } from "@/modules/shared/errors";

export const dynamic = "force-dynamic";

// The shoppers' return requests, the oldest first and closed ones the newest first (Phase 2 M4b, DR-203; ADMIN,
// OPERATIONS, SUPPORT). The details a shopper wrote may be personal, so reading them needs the same capability as the
// contact details of an order.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  // While the switch is off, for as long as any request is still open.
  await assertReturnRequestsOn("ANY");
  const staff = await staffFrom(request, "orders.readContact", ctx.requestId);
  const parsed = staffReturnRequestQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the filters.");
  return jsonResponse(await listReturnRequests(staff, parsed.data), { requestId: ctx.requestId });
});
