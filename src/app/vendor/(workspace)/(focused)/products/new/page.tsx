import { Notice } from "@/components/ui/Notice";
import { PRODUCT_COPY, VENDOR_SHELL_COPY } from "@/components/vendor/labels";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { ProductComposer } from "@/components/vendor/ProductComposer";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import styles from "@/components/vendor/Vendor.module.css";
import { MODERATION_TYPICAL_WAIT } from "@/modules/catalog/moderation-checks";
import { getVendorProductDraft, listVendorCategories, vendorCommissionBps, vendorPhotoPreviews } from "@/modules/vendors/products";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

// The composer, restored from this seller's unfinished draft when there is one.
export default async function NewProductPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  const vendor = access.vendor;
  if (vendor.sellerStatus !== "APPROVED") {
    return (
      <div className={styles.stack}>
        <VendorBackBar href="/vendor/products" label={VENDOR_SHELL_COPY.backToProducts} />
        <h1 className="page-title">{PRODUCT_COPY.newTitle}</h1>
        <Notice tone="info" title={PRODUCT_COPY.needsApproval} />
      </div>
    );
  }
  const [draft, categories, commissionBps] = await Promise.all([
    getVendorProductDraft(vendor),
    listVendorCategories(),
    vendorCommissionBps(vendor),
  ]);
  const draftPhotos = await vendorPhotoPreviews(vendor, draft?.payload.photoUploadIds ?? []);
  return (
    <div className={styles.stack}>
      <VendorBackBar href="/vendor/products" label={VENDOR_SHELL_COPY.backToProducts} />
      <ProductComposer
        sellerId={vendor.sellerId}
        membershipId={vendor.membershipId}
        categories={categories}
        commissionBps={commissionBps}
        draft={draft}
        draftPhotos={draftPhotos}
        reviewLead={PRODUCT_COPY.reviewLead(MODERATION_TYPICAL_WAIT)}
      />
    </div>
  );
}
