import "server-only";
import type { NextRequest } from "next/server";
import { requireEligibleVendorContext, type VendorAccessOptions } from "@/modules/vendors/identity";
import { clientAddress } from "./api";

export function vendorFrom(
  request: NextRequest,
  options: Pick<VendorAccessOptions, "allowDraft" | "allowPending" | "allowClosed" | "allowRecoveryEnrollment"> = {},
) {
  return requireEligibleVendorContext(
    { cookies: request.cookies, headers: request.headers },
    { ...options, ip: clientAddress(request), userAgent: request.headers.get("user-agent") ?? "" },
  );
}
