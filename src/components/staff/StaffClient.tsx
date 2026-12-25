"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { Menu, LayoutDashboard, ShoppingBag, Boxes, MessageSquareText, Package, BadgePercent, Gift, WalletCards, Truck, Store, Settings, Users, RefreshCw, ShieldCheck, Sparkles, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { staffAuthClient } from "@/lib/supabase-browser";
import { announceStaff } from "./StaffAnnouncer";
import styles from "./Staff.module.css";

const NAV_ICONS = {
  "/staff": LayoutDashboard, "/staff/orders": ShoppingBag, "/staff/returns": Undo2, "/staff/catalog": Package,
  "/staff/offers": BadgePercent, "/staff/bundles": Gift, "/staff/moderation": ShieldCheck, "/staff/reviews": MessageSquareText, "/staff/stock": Boxes,
  "/staff/finance": WalletCards, "/staff/suppliers": Truck, "/staff/vendors": Store,
  "/staff/neza-knowledge": Sparkles, "/staff/settings": Settings, "/staff/team": Users,
} as const;

function NavIcon({ href }: { href: string }) {
  const Icon = NAV_ICONS[href as keyof typeof NAV_ICONS];
  return Icon ? <Icon size={18} aria-hidden="true" /> : null;
}

export function StaffNav({ items }: { items: { href: string; label: string }[] }) {
  const pathname = usePathname();
  const mobileMenu = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const isCurrent = (href: string) => href === "/staff" ? pathname === "/staff" : pathname === href || pathname.startsWith(`${href}/`);
  const currentLabel = items.find((item) => isCurrent(item.href))?.label ?? "Staff workspace";

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && mobileMenu.current?.open) {
        mobileMenu.current.open = false;
        summaryRef.current?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (mobileMenu.current?.open && event.target instanceof Node && !mobileMenu.current.contains(event.target)) {
        mobileMenu.current.open = false;
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, []);

  return (
    <nav className={styles.nav} aria-label="Staff">
      <details className={styles.mobileNav} ref={mobileMenu}>
        <summary ref={summaryRef}><Menu aria-hidden="true" size={18} /> Menu <span>{currentLabel}</span></summary>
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
        { label: "Workspace", paths: ["/staff", "/staff/orders", "/staff/returns", "/staff/stock"] },
        { label: "Merchandising", paths: ["/staff/catalog", "/staff/offers", "/staff/bundles", "/staff/moderation", "/staff/reviews"] },
        { label: "Administration", paths: ["/staff/finance", "/staff/suppliers", "/staff/vendors", "/staff/neza-knowledge", "/staff/settings", "/staff/team"] },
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

export function RefreshOverviewButton({ updatedLabel }: { updatedLabel: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <div className={styles.refreshGroup}>
      <span className={styles.updatedTime}>Updated {updatedLabel}</span>
      <button
        type="button"
        className={styles.refreshButton}
        disabled={pending}
        aria-busy={pending || undefined}
        onClick={() => {
          startTransition(() => {
            router.refresh();
            announceStaff("Overview figures refreshed.");
          });
        }}
      >
        <RefreshCw size={15} aria-hidden="true" className={pending ? styles.spin : undefined} />
        {pending ? "Refreshing…" : "Refresh"}
      </button>
    </div>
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
