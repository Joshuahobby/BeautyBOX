import Link from "next/link";
import brandIcon from "@/design/brand/BeautyBox_Platform_Hub_Icon.svg";
import styles from "./Vendor.module.css";

/** The page frame shared by the seller sign-in, reset and two-step verification screens. */
export function VendorAuthFrame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className={styles.authPage} id="main">
      <div className={styles.card}>
        <Link href="/sell" className={styles.brandRow} aria-label="BeautyBOX sellers">
          <img src={brandIcon.src} alt="" width={32} height={32} decoding="async" />
          <span>BeautyBOX sellers</span>
        </Link>
        <h1 className="page-title">{title}</h1>
        {children}
      </div>
    </main>
  );
}
