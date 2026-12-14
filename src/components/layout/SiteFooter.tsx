import Link from "next/link";
import { AppSettingsLink } from "@/components/pwa/Mobile";
import { DEPARTMENTS, type Department } from "@/content/marketplace";
import { beautybox, businessContact } from "@/content/beautybox";
import { currentKigaliYear, messages } from "@/messages";
import { Wordmark } from "./Wordmark";
import styles from "./Layout.module.css";

const Icon = ({ children }: { children: React.ReactNode }) => (
  <svg
    aria-hidden="true"
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {children}
  </svg>
);

/** Footer of the marketplace design (DR-070). The design's bracketed contact placeholders
 * are filled from the founder-supplied contact details (src/content/beautybox.ts); the
 * design's social links wait for real account addresses. */
export function SiteFooter({
  departments = DEPARTMENTS,
  hasLocal = false,
}: {
  departments?: readonly Department[];
  hasLocal?: boolean;
} = {}) {
  return (
    <footer className={styles.footer}>
      <div className={styles.footIn}>
        <div className={styles.foot}>
          <div className={styles.footBrand}>
            <span role="img" aria-label="BeautyBOX" className={styles.footLogo}>
              <Wordmark reversed />
            </span>
            <p>
              A Kigali beauty shop. Everything you see is on our shelf, delivered
              to your door. Prices in RWF.
            </p>
            <div className={styles.accept}>
              <span>We accept</span>
              <span className={styles.pill}>MTN MoMo</span>
              <span className={styles.pill}>Airtel Money</span>
            </div>
          </div>
          <div id="mk-contact" className={styles.footContact}>
            <h2 className={styles.footH}>Visit or call us</h2>
            <span className={styles.contactRow}>
              <Icon>
                <path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" />
              </Icon>
              <a href={"tel:" + businessContact.phone.replace(/\s/g, "")}>
                {businessContact.phone}
              </a>
            </span>
            <span className={styles.contactRow}>
              <Icon>
                <rect x="3" y="5" width="18" height="14" rx="2" />
                <path d="m3.5 6.5 8.5 6 8.5-6" />
              </Icon>
              <a href={"mailto:" + businessContact.email}>{businessContact.email}</a>
            </span>
            <span className={styles.contactRow}>
              <Icon>
                <path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z" />
                <circle cx="12" cy="10" r="2.5" />
              </Icon>
              <span>{beautybox.location}</span>
            </span>
            <span className={styles.contactRow}>
              <Icon>
                <circle cx="12" cy="12" r="8.5" />
                <path d="M12 7.5V12l3 2" />
              </Icon>
              <span>Open {businessContact.hours}</span>
            </span>
          </div>
          <nav aria-label="Shop" className={styles.footNav + " " + styles.footShop}>
            <h2 className={styles.footH}>Shop</h2>
            {departments.map((d) => (
              <Link key={d.id} href={"/shop?category=" + d.categorySlug}>
                {d.label}
              </Link>
            ))}
            {hasLocal ? <Link href="/?view=local#mk-shelf">Made in Rwanda</Link> : null}
          </nav>
          <nav aria-label="Help" className={styles.footNav}>
            <h2 className={styles.footH}>Help</h2>
            <Link href="/order-access">Track an order</Link>
            <Link href="/help/delivery-returns">Delivery &amp; fees</Link>
            <Link href="/?faq=returns#mk-faq">Returns</Link>
            <Link href="/help">Contact us</Link>
            <AppSettingsLink />
          </nav>
          <nav aria-label="BeautyBOX" className={styles.footNav}>
            <h2 className={styles.footH2}>BeautyBOX</h2>
            <Link href="/about">About us</Link>
            <Link href="/help/terms">Terms</Link>
            <Link href="/help/privacy">Privacy</Link>
          </nav>
        </div>
        <div className={styles.footBottom}>
          <span>© {currentKigaliYear()} BeautyBOX · Kigali, Rwanda</span>
          <a href="#top">Back to top ↑</a>
        </div>
      </div>
    </footer>
  );
}

export function DemoBanner() {
  return (
    <div className={styles.demoBanner} role="note">
      <div className={styles.wrap}>{messages.demo.banner}</div>
    </div>
  );
}
