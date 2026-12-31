import { Notice } from "@/components/ui/Notice";
import { PAYOUT_ACCOUNT_COPY } from "@/components/vendor/money-labels";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { PayoutAccountForm } from "@/components/vendor/PayoutAccountForm";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import styles from "@/components/vendor/Vendor.module.css";
import { getVendorPayoutAccount } from "@/modules/payouts/destination";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// The owner of an approved shop changes where BeautyBOX pays the shop (DR-222). A closed shop's owner has the same
// form under /vendor/closed/payout-account.
export default async function PayoutAccountPage({ searchParams }: { searchParams: Promise<{ from?: string | string[] }> }) {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  const { vendor } = access;
  const owner = vendor.role === "OWNER" && vendor.sellerStatus === "APPROVED";
  // The screen opens from Shop settings and from the Money tab; the bar goes back to where it opened from.
  const fromMoney = (await searchParams).from === "money";
  return (
    <div className={styles.stack}>
      <VendorBackBar href={fromMoney ? "/vendor/money" : "/vendor/settings"} label={fromMoney ? PAYOUT_ACCOUNT_COPY.backToMoney : PAYOUT_ACCOUNT_COPY.backToSettings} />
      <h1 className="page-title">{PAYOUT_ACCOUNT_COPY.title}</h1>
      {owner ? (
        <PayoutAccountForm key={vendor.membershipId} sellerId={vendor.sellerId} email={vendor.email} state={await getVendorPayoutAccount(vendor)} />
      ) : (
        <Notice tone="info" title={PAYOUT_ACCOUNT_COPY.ownerOnly} />
      )}
    </div>
  );
}
