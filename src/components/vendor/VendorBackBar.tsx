import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import styles from "./Vendor.module.css";

/** The top of a focused seller screen, in place of the tab bar: one link back to where it opened from. */
export function VendorBackBar({ href, label }: { href: string; label: string }) {
  return (
    <nav className={styles.backBar} aria-label="Seller">
      <Link href={href} className={`label-text ${styles.actionLink} ${styles.backLink}`}>
        <ArrowLeft size={16} aria-hidden="true" />
        <span>{label}</span>
      </Link>
    </nav>
  );
}
