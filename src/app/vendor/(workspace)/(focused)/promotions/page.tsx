import { Notice } from "@/components/ui/Notice";
import { PRODUCT_COPY, PROMOTION_COPY, VENDOR_SHELL_COPY } from "@/components/vendor/labels";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { PromotionForm } from "@/components/vendor/PromotionForm";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import styles from "@/components/vendor/Vendor.module.css";
import { now } from "@/modules/shared/clock";
import { listVendorPromotions, promotionProducts } from "@/modules/vendors/promotions";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

export default async function PromotionsPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  const { vendor } = access;
  const data = vendor.sellerStatus === "APPROVED"
    ? await Promise.all([promotionProducts(vendor), listVendorPromotions(vendor)]) : null;
  return (
    <div className={styles.stack}>
      <VendorBackBar href="/vendor/products" label={VENDOR_SHELL_COPY.backToProducts} />
      <h1 className="page-title">{PROMOTION_COPY.title}</h1>
      {data ? (
        <PromotionForm key={vendor.membershipId} sellerId={vendor.sellerId} email={vendor.email}
          products={data[0]} promotions={data[1]} at={now().toISOString()} />
      ) : <Notice tone="info" title={PRODUCT_COPY.needsApproval} />}
    </div>
  );
}
