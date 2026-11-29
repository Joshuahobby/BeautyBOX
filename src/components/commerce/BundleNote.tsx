import { formatRwf } from "@/modules/shared/money";
import styles from "./Commerce.module.css";

/** "incl. bundle saving RWF 1,500" under a line whose total has a bundle saving (DR-075). */
export function BundleNote({ amount, names }: { amount: number; names?: string[] }) {
  return (
    <span className={styles.bundleNote}>
      incl. bundle saving {formatRwf(amount)}
      {names?.length ? ` (${names.join(", ")})` : ""}
    </span>
  );
}
