import { VendorSignOutButton } from "./VendorShellClient";
import styles from "./Vendor.module.css";

/** Shown instead of a seller page when the signed-in account has no active seller access. */
export function NoVendorAccess() {
  return (
    <main className={styles.authPage} id="main">
      <div className={styles.card}>
        <h1 className="page-title">No seller access</h1>
        <p>This account does not have active access to a BeautyBOX seller workspace. If your shop was paused or closed, contact BeautyBOX support.</p>
        <VendorSignOutButton />
      </div>
    </main>
  );
}
