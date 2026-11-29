import { Notice } from "@/components/ui/Notice";
import { listStaffBundles } from "@/modules/catalog/bundles";
import { offerableProducts } from "@/modules/catalog/offers";
import { formatRwf } from "@/modules/shared/money";
import { staffPageAccess } from "@/server/staff-page";
import { can } from "@/modules/staff/capabilities";
import { BundleForm, EndBundleButton } from "./BundleForm";
import styles from "@/components/staff/Staff.module.css";

export const dynamic = "force-dynamic";

const kigali = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Kigali",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

const STATUS: Record<string, string> = { SCHEDULED: "Scheduled", LIVE: "Live now", ENDED: "Ended" };

// Bundles (DR-075): sets of products sold together for less, and the form to add more. Each
// complete set in a cart pays, per product, the better of its offer price and its bundle price.
export default async function StaffBundlesPage() {
  const access = await staffPageAccess("catalog.read");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include the catalog." />;
  const canEdit = can(access.staff.role, "catalog.publish");
  const [bundles, products] = await Promise.all([listStaffBundles(), canEdit ? offerableProducts() : Promise.resolve([])]);
  return (
    <div className={styles.stack}>
      <h1 className="page-title">Bundles</h1>
      <p className="muted">
        Two to six products sold together for less. Each complete set in a cart takes the percentage off each product’s
        regular price; a product already on a better offer keeps its offer price, so savings never stack. Orders already
        paid keep the price they paid.
      </p>
      <div className={styles.tableRegion} role="region" aria-label="Bundles" tabIndex={0}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Bundle</th>
              <th scope="col">Products</th>
              <th scope="col" className={styles.num}>
                Off
              </th>
              <th scope="col">Starts</th>
              <th scope="col">Ends</th>
              <th scope="col">Status</th>
              {canEdit ? <th scope="col">Action</th> : null}
            </tr>
          </thead>
          <tbody>
            {bundles.length === 0 ? (
              <tr>
                <td colSpan={canEdit ? 7 : 6}>No scheduled or live bundles.</td>
              </tr>
            ) : (
              bundles.map((b) => (
                <tr key={b.id}>
                  <td>
                    {b.name}
                    {b.isDemo ? <div className="label-text muted">demo products</div> : null}
                  </td>
                  <td>{b.products.map((p) => p.title).join(", ")}</td>
                  <td className={styles.num}>{b.percentOff}%</td>
                  <td>{kigali.format(new Date(b.startsAt))}</td>
                  <td>{b.endsAt ? kigali.format(new Date(b.endsAt)) : "No end"}</td>
                  <td>{STATUS[b.status]}</td>
                  {canEdit ? (
                    <td>
                      <EndBundleButton bundleId={b.id} version={b.version} title={b.name} />
                    </td>
                  ) : null}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {canEdit ? (
        <BundleForm
          products={products.map((p) => ({
            id: p.id,
            label: `${p.title} · ${p.brand} · ${formatRwf(p.priceRwf)}${p.isDemo ? " · demo" : ""}${p.published ? "" : " · draft"}`,
          }))}
        />
      ) : null}
    </div>
  );
}
