import { redirect } from "next/navigation";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { VendorShell } from "@/components/vendor/VendorShell";
import { vendorClosedAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// What a closed shop's owner can still open (DR-215): the shop's money and statements, read only. A shop that is not
// closed has the workspace instead. Each page checks again; the API checks every request.
export default async function ClosedShopLayout({ children }: { children: React.ReactNode }) {
  const access = await vendorClosedAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  if (access.vendor.sellerStatus !== "CLOSED") redirect("/vendor");
  return <VendorShell chrome="back">{children}</VendorShell>;
}
