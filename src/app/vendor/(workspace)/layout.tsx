import type { Metadata } from "next";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { VendorShell } from "@/components/vendor/VendorShell";
import { vendorPageAccess } from "@/server/vendor-page";

export const metadata: Metadata = { title: "Seller workspace", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

// Every seller page re-checks identity, two-step verification and shop status on each request;
// the API checks again for every action (hiding a link is a convenience, never security).
export default async function VendorWorkspaceLayout({ children }: { children: React.ReactNode }) {
  const access = await vendorPageAccess({ allowDraft: true, allowPending: true });
  if (access.kind !== "OK") return <NoVendorAccess />;
  return <VendorShell email={access.vendor.email}>{children}</VendorShell>;
}
