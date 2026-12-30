import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { vendorClosedAccess, vendorWorkspaceAccess } from "@/server/vendor-page";

export const metadata: Metadata = { title: "Seller workspace", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

// Every seller page re-checks identity, two-step verification and shop status on each request;
// the API checks again for every action (hiding a link is a convenience, never security).
// The frame is chosen by the route group below: (tabs) for the five tabs, (focused) for screens
// with a back bar.
export default async function VendorWorkspaceLayout({ children }: { children: React.ReactNode }) {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") {
    // A closed shop's owner is not locked out without a word: their money and statements stay open to read (DR-215).
    const closed = await vendorClosedAccess();
    if (closed.kind === "OK" && closed.vendor.sellerStatus === "CLOSED") redirect("/vendor/closed");
    return <NoVendorAccess />;
  }
  return children;
}
