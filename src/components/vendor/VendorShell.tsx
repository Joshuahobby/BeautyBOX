import Link from "next/link";
import brandIcon from "@/design/brand/BeautyBox_Platform_Hub_Icon.svg";
import { VENDOR_TABS } from "./labels";
import { VendorSignOutButton } from "./VendorShellClient";
import { VendorTabBar } from "./VendorTabBar";
import styles from "./Vendor.module.css";

/**
 * Seller workspace frame: skip link, brand, sign out and the content. `tabs` adds the five-tab bar at
 * the bottom; `back` is a focused screen, which shows its own VendorBackBar at the top of the content.
 */
export function VendorShell({
  chrome,
  waitingOrders = 0,
  children,
}: {
  chrome: "tabs" | "back";
  waitingOrders?: number;
  children: React.ReactNode;
}) {
  return (
    <div className={chrome === "tabs" ? styles.shellTabs : styles.shell}>
      <a href="#main" className="skip-link">
        Skip to seller content
      </a>
      <header className={styles.topbar}>
        <Link href="/vendor" className={styles.brandRow} aria-label="BeautyBOX seller workspace">
          <img src={brandIcon.src} alt="" width={32} height={32} decoding="async" />
          <strong>Seller workspace</strong>
        </Link>
        <div className={styles.topbarEnd}>
          <VendorSignOutButton />
        </div>
      </header>
      <main id="main" className={styles.content} tabIndex={-1}>
        {children}
      </main>
      {chrome === "tabs" ? <VendorTabBar items={VENDOR_TABS} waitingOrders={waitingOrders} /> : null}
    </div>
  );
}
