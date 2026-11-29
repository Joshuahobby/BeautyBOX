import Link from "next/link";
import { ArrowUp } from "lucide-react";
import { currentKigaliYear, messages } from "@/messages";
import type { StorefrontMenu } from "@/modules/catalog/storefront";
import { Wordmark } from "./Wordmark";
import styles from "./Layout.module.css";

export function SiteFooter({ menu }: { menu?: StorefrontMenu }) {
  return (
    <footer className={styles.footer}>
      <div className={`container ${styles.footerInner}`}>
        <div className={styles.footerGrid}>
          <div className={styles.footerBrand}>
            <Link href="/" aria-label={messages.brand.homeLabel}>
              <Wordmark reversed />
            </Link>
            <p>{messages.store.footerAbout}</p>
            <p className={styles.footerPay}>
              <span>{messages.store.footerPay}</span>
              <span className={styles.pill}>MTN MoMo</span>
              <span className={styles.pill}>Airtel Money</span>
            </p>
          </div>
          {menu?.departments.length ? (
            <nav aria-label="Shop" className={styles.footerCol}>
              <h2>{messages.store.footerShop}</h2>
              <ul>
                <li>
                  <Link href="/shop">{messages.nav.shopAll}</Link>
                </li>
                {menu.departments.map((d) => (
                  <li key={d.id}>
                    <Link href={d.href}>{d.title}</Link>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
          <nav aria-label="Help and policies" className={styles.footerCol}>
            <h2>{messages.store.footerHelp}</h2>
            <ul>
              <li>
                <Link href="/help">{messages.footer.help}</Link>
              </li>
              <li>
                <Link href="/help/delivery-returns">
                  {messages.footer.deliveryReturns}
                </Link>
              </li>
              <li>
                <Link href="/help/terms">{messages.footer.terms}</Link>
              </li>
              <li>
                <Link href="/help/privacy">{messages.footer.privacy}</Link>
              </li>
            </ul>
          </nav>
          <nav aria-label="BeautyBOX" className={styles.footerCol}>
            <h2>{messages.brand.name}</h2>
            <ul>
              <li>
                <Link href="/about">{messages.footer.about}</Link>
              </li>
            </ul>
          </nav>
        </div>
        <div className={styles.footerBottom}>
          <span>
            © {currentKigaliYear()} BeautyBOX · {messages.footer.note}
          </span>
          <a href="#top">
            {messages.store.backToTop}{" "}
            <ArrowUp size={16} aria-hidden="true" />
          </a>
        </div>
      </div>
    </footer>
  );
}

export function DemoBanner() {
  return (
    <div className={styles.demoBanner} role="note">
      <div className="container">{messages.demo.banner}</div>
    </div>
  );
}
