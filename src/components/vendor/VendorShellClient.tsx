"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { vendorAuthClient } from "@/lib/supabase-browser";
import styles from "./Vendor.module.css";

export function VendorNav({ items }: { items: { href: string; label: string }[] }) {
  const pathname = usePathname();
  const isCurrent = (href: string) => (href === "/vendor" ? pathname === "/vendor" : pathname === href || pathname.startsWith(`${href}/`));
  return (
    <nav className={styles.nav} aria-label="Seller">
      <ul className={styles.navList}>
        {items.map((item) => (
          <li key={item.href}>
            <Link href={item.href} className={styles.navLink} aria-current={isCurrent(item.href) ? "page" : undefined}>
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function VendorSignOutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="quiet"
      busy={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await vendorAuthClient().auth.signOut();
        } catch {
          // Nothing to end if sign-in was never configured here; still leave the workspace.
        } finally {
          router.replace("/vendor/sign-in");
          router.refresh();
        }
      }}
    >
      Sign out
    </Button>
  );
}
