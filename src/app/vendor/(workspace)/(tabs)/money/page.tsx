import { VendorMoneyView } from "@/components/vendor/VendorMoneyView";
import { listStatementMonths } from "@/modules/ledger/statements";
import { now } from "@/modules/shared/clock";
import { getVendorMoney } from "@/modules/vendors/money";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// The Money tab: this shop's own balances, payout account, balance activity, payouts and statements.
// Layouts are not rendered again on a client move between tabs, so this page checks the seller itself.
export default async function VendorMoneyPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return null;
  const [initial, months] = await Promise.all([getVendorMoney(access.vendor), listStatementMonths(access.vendor.sellerId)]);
  // Only the owner of an approved shop changes the payout account (DR-222); an application does it in its form.
  const owner = access.vendor.role === "OWNER" && access.vendor.sellerStatus === "APPROVED";
  return (
    <VendorMoneyView
      sellerId={access.vendor.sellerId} initial={initial} months={months} at={now().toISOString()}
      payoutAccountPath={owner ? "/vendor/payout-account?from=money" : undefined}
    />
  );
}
