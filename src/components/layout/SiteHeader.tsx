import Link from "next/link";
import type { MarketNav } from "@/lib/market-nav";
import {
  CartButton,
  CategoriesMenu,
  CategoryRow,
  LanguageSwitch,
  StickyHeader,
} from "./HeaderClient";
import { Wordmark } from "./Wordmark";
import styles from "./Layout.module.css";

const PinIcon = ({ size }: { size: number }) => (
  <svg
    aria-hidden="true"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z" />
    <circle cx="12" cy="10" r="2.5" />
  </svg>
);

/** Shop header of the marketplace design (DR-070): campaign top bar, the sticky logo /
 * search / delivery / cart row, the phone delivery row and the category row. */
export function SiteHeader({
  nav,
  topLong,
  topShort,
}: {
  nav: MarketNav;
  topLong: string;
  topShort: string;
}) {
  return (
    <>
      <div className={styles.topBar}>
        <div className={styles.topBarInner}>
          <span className={styles.hideXs}>{topLong}</span>
          <span className={styles.showXs}>{topShort}</span>
          <nav aria-label="Utility" className={styles.utility}>
            <Link href="/#mk-help">Track order</Link>
            <Link href="/#mk-faq" className={styles.hideXs}>
              Help
            </Link>
            <LanguageSwitch />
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
              placeholder="Search products and brands"
            />
            <button type="submit">Search</button>
          </form>
          <div className={styles.actions}>
            <Link href="/#mk-fee" className={styles.deliverTo + " " + styles.hideSm}>
              <PinIcon size={18} />
              <span className={styles.deliverText}>
                <span>Deliver to</span>
                <span>Drop your pin</span>
              </span>
            </Link>
            <CartButton />
          </div>
        </div>
      </StickyHeader>
      <Link href="/#mk-fee" className={styles.deliverRow}>
        <PinIcon size={18} />
        <span>
          Deliver to: <strong>Drop your pin</strong>{" "}
          <span className={styles.deliverHint}>to see the fee</span>
        </span>
        <span aria-hidden="true">›</span>
      </Link>
      <CategoryRow nav={nav} />
    </>
  );
}
