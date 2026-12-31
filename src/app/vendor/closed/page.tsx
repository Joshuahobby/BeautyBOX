import { Notice } from "@/components/ui/Notice";
import { EarlierShops } from "@/components/vendor/EarlierShops";
import { NewShopPanel } from "@/components/vendor/NewShopPanel";
import styles from "@/components/vendor/Vendor.module.css";
import { closedShopNote } from "@/components/vendor/money-labels";
import { VendorMoneyView } from "@/components/vendor/VendorMoneyView";
import { listStatementMonths } from "@/modules/ledger/statements";
import { now } from "@/modules/shared/clock";
import { getVendorMoney } from "@/modules/vendors/money";
import { getVendorNewShop, listEarlierShops } from "@/modules/vendors/new-shop";
import { vendorClosedAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// A closed shop's owner reads the shop's money and statements here (DR-215). The one thing that can be changed is
// the payout account, on its own page (DR-222): BeautyBOX can still owe a closed shop money. The owner can also apply
// for a new shop with the same sign-in from here (DR-223), and reach the shops they had before this one.
export default async function ClosedShopPage() {
  const access = await vendorClosedAccess();
  if (access.kind !== "OK" || access.vendor.sellerStatus !== "CLOSED") return null;
  const owner = access.vendor.role === "OWNER";
  const [initial, months, newShop, earlier] = await Promise.all([
    getVendorMoney(access.vendor), listStatementMonths(access.vendor.sellerId),
    owner ? getVendorNewShop(access.vendor) : null, listEarlierShops(access.vendor),
  ]);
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
        payoutAccountPath={owner ? "/vendor/closed/payout-account" : undefined}
      />
      {newShop ? <NewShopPanel key={newShop.closedSellerId} state={newShop} /> : null}
      <EarlierShops shops={earlier} />
    </div>
  );
}
