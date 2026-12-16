import { VENDOR_EMPTY, VENDOR_TABS } from "@/components/vendor/labels";
import styles from "@/components/vendor/Vendor.module.css";

// The Orders tab. Empty until seller orders reach the workspace (M2c); it shows no seller data.
const TAB = VENDOR_TABS.find((tab) => tab.id === "orders")!;
const EMPTY = VENDOR_EMPTY.orders;

export default function VendorOrdersPage() {
  return (
    <div className={styles.stack}>
      <h1 className="page-title">{TAB.label}</h1>
      <section className={styles.fieldset} aria-labelledby="orders-empty-title">
        <h2 id="orders-empty-title" className="section-title">{EMPTY.title}</h2>
        <p>{EMPTY.body}</p>
      </section>
    </div>
  );
}
