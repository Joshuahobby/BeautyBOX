import { VendorShell } from "@/components/vendor/VendorShell";
import { countWaitingVendorOrders } from "@/modules/vendors/orders";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

// Home, Orders, Products, Money and Shop: the five-tab frame, with the Orders badge.
export default async function VendorTabsLayout({ children }: { children: React.ReactNode }) {
  const access = await vendorWorkspaceAccess();
  // The workspace layout shows "No seller access"; this one renders nothing without access.
  if (access.kind !== "OK") return null;
  const waitingOrders = await countWaitingVendorOrders(access.vendor);
  return (
    <VendorShell chrome="tabs" waitingOrders={waitingOrders}>
      {children}
    </VendorShell>
  );
}
