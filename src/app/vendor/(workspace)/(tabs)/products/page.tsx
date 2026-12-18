import Link from "next/link";
import { z } from "zod";
import { Plus } from "lucide-react";
import { ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { PRODUCT_COPY, PROMOTION_COPY, VENDOR_EMPTY, VENDOR_TABS, WAITING_REASON } from "@/components/vendor/labels";
import { ProductStatePill } from "@/components/vendor/ProductStatePill";
import styles from "@/components/vendor/Vendor.module.css";
import { MODERATION_TYPICAL_WAIT } from "@/modules/catalog/moderation-checks";
import { isDomainError } from "@/modules/shared/errors";
import { listVendorProducts, vendorIsTrusted, type VendorProductView } from "@/modules/vendors/products";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

// The Products tab: this shop's products, newest first, 20 at a time.
const TAB = VENDOR_TABS.find((tab) => tab.id === "products")!;
const EMPTY = VENDOR_EMPTY.products;

function priceText(product: VendorProductView) {
  const prices = product.variants.map((variant) => variant.priceRwf);
  if (!prices.length) return null;
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  return low === high ? <Money amount={low} /> : <><Money amount={low} /> to <Money amount={high} /></>;
}

// Layouts are not rendered again on a client move between tabs, so this page checks the seller itself.
export default async function VendorProductsPage({ searchParams }: { searchParams: Promise<{ cursor?: string | string[] }> }) {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return null;
  const approved = access.vendor.sellerStatus === "APPROVED";
  const asked = (await searchParams).cursor;
  // A cursor that is not this shop's product shows the first page.
  const cursor = typeof asked === "string" && z.uuid().safeParse(asked).success ? asked : undefined;
  const [page, trusted] = await Promise.all([
    listVendorProducts(access.vendor, cursor).catch((error: unknown) => {
      if (isDomainError(error) && error.httpStatus === 404) return listVendorProducts(access.vendor);
      throw error;
    }),
    vendorIsTrusted(access.vendor),
  ]);
  return (
    <div className={styles.stack}>
      <h1 className="page-title">{TAB.label}</h1>
      {approved ? (
        <>
          <p className={styles.lead}>{trusted ? PRODUCT_COPY.trustedLead : PRODUCT_COPY.reviewLead(MODERATION_TYPICAL_WAIT)}</p>
          <div className={styles.row}>
            <ButtonLink href="/vendor/products/new">
              <Plus size={18} aria-hidden="true" /> {PRODUCT_COPY.add}
            </ButtonLink>
            <ButtonLink variant="secondary" href="/vendor/promotions">{PROMOTION_COPY.title}</ButtonLink>
          </div>
        </>
      ) : (
        <Notice tone="info" title={PRODUCT_COPY.needsApproval} />
      )}
      {page.items.length === 0 ? (
        <section className={styles.fieldset} aria-labelledby="products-empty-title">
          <h2 id="products-empty-title" className="section-title">{EMPTY.title}</h2>
          <p>{EMPTY.body}</p>
        </section>
      ) : (
        <ul className={styles.productList} aria-label="Your products">
          {page.items.map((product) => {
            const cover = product.media[0];
            const stock = product.variants.reduce((total, variant) => total + variant.stock, 0);
            return (
              <li key={product.id} className={styles.productCard}>
                {cover ? (
                  <img className={styles.photoThumb} src={cover.url} alt="" width={72} height={72} loading="lazy" />
                ) : (
                  <span className={styles.photoPlaceholder} aria-hidden="true" />
                )}
                <div className={styles.productText}>
                  <Link href={`/vendor/products/${product.id}`} className={styles.productLink}>
                    {product.title}
                  </Link>
                  <ProductStatePill state={product.moderationState} waitingFor={product.waitingFor} />
                  {product.moderationState === "APPROVED" && product.waitingFor ? (
                    <p className={`label-text ${styles.lead}`}>{WAITING_REASON[product.waitingFor]}</p>
                  ) : null}
                  {(product.moderationState === "REJECTED" || product.moderationState === "SUSPENDED") && product.moderationNote ? (
                    <p className={`label-text ${styles.lead}`}>{PRODUCT_COPY.noteFromBeautybox(product.moderationNote)}</p>
                  ) : null}
                  <p className={`label-text ${styles.lead} tabular`}>
                    {priceText(product)}
                    {product.variants.length ? <> · {PRODUCT_COPY.inStock(stock)}</> : null}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {cursor || page.nextCursor ? (
        <div className={styles.row}>
          {cursor ? <Link href="/vendor/products" className={styles.actionLink}>{PRODUCT_COPY.newestProducts}</Link> : null}
          {page.nextCursor ? <Link href={`/vendor/products?cursor=${page.nextCursor}`} className={styles.actionLink}>{PRODUCT_COPY.olderProducts}</Link> : null}
        </div>
      ) : null}
    </div>
  );
}
