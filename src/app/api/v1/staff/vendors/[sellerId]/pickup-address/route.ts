import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { getStaffPickupAddress } from "@/modules/staff/pickup-address";

export const dynamic = "force-dynamic";

// Contract getStaffVendorPickupAddress (CC-60; all four staff roles): the shop's pickup address and the
// request to move it that is waiting, if any.
export const GET = withApi<{ sellerId: string }>(async (request: NextRequest, { sellerId }, ctx) => {
  const staff = await staffFrom(request, "vendors.read", ctx.requestId);
  return jsonResponse(await getStaffPickupAddress(staff, sellerId), { requestId: ctx.requestId });
});
