import Link from "next/link";
import brandIcon from "@/design/brand/BeautyBox_Platform_Hub_Icon.svg";
import { VendorNav, VendorSignOutButton } from "./VendorShellClient";
import styles from "./Vendor.module.css";

const NAV = [
  { href: "/vendor", label: "Overview" },
  { href: "/vendor/kyc", label: "Documents" },
  { href: "/vendor/settings", label: "Shop settings" },
];

/** Seller workspace frame: skip link, brand, who is signed in, navigation and sign out. */
export function VendorShell({ email, children }: { email: string; children: React.ReactNode }) {
  return (
    <div className={styles.shell}>
      <a href="#main" className="skip-link">
        Skip to seller content
      </a>
      <header className={styles.topbar}>
        <Link href="/vendor" className={styles.brandRow} aria-label="BeautyBOX seller workspace">
          <img src={brandIcon.src} alt="" width={32} height={32} decoding="async" />
          <strong>Seller workspace</strong>
        </Link>
        <div className={styles.who}>
          <span>{email}</span>
          <VendorSignOutButton />
        </div>
        <VendorNav items={NAV} />
      </header>
      <main id="main" className={styles.content} tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
