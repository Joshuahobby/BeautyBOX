import { VendorShell } from "@/components/vendor/VendorShell";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

// Focused screens (Documents, Shop settings; M2c adds product and order screens): no tab bar. Each
// page starts with its own VendorBackBar, since only the page knows where it was opened from.
export default async function VendorFocusedLayout({ children }: { children: React.ReactNode }) {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return null;
  return <VendorShell chrome="back">{children}</VendorShell>;
}
