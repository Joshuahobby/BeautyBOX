import Link from "next/link";
import type { EarlierShop } from "@/modules/vendors/new-shop";
import { NEW_SHOP_COPY as copy } from "./labels";
import styles from "./Vendor.module.css";

/** The closed shops this seller had before the current one (DR-223): a link to each one's money and statements. */
export function EarlierShops({ shops }: { shops: EarlierShop[] }) {
  if (shops.length === 0) return null;
  return (
    <section className={styles.fieldset} aria-labelledby="earlier-shops-title">
      <h2 id="earlier-shops-title" className="section-title">{shops.length === 1 ? copy.earlierOne : copy.earlierMany}</h2>
      <ul className={styles.lineList}>
        {shops.map((shop) => (
          <li key={shop.sellerId} className={styles.lineItem}>
            <Link href={`/vendor/earlier-shop/${shop.sellerId}`} className={styles.actionLink}>{copy.earlierLink(shop.name)}</Link>
            <span className={`label-text ${styles.lead}`}>{copy.earlierUntil(shop.until)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
