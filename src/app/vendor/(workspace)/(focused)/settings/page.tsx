import Link from "next/link";
import { Notice } from "@/components/ui/Notice";
import { EarlierShops } from "@/components/vendor/EarlierShops";
import { ENTITY_TYPE_LABEL, PAYOUT_METHOD_LABEL, VENDOR_SHELL_COPY } from "@/components/vendor/labels";
import { PAYOUT_ACCOUNT_COPY } from "@/components/vendor/money-labels";
import { NoVendorAccess } from "@/components/vendor/NoVendorAccess";
import { VendorBackBar } from "@/components/vendor/VendorBackBar";
import styles from "@/components/vendor/Vendor.module.css";
import { listEarlierShops } from "@/modules/vendors/new-shop";
import { getVendorOnboarding } from "@/modules/vendors/onboarding";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

export const dynamic = "force-dynamic";

export default async function VendorSettingsPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return <NoVendorAccess />;
  const [shop, earlier] = await Promise.all([getVendorOnboarding(access.vendor), listEarlierShops(access.vendor)]);
  return (
    <div className={styles.stack}>
      <VendorBackBar href="/vendor/shop" label={VENDOR_SHELL_COPY.backToShop} />
      <h1 className="page-title">Shop settings</h1>
      <p className={styles.lead}>Personal details are hidden except the last digits. To change anything else after your application is sent, contact BeautyBOX support.</p>

      <section className={styles.fieldset} aria-labelledby="shop-title">
        <h2 id="shop-title" className="section-title">Shop</h2>
        <dl className={styles.facts}>
          <div><dt>Shop name</dt><dd>{shop.shopName}</dd></div>
          <div><dt>Shop web link</dt><dd>{shop.slug ?? "Not chosen yet"}</dd></div>
          <div><dt>Area</dt><dd>{shop.neighborhood ?? "Not chosen yet"}</dd></div>
          <div><dt>Type of seller</dt><dd>{shop.entityType ? ENTITY_TYPE_LABEL[shop.entityType] : "Not chosen yet"}</dd></div>
        </dl>
      </section>

      <section className={styles.fieldset} aria-labelledby="contact-title">
        <h2 id="contact-title" className="section-title">Contact</h2>
        <dl className={styles.facts}>
          <div><dt>Email</dt><dd>{shop.contactEmail ?? "Not set"}</dd></div>
          <div><dt>Phone</dt><dd>{shop.contactPhoneMasked ?? "Not set"}</dd></div>
          <div><dt>Business TIN</dt><dd>{shop.businessTinMasked ?? "Not needed or not set"}</dd></div>
        </dl>
      </section>

      <section className={styles.fieldset} aria-labelledby="dispatch-title">
        <h2 id="dispatch-title" className="section-title">Dispatch location</h2>
        {shop.dispatch ? (
          <dl className={styles.facts}>
            <div><dt>Name</dt><dd>{shop.dispatch.label}</dd></div>
            <div><dt>Address</dt><dd>{shop.dispatch.addressText}</dd></div>
            <div><dt>Map pin</dt><dd>{shop.dispatch.lat}, {shop.dispatch.lng}</dd></div>
          </dl>
        ) : (
          <p>Not set yet.</p>
        )}
        {shop.dispatch && access.vendor.role === "OWNER" && access.vendor.sellerStatus === "APPROVED" ? (
          <p>
            <Link href="/vendor/pickup-address" className={styles.actionLink}>Change pickup address</Link>
          </p>
        ) : null}
      </section>

      <section className={styles.fieldset} aria-labelledby="payout-title">
        <h2 id="payout-title" className="section-title">Payout</h2>
        {shop.payout ? (
          <dl className={styles.facts}>
            <div><dt>Method</dt><dd>{PAYOUT_METHOD_LABEL[shop.payout.method] ?? shop.payout.method}</dd></div>
            <div><dt>Account</dt><dd>{shop.payout.destinationMasked}</dd></div>
            <div><dt>Account holder</dt><dd>{shop.payout.accountHolderName}</dd></div>
          </dl>
        ) : (
          <p>Not set yet.</p>
        )}
        {access.vendor.role === "OWNER" && access.vendor.sellerStatus === "APPROVED" ? (
          <p>
            <Link href="/vendor/payout-account" className={styles.actionLink}>{shop.payout ? PAYOUT_ACCOUNT_COPY.change : PAYOUT_ACCOUNT_COPY.add}</Link>
          </p>
        ) : null}
      </section>

      <EarlierShops shops={earlier} />

      <Notice title="Commission, publishing and payout holds">
        <p>BeautyBOX sets your commission rate, whether new products are published automatically and any hold on payouts. Contact BeautyBOX support to ask about them.</p>
      </Notice>

      <p>
        <Link href="/vendor/mfa" className={styles.actionLink}>Two-step verification</Link>
      </p>
      {access.vendor.role === "OWNER" && access.vendor.sellerStatus === "APPROVED" ? (
        <p>
          <Link href="/vendor/close-shop" className={styles.actionLink}>Close my shop</Link>
        </p>
      ) : null}
    </div>
  );
}
