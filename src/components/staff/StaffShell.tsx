import Link from "next/link";
import brandIcon from "@/design/brand/BeautyBox_Platform_Hub_Icon.svg";
import type { Capability } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { StaffNav, SignOutButton } from "./StaffClient";
import { StaffAnnouncer } from "./StaffAnnouncer";
import styles from "./Staff.module.css";

const NAV: { href: string; label: string; capability: Capability }[] = [
  { href: "/staff", label: "Overview", capability: "orders.read" },
  { href: "/staff/orders", label: "Orders", capability: "orders.read" },
  { href: "/staff/returns", label: "Returns", capability: "orders.readContact" },
  { href: "/staff/catalog", label: "Catalog", capability: "catalog.read" },
  { href: "/staff/offers", label: "Offers", capability: "catalog.read" },
  { href: "/staff/bundles", label: "Bundles", capability: "catalog.read" },
  { href: "/staff/moderation", label: "Moderation", capability: "catalog.moderate" },
  { href: "/staff/reviews", label: "Reviews", capability: "reviews.moderate" },
  { href: "/staff/stock", label: "Stock", capability: "catalog.read" },
  { href: "/staff/finance", label: "Payments & refunds", capability: "payments.read" },
  { href: "/staff/suppliers", label: "Suppliers", capability: "suppliers.read" },
  { href: "/staff/vendors", label: "Seller shops", capability: "vendors.read" },
  { href: "/staff/neza-knowledge", label: "Neza knowledge", capability: "neza.knowledgeWrite" },
  { href: "/staff/settings", label: "Settings", capability: "settings.read" },
  { href: "/staff/team", label: "Staff", capability: "staff.manage" },
];

/**
 * A08-A10 shell: individual staff identity always visible; navigation shows only permitted areas, without those in
 * `hidden`: areas that are switched off and hold no unfinished work.
 */
export function StaffShell({ staff, capabilities, hidden = [], children }: { staff: StaffIdentity; capabilities: readonly Capability[]; hidden?: readonly string[]; children: React.ReactNode }) {
  const items = NAV.filter((n) => (capabilities.includes(n.capability) || (n.href === "/staff" && capabilities.length > 0)) && !hidden.includes(n.href));
  return (
    <div className={styles.shell}>
      <a href="#main" className="skip-link">
        Skip to workspace content
      </a>
      <header className={styles.topbar}>
        <Link href="/staff" className={styles.topbarBrand} aria-label="BeautyBOX staff workspace">
          <img src={brandIcon.src} alt="" width={32} height={32} decoding="async" fetchPriority="high" />
        </Link>
        <strong>Staff workspace</strong>
        <div className={styles.who}>
          <span>{staff.displayName}</span>
          <span className={styles.role}>{staff.role}</span>
          <SignOutButton />
        </div>
      </header>
      <div className={styles.workspace}>
        <StaffNav items={items.map(({ href, label }) => ({ href, label }))} />
        <main id="main" className={styles.content} tabIndex={-1}>
          <StaffAnnouncer />
          {children}
        </main>
      </div>
    </div>
  );
}
