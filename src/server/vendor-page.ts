import "server-only";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { resolveVendor, type VendorAccessOptions } from "@/modules/vendors/identity";
import { clientAddressFrom } from "@/server/http/client-address";

export async function vendorPageAccess(options: Pick<VendorAccessOptions, "allowDraft" | "allowPending" | "allowClosed"> = {}) {
  const requestHeaders = await headers();
  const state = await resolveVendor({ headers: requestHeaders, cookies: await cookies() }, {
    ...options,
    ip: clientAddressFrom(requestHeaders),
    userAgent: requestHeaders.get("user-agent") ?? "",
  });
  if (state.kind === "SIGNED_OUT") redirect("/vendor/sign-in");
  if (state.kind === "MFA_REQUIRED") redirect("/vendor/mfa");
  // A seller signs in the way they signed up (DR-162); the sign-in page says which way.
  if (state.kind === "USE_PASSWORD") redirect("/vendor/sign-in?error=use-password");
  if (state.kind === "USE_GOOGLE") redirect("/vendor/sign-in?error=use-google");
  return state;
}

/**
 * The seller workspace's access check (draft and in-review shops included), resolved once per request.
 * Layouts render in parallel with pages, so the workspace layout, the tab or focused layout and the
 * page each call this; they share one answer, and each still refuses to render without it.
 */
export const vendorWorkspaceAccess = cache(() => vendorPageAccess({ allowDraft: true, allowPending: true }));

/**
 * The area a closed shop's owner can still open: the shop's money and statements, read only (DR-215). It is the only
 * page access that lets a closed shop in; the workspace above never does.
 */
export const vendorClosedAccess = cache(() => vendorPageAccess({ allowClosed: true }));

/**
 * The pages of an earlier, closed shop of the same sign-in (DR-223): its money and statements, read only. The
 * sign-in's current shop may be an application, an approved shop or a closed one; which earlier shop may be read is
 * checked against the sign-in on each page (earlierShopOf).
 */
export const vendorEarlierShopAccess = cache(() => vendorPageAccess({ allowDraft: true, allowPending: true, allowClosed: true }));
