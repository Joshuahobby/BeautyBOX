import type { NextRequest } from "next/server";
import { jsonResponse, withApi } from "@/server/http/api";
import { staffFrom } from "@/server/http/staff";
import { staffVendorQuery } from "@/server/http/staff-schemas";
import { DomainError } from "@/modules/shared/errors";
import { listStaffVendors } from "@/modules/staff/vendors";

export const dynamic = "force-dynamic";

// Contract listStaffVendors (CC-49; ADMIN, OPERATIONS, FINANCE, SUPPORT): third-party shops only,
// longest-waiting application first. Summaries carry no phone, TIN, payout or document data.
export const GET = withApi(async (request: NextRequest, _params, ctx) => {
  const staff = await staffFrom(request, "vendors.read", ctx.requestId);
  const parsed = staffVendorQuery.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the filters.");
  const { status, q, cursor, limit } = parsed.data;
  return jsonResponse(await listStaffVendors(staff, { status, q, cursor: cursor ?? null, limit }), { requestId: ctx.requestId });
});
