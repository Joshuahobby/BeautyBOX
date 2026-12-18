import Link from "next/link";
import { Notice } from "@/components/ui/Notice";
import {
  MODERATION_STATE_LABEL, MODERATION_STATE_TONE, SHOP_STATUS_LABEL, SHOP_STATUS_TONE, WAITING_FOR_STAFF,
} from "@/components/staff/labels";
import { formatKigaliDateTime } from "@/messages";
import { moderationQueue, type ModerationQueueState, type ModerationSummary } from "@/modules/staff/moderation";
import { staffPageAccess } from "@/server/staff-page";
import staff from "@/components/staff/Staff.module.css";
import styles from "@/components/staff/Vendors.module.css";

export const dynamic = "force-dynamic";

const STATES = ["PENDING_REVIEW", "APPROVED", "REJECTED", "SUSPENDED"] as const satisfies readonly ModerationQueueState[];
const TAB_LABEL: Record<ModerationQueueState, string> = {
  PENDING_REVIEW: "Waiting for review",
  APPROVED: "Approved",
  REJECTED: "Sent back for changes",
  SUSPENDED: "Paused",
};
const EMPTY: Record<ModerationQueueState, string> = {
  PENDING_REVIEW: "No seller products are waiting for review.",
  APPROVED: "No seller products are approved yet.",
  REJECTED: "No products are waiting for the seller's changes.",
  SUSPENDED: "No products are paused.",
};
const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function StateBadge({ state }: { state: string }) {
  return <span className={BADGE[MODERATION_STATE_TONE[state] ?? "plain"]}>{MODERATION_STATE_LABEL[state] ?? state}</span>;
}

/** An approved product's place in the shop, and what it waits for when it is not there yet (R16, R17). */
function ShopStatus({ item }: { item: ModerationSummary }) {
  if (!item.shopStatus) return null;
  return (
    <>
      <span className={BADGE[SHOP_STATUS_TONE[item.shopStatus] ?? "plain"]}>{SHOP_STATUS_LABEL[item.shopStatus]}</span>
      {item.waitingFor ? <span className="label-text muted"> {WAITING_FOR_STAFF[item.waitingFor]}</span> : null}
    </>
  );
}

const dateOf = (value: string | null) => (value ? formatKigaliDateTime(value) : "Not recorded");
const words = (item: ModerationSummary) => (item.flaggedTerms.length ? item.flaggedTerms.join(", ") : "None found");

