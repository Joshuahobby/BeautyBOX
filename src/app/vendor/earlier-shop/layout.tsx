import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { VendorShell } from "@/components/vendor/VendorShell";
import { vendorEarlierShopAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// An earlier, closed shop of the signed-in seller: its money and statements, read only (DR-223). The seller's
// current shop may be an application, an approved shop or a closed one. Each page checks again which shop may be read.
export default async function EarlierShopLayout({ children }: { children: React.ReactNode }) {
  const access = await vendorEarlierShopAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  return <VendorShell chrome="back">{children}</VendorShell>;
}
