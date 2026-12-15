import Link from "next/link";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { ENTITY_TYPE_LABEL, percentFromBasisPoints, SELLER_STATUS_LABEL, SELLER_STATUS_TONE } from "@/components/vendor/labels";
import { formatKigaliDateTime } from "@/messages";
import { listStaffVendors } from "@/modules/staff/vendors";
import { staffPageAccess } from "@/server/staff-page";
import styles from "@/components/staff/Vendors.module.css";
import fields from "@/components/ui/Field.module.css";

export const dynamic = "force-dynamic";

const STATUSES = ["PENDING_APPROVAL", "REJECTED", "APPROVED", "SUSPENDED", "DRAFT"] as const;
type Status = (typeof STATUSES)[number];
const TAB_LABEL: Record<"ALL" | Status, string> = {
  ALL: "All shops",
  PENDING_APPROVAL: "Waiting for review",
  REJECTED: "Changes needed",
  APPROVED: "Approved",
  SUSPENDED: "Paused",
  DRAFT: "Not sent yet",
};
const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Seller applications and shops (Phase 2 M1). The shop waiting longest is first.
export default async function VendorsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const access = await staffPageAccess("vendors.read");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include seller shops." />;
  const sp = await searchParams;
  const status = STATUSES.find((value) => value === sp.status);
  const q = typeof sp.q === "string" && sp.q.trim() ? sp.q.trim().slice(0, 100) : undefined;
  const cursor = typeof sp.cursor === "string" && UUID.test(sp.cursor) ? sp.cursor : undefined;
  const result = await listStaffVendors(access.staff, { status, q, cursor: cursor ?? null, limit: 25 });

  const href = (changes: { status?: Status | null; cursor?: string | null }) => {
    const nextStatus = changes.status === undefined ? status : (changes.status ?? undefined);
    const params = new URLSearchParams();
    if (nextStatus) params.set("status", nextStatus);
    if (q) params.set("q", q);
    if (changes.cursor) params.set("cursor", changes.cursor);
    const query = params.toString();
    return "/staff/vendors" + (query ? "?" + query : "");
  };

  return (
    <div className={styles.workspace}>
      <div className={styles.header}>
        <h1 className="page-title">Seller shops</h1>
        <p className={styles.intro}>Review applications from sellers, approve or send them back, and manage shops once they are live.</p>
      </div>

      <nav aria-label="Filter by status">
        <ul className={styles.tabs}>
          {(["ALL", ...STATUSES] as const).map((tab) => (
            <li key={tab}>
              <Link href={href({ status: tab === "ALL" ? null : tab, cursor: null })} aria-current={(tab === "ALL" ? !status : status === tab) ? "page" : undefined}>
                {TAB_LABEL[tab]}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <form className={styles.search} method="get" action="/staff/vendors" role="search" aria-label="Search seller shops">
        {status ? <input type="hidden" name="status" value={status} /> : null}
        <div className={fields.field}>
          <label htmlFor="vendor-search" className={fields.label}>Search by shop name, web link or email</label>
          <input id="vendor-search" name="q" type="search" className={fields.input} defaultValue={q ?? ""} maxLength={100} />
        </div>
        <Button type="submit">Search</Button>
      </form>

      {result.items.length === 0 ? (
        <div className={styles.empty}>
          <strong>{cursor ? "No shops on this page" : q || status ? "No shops match" : "No seller applications yet"}</strong>
          <span>{cursor ? "Go back to the first shops to continue." : q || status ? "Try a different search or filter." : "New applications will appear here."}</span>
        </div>
      ) : (
        <ul className={styles.list} aria-label="Seller shops">
          {result.items.map((shop) => (
            <li key={shop.sellerId} className={styles.item}>
              <div className={styles.itemHead}>
                <Link href={`/staff/vendors/${shop.sellerId}`} className={styles.itemName}>
                  {shop.shopName}
                </Link>
                <span className={BADGE[SELLER_STATUS_TONE[shop.status] ?? "plain"]}>
                  {SELLER_STATUS_LABEL[shop.status] ?? shop.status}
                  {shop.isPaused ? ", orders paused" : ""}
                </span>
              </div>
              <p className={styles.meta}>
                <span>{shop.contactEmail ?? "No email"}</span>
                <span>{shop.entityType ? ENTITY_TYPE_LABEL[shop.entityType] : "Seller type not chosen"}</span>
                <span>{shop.neighborhood ?? "Area not chosen"}</span>
                <span>
                  {shop.lastSubmittedAt ? `Sent ${formatKigaliDateTime(shop.lastSubmittedAt)}` : "Not sent yet"}
                  {shop.resubmitCount > 0 ? `, sent again ${shop.resubmitCount} ${shop.resubmitCount === 1 ? "time" : "times"}` : ""}
                </span>
                {shop.commissionBpsOverride !== null ? <span>Custom commission {percentFromBasisPoints(shop.commissionBpsOverride)}</span> : null}
              </p>
            </li>
          ))}
        </ul>
      )}

      <div className={styles.pagination}>
        {cursor ? <Link href={href({ cursor: null })}>First shops</Link> : null}
        {result.nextCursor ? <Link href={href({ cursor: result.nextCursor })}>Next shops</Link> : null}
      </div>
    </div>
  );
}
