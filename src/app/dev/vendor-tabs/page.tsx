import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { VENDOR_TABS, type VendorTabId } from "@/components/vendor/labels";
import { VendorTabBar } from "@/components/vendor/VendorTabBar";
import styles from "@/components/vendor/Vendor.module.css";
import { serverEnv } from "@/server/env";

export const metadata: Metadata = { title: "Seller tab bar check", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

// The longest labels a translation is likely to need. Review aid only, not the seller app's copy.
const FRENCH: Record<VendorTabId, string> = { home: "Accueil", orders: "Commandes", products: "Produits", money: "Revenus", shop: "Boutique" };

// LOCAL/TEST review aid only (ruling R-H12): the seller tab bar with French labels (?lang=fr) and any
// number of waiting orders (?waiting=N), with no seller signed in and no seller data. 404 elsewhere.
export default async function DevVendorTabsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const env = serverEnv();
  if (env.APP_ENV !== "local" && env.APP_ENV !== "test") notFound();
  const params = await searchParams;
  const french = params.lang === "fr";
  const waiting = Math.max(0, Math.trunc(Number(params.waiting) || 0));
  const items = french ? VENDOR_TABS.map((tab) => ({ ...tab, label: FRENCH[tab.id] })) : VENDOR_TABS;
  return (
    <div className={styles.shellTabs}>
      <main id="main" className={styles.content}>
        <div className={styles.stack}>
          <h1 className="page-title">Seller tab bar check</h1>
          <p className={styles.lead}>Local review only. These tabs show sample labels and a sample count of waiting orders.</p>
        </div>
      </main>
      <div lang={french ? "fr" : undefined}>
        <VendorTabBar items={items} waitingOrders={waiting} />
      </div>
    </div>
  );
}
