import "server-only";
import type { NextRequest } from "next/server";
import { requireEligibleVendorContext, type VendorAccessOptions } from "@/modules/vendors/identity";
import { clientAddress } from "./api";

export function vendorFrom(
  request: NextRequest,
  requestId: string,
  options: Pick<VendorAccessOptions, "allowDraft" | "allowPending" | "allowRecoveryEnrollment"> = {},
) {
  return requireEligibleVendorContext(
    { cookies: request.cookies, headers: request.headers, requestId },
    { ...options, ip: clientAddress(request), userAgent: request.headers.get("user-agent") ?? "" },
  );
}
