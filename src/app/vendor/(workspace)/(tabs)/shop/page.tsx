import Link from "next/link";
import { VENDOR_SHELL_COPY, VENDOR_TABS } from "@/components/vendor/labels";
import styles from "@/components/vendor/Vendor.module.css";
import { ShopStatusPanel } from "@/components/vendor/ShopStatusPanel";
import { getVendorShopStatus } from "@/modules/vendors/shop-status";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

const TAB = VENDOR_TABS.find((tab) => tab.id === "shop")!;

// The Shop tab: who is signed in, whether the shop is open to shoppers (its owner can pause it), and the way into
// Documents and Shop settings (focused screens).
export default async function VendorShopPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return null;
  return (
    <div className={styles.stack}>
      <h1 className="page-title">{TAB.label}</h1>
      <p className={styles.lead}>{VENDOR_SHELL_COPY.signedInAs(access.vendor.email)}</p>
      {access.vendor.role === "OWNER" && access.vendor.sellerStatus === "APPROVED" ? (
        <ShopStatusPanel key={access.vendor.membershipId} sellerId={access.vendor.sellerId} state={await getVendorShopStatus(access.vendor)} />
      ) : null}
      <div>
        <Link href="/vendor/kyc" className={`label-text ${styles.actionLink}`}>
          {VENDOR_SHELL_COPY.documents}
        </Link>
      </div>
      <div>
        <Link href="/vendor/settings" className={`label-text ${styles.actionLink}`}>
          {VENDOR_SHELL_COPY.shopSettings}
        </Link>
      </div>
    </div>
  );
}
