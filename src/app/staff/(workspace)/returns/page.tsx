import Link from "next/link";
import { notFound } from "next/navigation";
import { ReturnRequestsPanel } from "@/components/staff/ReturnRequestsPanel";
import { RETURN_TAB_EMPTY, RETURN_TAB_LABEL, RETURN_TABS, type ReturnTab } from "@/components/staff/return-requests";
import { Notice } from "@/components/ui/Notice";
import { getOrderReturns } from "@/modules/returns/read";
import { listReturnRequests, showsReturns } from "@/modules/returns/requests";
import { currentSettings } from "@/modules/settings/settings";
import { can } from "@/modules/staff/capabilities";
import { staffPageAccess } from "@/server/staff-page";
import styles from "@/components/staff/Vendors.module.css";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 10;

const href = (tab: ReturnTab, cursor?: string) => {
  const query = new URLSearchParams({ ...(tab === "OPEN" ? {} : { state: tab }), ...(cursor ? { cursor } : {}) }).toString();
  return "/staff/returns" + (query ? "?" + query : "");
};

// Staff → Returns (Phase 2 M4b, DR-203): what shoppers ask to send back, the one waiting longest first. Operations
// approves, declines or closes a request, and records the return with the dialog of the order page. While
// return requests are off, the page stays until the last open request is finished, and is then not found.
export default async function ReturnsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const access = await staffPageAccess("orders.readContact");
  if (access.kind === "NONE") return null;
  if (!(await showsReturns())) notFound();
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include return requests." />;
  const sp = await searchParams;
  const tab = RETURN_TABS.find((value) => value === sp.state) ?? "OPEN";
  const cursor = typeof sp.cursor === "string" && UUID.test(sp.cursor) ? sp.cursor : undefined;
  const { items, nextCursor } = await listReturnRequests(access.staff, { state: tab, cursor, limit: PAGE });
  const enabled = (await currentSettings()).returnRequestsEnabled;
  const canDecide = can(access.staff.role, "fulfillment.write") && can(access.staff.role, "refunds.request");
  const open = canDecide ? [...new Set(items.filter((item) => item.estimate).map((item) => item.orderId))] : [];
  const returnsOf = new Map(await Promise.all(open.map(async (orderId) => [orderId, await getOrderReturns(access.staff, orderId)] as const)));

  return (
    <div className={styles.workspace}>
      <div className={styles.header}>
        <h1 className="page-title">Returns</h1>
        <p className={styles.intro}>
          Shoppers ask on their order page to send items back. Approve a request, arrange the collection, check the items, then record the return. The refund is made only when the return is recorded.
        </p>
      </div>
      {enabled ? null : <Notice tone="info" title="Return requests are off, so nobody can ask for a new return. Finish the open ones here." />}

      <nav aria-label="Filter by state">
        <ul className={styles.tabs}>
          {RETURN_TABS.map((value) => (
            <li key={value}>
              <Link href={href(value)} aria-current={tab === value ? "page" : undefined}>{RETURN_TAB_LABEL[value]}</Link>
            </li>
          ))}
        </ul>
      </nav>

      {items.length === 0 ? (
        <div className={styles.empty}>
          <strong>{RETURN_TAB_LABEL[tab]}</strong>
          <span>{cursor ? "No requests on this page. Go back to the first requests to continue." : RETURN_TAB_EMPTY[tab]}</span>
        </div>
      ) : (
        <ReturnRequestsPanel items={items} returnsOf={returnsOf} canDecide={canDecide} label={`Return requests: ${RETURN_TAB_LABEL[tab].toLowerCase()}`} />
      )}

      <div className={styles.pagination}>
        {cursor ? <Link href={href(tab)}>First requests</Link> : null}
        {nextCursor ? <Link href={href(tab, nextCursor)}>Next requests</Link> : null}
      </div>
    </div>
  );
}
