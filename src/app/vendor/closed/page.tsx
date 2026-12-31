import { Notice } from "@/components/ui/Notice";
import styles from "@/components/vendor/Vendor.module.css";
import { closedShopNote } from "@/components/vendor/money-labels";
import { VendorMoneyView } from "@/components/vendor/VendorMoneyView";
import { listStatementMonths } from "@/modules/ledger/statements";
import { now } from "@/modules/shared/clock";
import { getVendorMoney } from "@/modules/vendors/money";
import { vendorClosedAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// A closed shop's owner reads the shop's money and statements here (DR-215). The one thing that can be changed is
// the payout account, on its own page (DR-222): BeautyBOX can still owe a closed shop money.
export default async function ClosedShopPage() {
  const access = await vendorClosedAccess();
  if (access.kind !== "OK" || access.vendor.sellerStatus !== "CLOSED") return null;
  const [initial, months] = await Promise.all([getVendorMoney(access.vendor), listStatementMonths(access.vendor.sellerId)]);
  // BeautyBOX can close a shop that owes it money or has no payout account it has checked, so the page says what is true (DR-216).
  const note = closedShopNote({
    totalRwf: initial.balances.totalRwf, hasAccount: initial.payoutDestination !== null,
    accountChecked: initial.payoutDestination?.verifiedAt != null, payoutHoldActive: initial.payoutHoldActive,
  });
  return (
    <div className={styles.stack}>
      <h1 className="page-title">Your shop is closed</h1>
      <Notice tone={note.tone} title={note.title}>
        <p>{note.body}</p>
      </Notice>
      <VendorMoneyView sellerId={access.vendor.sellerId} initial={initial} months={months} at={now().toISOString()} statementsPath="/vendor/closed/statements" closed
        payoutAccountPath={access.vendor.role === "OWNER" ? "/vendor/closed/payout-account" : undefined}
      />
    </div>
  );
}
