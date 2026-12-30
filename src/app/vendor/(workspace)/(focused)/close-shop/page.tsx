import { Notice } from "@/components/ui/Notice";
import { CloseShopForm } from "@/components/vendor/CloseShopForm";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import styles from "@/components/vendor/Vendor.module.css";
import { getVendorCloseShop } from "@/modules/vendors/close-shop";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// Closing the shop for good (DR-215). Only the owner of an approved shop sees the form; the API checks it all again.
export default async function CloseShopPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  const { vendor } = access;
  const owner = vendor.role === "OWNER" && vendor.sellerStatus === "APPROVED";
  return (
    <div className={styles.stack}>
      <VendorBackBar href="/vendor/settings" label="Back to shop settings" />
      <h1 className="page-title">Close my shop</h1>
      {owner ? (
        <CloseShopForm key={vendor.membershipId} sellerId={vendor.sellerId} email={vendor.email} state={await getVendorCloseShop(vendor)} />
      ) : (
        <Notice tone="info" title="Only the owner of an approved shop can close it." />
      )}
    </div>
  );
}
