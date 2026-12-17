"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { House, Package, ReceiptText, Store, Wallet, type LucideIcon } from "lucide-react";
import { VENDOR_SHELL_COPY, type VendorTab, type VendorTabId } from "./labels";
import styles from "./Vendor.module.css";

const ICONS: Record<VendorTabId, LucideIcon> = { home: House, orders: ReceiptText, products: Package, money: Wallet, shop: Store };

/** Home is current only on /vendor itself; every other tab also covers the screens under it. */
const isCurrent = (pathname: string, href: string) => (href === "/vendor" ? pathname === "/vendor" : pathname === href || pathname.startsWith(`${href}/`));

/**
 * The seller workspace's tab bar, fixed at the bottom of the screen: an icon above each label. While
 * orders wait on the seller, the Orders tab shows a badge (N, or "99+" above 99) and is announced as
 * "Orders, N waiting": the badge and the visible label are hidden from screen readers and the link's
 * name comes from hidden text that starts with the visible label (no aria-label, so the visible text
 * and the name cannot disagree).
 */
export function VendorTabBar({ items, waitingOrders }: { items: VendorTab[]; waitingOrders: number }) {
  const pathname = usePathname();
  return (
    <nav className={styles.tabBar} aria-label="Seller">
      <ul className={styles.tabList}>
        {items.map((item) => {
          const Icon = ICONS[item.id];
          const waiting = item.id === "orders" && waitingOrders > 0 ? waitingOrders : 0;
          return (
            <li key={item.href} className={styles.tabItem}>
              <Link
                href={item.href}
                className={styles.tabLink}
                aria-current={isCurrent(pathname, item.href) ? "page" : undefined}
              >
                <span className={styles.tabIcon} aria-hidden="true">
                  <Icon size={24} strokeWidth={2} />
                  {waiting ? <span className={styles.tabBadge}>{waiting > 99 ? "99+" : waiting}</span> : null}
                </span>
                <span className={styles.tabLabel} aria-hidden={waiting ? "true" : undefined}>
                  {item.label}
                </span>
                {waiting ? <span className="visually-hidden">{VENDOR_SHELL_COPY.waiting(item.label, waiting)}</span> : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
