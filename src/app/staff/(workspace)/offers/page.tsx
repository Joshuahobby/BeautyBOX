import { Notice } from "@/components/ui/Notice";
import { listStaffOffers, offerableProducts } from "@/modules/catalog/offers";
import { formatRwf } from "@/modules/shared/money";
import { staffPageAccess } from "@/server/staff-page";
import { can } from "@/modules/staff/capabilities";
import { EndOfferButton, OfferForm } from "./OfferForm";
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

// Real offers (DR-073): what is on offer now or later, and the form to add more. The
// checkout charges an offer price only while the offer is live.
export default async function StaffOffersPage() {
  const access = await staffPageAccess("catalog.read");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include the catalog." />;
  const canEdit = can(access.staff.role, "catalog.publish");
  const [offers, products] = await Promise.all([listStaffOffers(), canEdit ? offerableProducts() : Promise.resolve([])]);
  return (
    <div className={styles.stack}>
      <h1 className="page-title">Offers</h1>
      <p className="muted">
        A percentage off every option of a product, between a start and an end (Kigali time). Customers pay the offer
        price at checkout while the offer is live; orders already paid keep the price they paid.
      </p>
      <div className={styles.tableRegion} role="region" aria-label="Offers" tabIndex={0}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col">Campaign</th>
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
            {offers.length === 0 ? (
              <tr>
                <td colSpan={canEdit ? 7 : 6}>No scheduled or live offers.</td>
              </tr>
            ) : (
              offers.map((o) => (
                <tr key={o.id}>
                  <td>
                    {o.productTitle}
                    <div className="label-text muted">
                      {o.productBrand}
                      {o.isDemo ? " · demo product" : ""}
                    </div>
                  </td>
                  <td>{o.campaign}</td>
                  <td className={styles.num}>{o.percentOff}%</td>
                  <td>{kigali.format(new Date(o.startsAt))}</td>
                  <td>{kigali.format(new Date(o.endsAt))}</td>
                  <td>{STATUS[o.status]}</td>
                  {canEdit ? (
                    <td>
                      <EndOfferButton offerId={o.id} version={o.version} title={o.productTitle} />
                    </td>
                  ) : null}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {canEdit ? (
        <OfferForm
          products={products.map((p) => ({
            id: p.id,
            label: `${p.title} · ${p.brand} · ${formatRwf(p.priceRwf)}${p.isDemo ? " · demo" : ""}${p.published ? "" : " · draft"}`,
          }))}
        />
      ) : null}
    </div>
  );
}
