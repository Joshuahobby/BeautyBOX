import { VendorOrdersList } from "@/components/vendor/VendorOrdersList";
import { listVendorOrders } from "@/modules/orders/vendor-views";
import { now } from "@/modules/shared/clock";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// The Orders tab: this shop's own orders, newest first. The server sends the first page; the list
// then filters, refreshes and loads more through GET /vendor/orders.
// Layouts are not rendered again on a client move between tabs, so this page checks the seller itself.
export default async function VendorOrdersPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return null;
  const initial = await listVendorOrders(access.vendor);
  // The moment the list was read: the screen writes its times from it, so they never tick.
  return <VendorOrdersList sellerId={access.vendor.sellerId} initial={initial} at={now().toISOString()} />;
}
