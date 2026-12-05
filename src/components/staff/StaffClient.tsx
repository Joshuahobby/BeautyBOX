"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Menu, LayoutDashboard, ShoppingBag, Boxes, Package, BadgePercent, Gift, WalletCards, Truck, Settings, Users } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { staffAuthClient } from "@/lib/supabase-browser";
import styles from "./Staff.module.css";

const NAV_ICONS = {
  "/staff": LayoutDashboard, "/staff/orders": ShoppingBag, "/staff/catalog": Package,
  "/staff/offers": BadgePercent, "/staff/bundles": Gift, "/staff/stock": Boxes,
  "/staff/finance": WalletCards, "/staff/suppliers": Truck,
  "/staff/settings": Settings, "/staff/team": Users,
} as const;

function NavIcon({ href }: { href: string }) {
  const Icon = NAV_ICONS[href as keyof typeof NAV_ICONS];
  return Icon ? <Icon size={18} aria-hidden="true" /> : null;
}

export function StaffNav({ items }: { items: { href: string; label: string }[] }) {
  const pathname = usePathname();
  const mobileMenu = useRef<HTMLDetailsElement>(null);
  const isCurrent = (href: string) => href === "/staff" ? pathname === "/staff" : pathname === href || pathname.startsWith(`${href}/`);
  const currentLabel = items.find((item) => isCurrent(item.href))?.label ?? "Staff workspace";
  return (
    <nav className={styles.nav} aria-label="Staff">
      <details className={styles.mobileNav} ref={mobileMenu}>
        <summary><Menu aria-hidden="true" size={18} /> Menu <span>{currentLabel}</span></summary>
        <ul className={styles.mobileNavList}>
          {items.map((item) => (
            <li key={item.href}>
              <Link href={item.href} className={styles.navLink} aria-current={isCurrent(item.href) ? "page" : undefined} onClick={() => { if (mobileMenu.current) mobileMenu.current.open = false; }}>
                <NavIcon href={item.href} />
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      </details>
      <div className={styles.desktopNav}>
      {[
        { label: "Workspace", paths: ["/staff", "/staff/orders", "/staff/stock"] },
        { label: "Merchandising", paths: ["/staff/catalog", "/staff/offers", "/staff/bundles"] },
        { label: "Administration", paths: ["/staff/finance", "/staff/suppliers", "/staff/settings", "/staff/team"] },
      ].map((group) => {
        const entries = items.filter((item) => group.paths.includes(item.href));
        if (!entries.length) return null;
        return <div key={group.label} className={styles.navGroup}>
          <span className={styles.navHeading}>{group.label}</span>
          <ul className={styles.navList}>
            {entries.map((item) => {
              const current = isCurrent(item.href);
              return <li key={item.href}><Link href={item.href} className={styles.navLink} aria-current={current ? "page" : undefined}><NavIcon href={item.href} />{item.label}</Link></li>;
            })}
          </ul>
        </div>;
      })}
      </div>
    </nav>
  );
}

export function SignOutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="quiet"
      busy={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await staffAuthClient().auth.signOut();
        } finally {
          router.replace("/staff/sign-in");
          router.refresh();
        }
      }}
    >
      Sign out
    </Button>
  );
}
