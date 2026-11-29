import Link from "next/link";
import { ChevronRight, MapPin, Search } from "lucide-react";
import { messages } from "@/messages";
import type { StorefrontMenu } from "@/modules/catalog/storefront";
import {
  CartButton,
  CategoriesMenu,
  DesktopNavigation,
} from "./HeaderClient";
import { Wordmark } from "./Wordmark";
import styles from "./Layout.module.css";

const DELIVERY_HELP = "/help/delivery-returns";

/** Shop header: a thin top bar, the sticky logo/search/delivery/cart row, the department
 * row with mega menus (1024 px and wider) and, on phones, a delivery line. */
export function SiteHeader({ menu }: { menu: StorefrontMenu }) {
  return (
    <>
      <div className={styles.topBar}>
        <div className={"container " + styles.topBarInner}>
          <p>
            <span className={styles.hideXs}>{messages.store.topLine}</span>
            <span className={styles.showXs}>
              {messages.store.topLineShort}
            </span>
          </p>
          <nav aria-label="Help" className={styles.utility}>
            <Link href="/help">{messages.nav.help}</Link>
            <Link href={DELIVERY_HELP} className={styles.hideXs}>
              {messages.footer.deliveryReturns}
            </Link>
          </nav>
        </div>
      </div>
      <header className={styles.header}>
        <div className={"container " + styles.headerInner}>
          <CategoriesMenu menu={menu} />
          <Link
            href="/"
            className={styles.brand}
            aria-label={messages.brand.homeLabel}
          >
            <Wordmark />
          </Link>
          <form
            className={styles.search}
            action="/shop"
            role="search"
            aria-label="Search the beauty shop"
          >
            <label htmlFor="site-search" className="visually-hidden">
              {messages.nav.searchLabel}
            </label>
            <Search
              size={20}
              className={styles.searchIcon}
              aria-hidden="true"
            />
            <input
              id="site-search"
              className={styles.searchInput}
              type="search"
              name="q"
              placeholder="Search products and brands"
              enterKeyHint="search"
            />
            <button type="submit" className={styles.searchButton}>
              {messages.nav.search}
            </button>
          </form>
          <Link href={DELIVERY_HELP} className={styles.deliverTo}>
            <MapPin size={18} aria-hidden="true" />
            <span>
              <span className={styles.deliverSmall}>
                {messages.store.deliveryShort}
              </span>
              <span className={styles.deliverStrong}>
                {messages.store.deliveryHint}
              </span>
            </span>
          </Link>
          <CartButton />
        </div>
        <DesktopNavigation menu={menu} />
        <Link href={DELIVERY_HELP} className={styles.deliverLine}>
          <MapPin size={16} aria-hidden="true" />
          <span>{messages.store.deliveryLine}</span>
          <ChevronRight size={18} aria-hidden="true" />
        </Link>
      </header>
    </>
  );
}
