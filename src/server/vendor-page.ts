import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { resolveVendor, type VendorAccessOptions } from "@/modules/vendors/identity";

export async function vendorPageAccess(options: Pick<VendorAccessOptions, "allowDraft" | "allowPending"> = {}) {
  const requestHeaders = await headers();
  const state = await resolveVendor({ headers: requestHeaders, cookies: await cookies() }, {
    ...options,
    ip: requestHeaders.get("x-forwarded-for")?.split(",")[0]?.trim() || "local",
    userAgent: requestHeaders.get("user-agent") ?? "",
  });
  if (state.kind === "SIGNED_OUT") redirect("/vendor/sign-in");
  if (state.kind === "MFA_REQUIRED") redirect("/vendor/mfa");
  return state;
}
