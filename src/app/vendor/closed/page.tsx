import { Notice } from "@/components/ui/Notice";
import styles from "@/components/vendor/Vendor.module.css";
import { VendorMoneyView } from "@/components/vendor/VendorMoneyView";
import { listStatementMonths } from "@/modules/ledger/statements";
import { now } from "@/modules/shared/clock";
import { getVendorMoney } from "@/modules/vendors/money";
import { vendorClosedAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// A closed shop's owner reads the shop's money and statements here (DR-215). Nothing can be changed.
export default async function ClosedShopPage() {
  const access = await vendorClosedAccess();
  if (access.kind !== "OK" || access.vendor.sellerStatus !== "CLOSED") return null;
  const [initial, months] = await Promise.all([getVendorMoney(access.vendor), listStatementMonths(access.vendor.sellerId)]);
  return (
    <div className={styles.stack}>
      <h1 className="page-title">Your shop is closed</h1>
      <Notice tone="info" title="Shoppers can no longer see your shop">
        <p>BeautyBOX pays the balance below on the next payout day. Your statements stay here to read. If you need anything else, contact BeautyBOX support.</p>
      </Notice>
      <VendorMoneyView sellerId={access.vendor.sellerId} initial={initial} months={months} at={now().toISOString()} statementsPath="/vendor/closed/statements" />
    </div>
  );
}
