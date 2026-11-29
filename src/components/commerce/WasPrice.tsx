import { formatRwf } from "@/modules/shared/money";
import styles from "./Commerce.module.css";

/** The regular price, struck through, beside an offer price (DR-073). */
export function WasPrice({ amount }: { amount: number }) {
  return (
    <s className={styles.wasPrice}>
      <span className="visually-hidden">Regular price </span>
      {formatRwf(amount)}
    </s>
  );
}

/** "−20%" tag for a product on offer. */
export function OfferTag({ percent }: { percent: number }) {
  return <span className={styles.offerTag}>−{percent}%</span>;
}
