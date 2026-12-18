import { notFound } from "next/navigation";
import { z } from "zod";
import { PRODUCT_COPY, VENDOR_SHELL_COPY } from "@/components/vendor/labels";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { ProductEditForm, type EditableProduct } from "@/components/vendor/ProductEditForm";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import styles from "@/components/vendor/Vendor.module.css";
import { MODERATION_TYPICAL_WAIT } from "@/modules/catalog/moderation-checks";
import { isDomainError } from "@/modules/shared/errors";
import { getVendorProduct, listVendorCategories, vendorCommissionBps, vendorIsTrusted, type VendorProductView } from "@/modules/vendors/products";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

/** What the seller calls each option: the shade or size they typed ("Single item" for one). */
const optionName = (attributes: unknown) =>
  attributes && typeof attributes === "object" ? String(Object.values(attributes as Record<string, unknown>)[0] ?? "") : "";

function editable(product: VendorProductView): EditableProduct {
  return {
    id: product.id,
    slug: product.slug,
    title: product.title,
    brand: product.brand ?? "",
    description: product.description ?? "",
    categoryId: product.categoryId ?? "",
    optionLabel: product.optionLabel,
    version: product.version,
    moderationState: product.moderationState,
    moderationNote: product.moderationNote,
    publishState: product.publishState,
    waitingFor: product.waitingFor,
    media: product.media.map(({ uploadId, url }) => ({ uploadId, url })),
    variants: product.variants.map((variant) => ({
      id: variant.id, name: optionName(variant.attributes), sku: variant.sku, priceRwf: variant.priceRwf,
      stock: variant.stock, reserved: variant.reserved, committed: variant.committed, lotVersion: variant.lotVersion,
    })),
  };
}

export default async function VendorProductPage({ params }: { params: Promise<{ productId: string }> }) {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  const { productId } = await params;
  if (!z.uuid().safeParse(productId).success) notFound();
  let product: VendorProductView;
  try {
    product = await getVendorProduct(access.vendor, productId);
  } catch (error) {
    // Another shop's product is indistinguishable from a missing one.
    if (isDomainError(error) && error.httpStatus === 404) notFound();
    throw error;
  }
  const [categories, commissionBps, trusted] = await Promise.all([
    listVendorCategories(), vendorCommissionBps(access.vendor), vendorIsTrusted(access.vendor),
  ]);
  return (
    <div className={styles.stack}>
      <VendorBackBar href="/vendor/products" label={VENDOR_SHELL_COPY.backToProducts} />
      <ProductEditForm
        sellerId={access.vendor.sellerId}
        product={editable(product)}
        categories={categories}
        commissionBps={commissionBps}
        reReviewNotice={trusted ? null : PRODUCT_COPY.reReviewNotice(MODERATION_TYPICAL_WAIT)}
        photoNotice={trusted ? PRODUCT_COPY.trustedPhotoNotice : PRODUCT_COPY.photoReviewNotice(MODERATION_TYPICAL_WAIT)}
        resubmitNotice={PRODUCT_COPY.resubmitNotice(MODERATION_TYPICAL_WAIT)}
      />
    </div>
  );
}