// Staff → Moderation (Phase 2 M2c, spec §7.3): seller products to review against the Rwanda FDA checks,
// the one waiting longest first. Cards below 768 px, table rows from 768 px.
export default async function ModerationPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const access = await staffPageAccess("catalog.moderate");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include product moderation." />;
  const sp = await searchParams;
  const state = STATES.find((value) => value === sp.state) ?? "PENDING_REVIEW";
  const cursor = typeof sp.cursor === "string" && UUID.test(sp.cursor) ? sp.cursor : undefined;
  const page = await moderationQueue(access.staff, { state, cursor, limit: 25 });
  // Waiting for review shows when the seller sent it; the other tabs show the latest decision, their order.
  const pending = state === "PENDING_REVIEW";
  const approved = state === "APPROVED";
  const dateLabel = pending ? "Sent" : "Decided";
  const when = (item: ModerationSummary) => dateOf(pending ? item.submittedAt : item.moderatedAt);
  const listLabel = approved ? "Approved seller products" : "Products to review";

  const href = (changes: { state?: ModerationQueueState; cursor?: string | null }) => {
    const params = new URLSearchParams();
    const nextState = changes.state ?? state;
    if (nextState !== "PENDING_REVIEW") params.set("state", nextState);
    if (changes.cursor) params.set("cursor", changes.cursor);
    const query = params.toString();
    return "/staff/moderation" + (query ? "?" + query : "");
  };
  const empty = cursor ? "No products on this page. Go back to the first products to continue." : EMPTY[state];

  return (
    <div className={styles.workspace}>
      <div className={styles.header}>
        <h1 className="page-title">Moderation</h1>
        <p className={styles.intro}>
          Check each seller product against the Rwanda FDA rules before shoppers can see it. Approve it, send it back with a note, or pause it. Approved shows the products already approved, so you can pause one after a complaint.
        </p>
      </div>

      <nav aria-label="Filter by review state">
        <ul className={styles.tabs}>
          {STATES.map((tab) => (
            <li key={tab}>
              <Link href={href({ state: tab, cursor: null })} aria-current={state === tab ? "page" : undefined}>
                {TAB_LABEL[tab]}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      {page.items.length === 0 ? (
        <div className={styles.empty}>
          <strong>{TAB_LABEL[state]}</strong>
          <span>{empty}</span>
        </div>
      ) : (
        <>
          <ul className={staff.mobileOrderList} aria-label={listLabel}>
            {page.items.map((item) => (
              <li key={item.productId}>
                <div className={styles.itemHead}>
                  <Link href={`/staff/moderation/${item.productId}`} className={styles.itemName}>
                    {item.title}
                  </Link>
                  <StateBadge state={item.moderationState} />
                </div>
                <dl>
                  <dt>Shop</dt>
                  <dd>{item.shopName}</dd>
                  <dt>Category</dt>
                  <dd>{item.categoryTitle}</dd>
                  <dt>{dateLabel}</dt>
                  <dd>{when(item)}</dd>
                  {approved ? (
                    <>
                      <dt>Shop</dt>
                      <dd><ShopStatus item={item} /></dd>
                    </>
                  ) : (
                    <>
                      <dt>Photos</dt>
                      <dd>{item.photoCount}</dd>
                      <dt>Words to check</dt>
                      <dd>{words(item)}</dd>
                    </>
                  )}
                </dl>
                {approved ? (
                  <Link href={`/staff/moderation/${item.productId}#moderation-decision`} className={styles.rowAction} aria-label={`Pause or send back ${item.title}`}>
                    Pause or send back
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
          <div className={`${staff.tableRegion} ${staff.orderTable}`} role="region" aria-label={listLabel} tabIndex={0}>
            <table className={staff.table}>
              <thead>
                <tr>
                  <th scope="col">Product</th>
                  <th scope="col">Shop</th>
                  <th scope="col">Category</th>
                  <th scope="col">{dateLabel}</th>
                  {approved ? (
                    <>
                      <th scope="col">In the shop</th>
                      <th scope="col">Action</th>
                    </>
                  ) : (
                    <>
                      <th scope="col" className={staff.num}>Photos</th>
                      <th scope="col">Words to check</th>
                      <th scope="col">State</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {page.items.map((item) => (
                  <tr key={item.productId}>
                    <td>
                      <Link href={`/staff/moderation/${item.productId}`}>{item.title}</Link>
                      <br />
                      <span className="label-text muted">{item.brand}</span>
                    </td>
                    <td>{item.shopName}</td>
                    <td>{item.categoryTitle}</td>
                    <td className="tabular">{when(item)}</td>
                    {approved ? (
                      <>
                        <td><ShopStatus item={item} /></td>
                        <td>
                          <Link href={`/staff/moderation/${item.productId}#moderation-decision`} className={styles.rowAction} aria-label={`Pause or send back ${item.title}`}>
                            Pause or send back
                          </Link>
                        </td>
                      </>
                    ) : (
                      <>
                        <td className={staff.num}>{item.photoCount}</td>
                        <td>{words(item)}</td>
                        <td>
                          <StateBadge state={item.moderationState} />
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <div className={styles.pagination}>
        {cursor ? <Link href={href({ cursor: null })}>First products</Link> : null}
        {page.nextCursor ? <Link href={href({ cursor: page.nextCursor })}>Next products</Link> : null}
      </div>
    </div>
  );
}
