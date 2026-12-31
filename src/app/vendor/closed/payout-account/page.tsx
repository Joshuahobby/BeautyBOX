import { Notice } from "@/components/ui/Notice";
import { PAYOUT_ACCOUNT_COPY } from "@/components/vendor/money-labels";
import { PayoutAccountForm } from "@/components/vendor/PayoutAccountForm";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import styles from "@/components/vendor/Vendor.module.css";
import { getVendorPayoutAccount } from "@/modules/payouts/destination";
import { vendorClosedAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// A closed shop's owner gives or corrects the account BeautyBOX pays (DR-222): BeautyBOX can still owe a closed shop
// money. It is the one thing a closed shop can change. The layout has already sent anyone else away; this checks again.
export default async function ClosedShopPayoutAccountPage() {
  const access = await vendorClosedAccess();
  if (access.kind !== "OK" || access.vendor.sellerStatus !== "CLOSED") return null;
  const { vendor } = access;
  return (
    <div className={styles.stack}>
      <VendorBackBar href="/vendor/closed" label={PAYOUT_ACCOUNT_COPY.backToClosed} />
      <h1 className="page-title">{PAYOUT_ACCOUNT_COPY.title}</h1>
      {vendor.role === "OWNER" ? (
        <PayoutAccountForm key={vendor.membershipId} sellerId={vendor.sellerId} email={vendor.email} state={await getVendorPayoutAccount(vendor)} />
      ) : (
        <Notice tone="info" title={PAYOUT_ACCOUNT_COPY.ownerOnlyClosed} />
      )}
    </div>
  );
}
