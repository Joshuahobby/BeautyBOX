import { Notice } from "@/components/ui/Notice";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { PickupAddressForm } from "@/components/vendor/PickupAddressForm";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import styles from "@/components/vendor/Vendor.module.css";
import { getVendorPickupAddress } from "@/modules/vendors/pickup-address";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

export default async function PickupAddressPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  const { vendor } = access;
  const owner = vendor.role === "OWNER" && vendor.sellerStatus === "APPROVED";
  return (
    <div className={styles.stack}>
      <VendorBackBar href="/vendor/settings" label="Back to shop settings" />
      <h1 className="page-title">Pickup address</h1>
      {owner ? (
        <PickupAddressForm key={vendor.membershipId} sellerId={vendor.sellerId} email={vendor.email} state={await getVendorPickupAddress(vendor)} />
      ) : (
        <Notice tone="info" title="Only the owner of an approved shop can move the pickup address." />
      )}
    </div>
  );
}
