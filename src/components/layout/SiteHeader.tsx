import Link from "next/link";
import type { MarketNav } from "@/lib/market-nav";
import { AccountLink } from "@/components/account/AccountLink";
import { navWithShops } from "@/components/shop/marketplace";
import {
  CartButton,
  CategoriesMenu,
  CategoryRow,
  StickyHeader,
} from "./HeaderClient";
import { DeliverTo } from "./DeliverTo";
import { Wordmark } from "./Wordmark";
import styles from "./Layout.module.css";

/** Shop header of the marketplace design (DR-070): campaign top bar, the sticky logo /
 * search / delivery / cart row, the phone delivery row and the category row. Both
 * "Deliver to" controls open the Kigali delivery-area picker (`DeliverTo`). While the
 * marketplace is open (M3b-2, DR-189) the category row and the phone menu also list "Shops";
 * with it off, which is the default, the header is exactly the Phase 1 header. The account link
 * (DR-199) is there only while shopper accounts are on. */
export function SiteHeader({
  nav: baseNav,
  topLong,
  topShort,
  marketplaceEnabled = false,
  accountsEnabled = false,
}: {
  nav: MarketNav;
  topLong: string;
  topShort: string;
  marketplaceEnabled?: boolean;
  accountsEnabled?: boolean;
}) {
  const nav = navWithShops(baseNav, marketplaceEnabled);
  return (
    <>
      <div className={styles.topBar}>
        <div className={styles.topBarInner}>
          <span className={styles.hideXs}>{topLong}</span>
          <span className={styles.showXs}>{topShort}</span>
          <nav aria-label="Utility" className={styles.utility}>
            <Link href="/order-access">Track order</Link>
            <Link href="/#mk-faq" className={styles.hideXs}>
              Help
            </Link>
          </nav>
        </div>
      </div>
      <StickyHeader>
        <div className={styles.hdr}>
          <CategoriesMenu nav={nav} />
          <Link href="/" className={styles.logo} aria-label="BeautyBOX home">
            <Wordmark />
          </Link>
          <form
            role="search"
            className={styles.search}
            action="/shop"
            aria-label="Search the beauty shop"
          >
            <label htmlFor="site-search" className="visually-hidden">
              Search products
            </label>
            <svg
              aria-hidden="true"
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              id="site-search"
              name="q"
              type="search"
              enterKeyHint="search"
              placeholder="Search products"
            />
            <button type="submit">Search</button>
          </form>
          <div className={styles.actions}>
            <DeliverTo variant="pill" />
            {accountsEnabled ? <AccountLink /> : null}
            <CartButton />
          </div>
        </div>
      </StickyHeader>
      <DeliverTo variant="row" />
      <CategoryRow nav={nav} />
    </>
  );
}
