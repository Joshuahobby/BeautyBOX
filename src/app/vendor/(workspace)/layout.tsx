import type { Metadata } from "next";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const metadata: Metadata = { title: "Seller workspace", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

// Every seller page re-checks identity, two-step verification and shop status on each request;
// the API checks again for every action (hiding a link is a convenience, never security).
// The frame is chosen by the route group below: (tabs) for the five tabs, (focused) for screens
// with a back bar.
export default async function VendorWorkspaceLayout({ children }: { children: React.ReactNode }) {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  return children;
}
