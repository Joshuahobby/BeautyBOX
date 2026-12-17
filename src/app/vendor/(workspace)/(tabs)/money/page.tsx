import { VENDOR_EMPTY, VENDOR_TABS } from "@/components/vendor/labels";
import styles from "@/components/vendor/Vendor.module.css";
import { vendorWorkspaceAccess } from "@/server/vendor-page";

// The Money tab. Empty until sales and payouts reach the workspace in a later milestone; it shows no seller data.
const TAB = VENDOR_TABS.find((tab) => tab.id === "money")!;
const EMPTY = VENDOR_EMPTY.money;

// Layouts are not rendered again on a client move between tabs, so this page checks the seller itself.
export default async function VendorMoneyPage() {
  const access = await vendorWorkspaceAccess();
  if (access.kind !== "OK") return null;
  return (
    <div className={styles.stack}>
      <h1 className="page-title">{TAB.label}</h1>
      <section className={styles.fieldset} aria-labelledby="money-empty-title">
        <h2 id="money-empty-title" className="section-title">{EMPTY.title}</h2>
        <p>{EMPTY.body}</p>
      </section>
    </div>
  );
}
