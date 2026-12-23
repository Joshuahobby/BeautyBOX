import { VendorMoneyView } from "@/components/vendor/VendorMoneyView";
import { now } from "@/modules/shared/clock";
import { getVendorMoney } from "@/modules/vendors/money";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// The Money tab: this shop's own balances, payout account, balance activity and payouts.
// Layouts are not rendered again on a client move between tabs, so this page checks the seller itself.
export default async function VendorMoneyPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return null;
  const initial = await getVendorMoney(access.vendor);
  return <VendorMoneyView sellerId={access.vendor.sellerId} initial={initial} at={now().toISOString()} />;
}
