import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import {
  offerableProductsForStaff,
  staffOfferQueue,
  type OfferQueueSort,
  type OfferQueueStatus,
} from "@/modules/catalog/offers";
import { now } from "@/modules/shared/clock";
import { can } from "@/modules/staff/capabilities";
import { staffPageAccess } from "@/server/staff-page";
import { OffersWorkspace } from "./OffersWorkspace";
import { formatOfferDateTime } from "./offer-time";
import styles from "@/components/staff/Staff.module.css";

export const dynamic = "force-dynamic";

const STATUS_TABS: readonly { key: OfferQueueStatus; label: string }[] = [
  { key: "CURRENT", label: "Current" },
  { key: "LIVE", label: "Live now" },
  { key: "SCHEDULED", label: "Scheduled" },
  { key: "ENDED", label: "Ended" },
  { key: "ALL", label: "All" },
];

const SORTS: readonly { value: OfferQueueSort; label: string }[] = [
  { value: "schedule", label: "Live first, then schedule" },
  { value: "ending", label: "Ending soonest" },
  { value: "discount", label: "Biggest discount" },
  { value: "product", label: "Product A–Z" },
];

function plural(count: number, singular: string, pluralWord = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

// Staff → Offers (DR-073, DR-101): KPI summary, status tabs, search/campaign/sort filters,
// price/stock impact, margin guardrails, modal edit/end dialogs, bulk end, and offer composer.
export default async function StaffOffersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const access = await staffPageAccess("catalog.read");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include the catalog." />;
  const canEdit = can(access.staff.role, "catalog.publish");

  const sp = await searchParams;
  const attention = sp.attention === "checks";
  const status: OfferQueueStatus =
    !attention && STATUS_TABS.some((t) => t.key === sp.status) ? (sp.status as OfferQueueStatus) : "CURRENT";
  const q = sp.q?.trim().slice(0, 80) || undefined;
  const campaign = sp.campaign?.trim().slice(0, 80) || undefined;
  const sort: OfferQueueSort = SORTS.some((s) => s.value === sp.sort) ? (sp.sort as OfferQueueSort) : "schedule";
  const rawPage = Number(sp.page ?? "1");
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;

  const [queue, products] = await Promise.all([
    staffOfferQueue({ status, q, campaign, attention, sort, page, pageSize: 25 }),
    canEdit ? offerableProductsForStaff() : Promise.resolve([]),
  ]);

  const referenceNow = now();
  const baseSearch = {
    ...(q ? { q } : {}),
    ...(campaign ? { campaign } : {}),
    ...(sort !== "schedule" ? { sort } : {}),
  };
  const href = (params: Record<string, string | undefined>) => {
    const merged: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...baseSearch, ...params })) {
      if (v) merged[k] = v;
    }
    const qs = new URLSearchParams(merged).toString();
    return qs ? `/staff/offers?${qs}` : "/staff/offers";
  };

  const tabCount: Record<OfferQueueStatus, number> = {
    CURRENT: queue.counts.current,
    LIVE: queue.counts.LIVE,
    SCHEDULED: queue.counts.SCHEDULED,
    ENDED: queue.counts.ENDED,
    ALL: queue.counts.total,
  };

  const filtered = Boolean(q || campaign || sort !== "schedule");
  const clearHref = href({ q: undefined, campaign: undefined, sort: undefined, status: status === "CURRENT" ? undefined : status, attention: attention ? "checks" : undefined });

  const emptyText =
    filtered || attention
      ? "No offers match your filter."
      : status === "LIVE"
        ? "No offers are live right now."
        : status === "SCHEDULED"
          ? "No upcoming offers are scheduled."
          : status === "ENDED"
            ? "No ended offers yet."
            : "No scheduled or live offers.";

  const currentTabParams = {
    ...(status !== "CURRENT" ? { status } : {}),
    ...(attention ? { attention: "checks" } : {}),
  };

  const pagination =
    queue.totalPages > 1 ? (
      <nav aria-label="Offer pages" className={styles.row}>
        <span className="label-text muted">
          Page {queue.page} of {queue.totalPages} ({plural(queue.totalMatching, "offer")})
        </span>
        {queue.page > 1 ? (
          <Link href={href({ ...currentTabParams, page: queue.page === 2 ? undefined : String(queue.page - 1) })}>
            Previous page
          </Link>
        ) : null}
        {queue.page < queue.totalPages ? (
          <Link href={href({ ...currentTabParams, page: String(queue.page + 1) })}>Next page</Link>
        ) : null}
      </nav>
    ) : null;

  return (
    <div className={styles.stack}>
      <div className={styles.queueHeader}>
        <div>
          <h1 className="page-title">Offers</h1>
          <p className="label-text muted" aria-live="polite">
            {`${plural(queue.totalMatching, "offer")} shown · ${queue.kpis.liveCount} live now, ${queue.kpis.scheduledCount} scheduled · Kigali time (UTC+2)`}
          </p>
        </div>
        {canEdit ? <ButtonLink href="#new-offer-section">New offer</ButtonLink> : null}
      </div>

      <p className="muted">
        A percentage off every option of a product, rounded to the nearest RWF 100. Customers pay the offer price at
        checkout while the offer is live; orders already paid keep the price they paid.
      </p>

      <div className={styles.kpiGrid}>
        <div className={`${styles.kpi} ${styles.kpiLead}`}>
          <span className={styles.kpiLabel}>Live now</span>
          <strong className={styles.kpiValue}>{queue.kpis.liveCount}</strong>
          <span className="label-text muted">
            {queue.kpis.liveCampaignCount > 0
              ? `${plural(queue.kpis.liveCampaignCount, "active campaign")}`
              : "No active campaigns"}
          </span>
        </div>

        <div className={styles.kpi}>
          <span className={styles.kpiLabel}>Ending within 24h</span>
          <strong className={styles.kpiValue}>{queue.kpis.endingWithin24hCount}</strong>
          <span className="label-text muted">
            {queue.kpis.earliestEndingAt
              ? `Next ends ${formatOfferDateTime(queue.kpis.earliestEndingAt, referenceNow)}`
              : "None ending in 24h"}
          </span>
        </div>

        <div className={styles.kpi}>
          <span className={styles.kpiLabel}>Scheduled</span>
          <strong className={styles.kpiValue}>{queue.kpis.scheduledCount}</strong>
          <span className="label-text muted">
            {queue.kpis.nextStartingAt
              ? `Next starts ${formatOfferDateTime(queue.kpis.nextStartingAt, referenceNow)}`
              : "No upcoming offers"}
          </span>
        </div>

        {queue.kpis.globalAttentionCount > 0 ? (
          <Link href="/staff/offers?attention=checks" className={`${styles.kpi} ${styles.kpiAlert}`}>
            <span className={styles.kpiLabel}>Margin &amp; shelf checks</span>
            <strong className={styles.kpiValue}>{queue.kpis.globalAttentionCount}</strong>
            <span className={styles.panelLink}>
              Review flagged offers <ArrowRight size={14} aria-hidden="true" />
            </span>
          </Link>
        ) : (
          <div className={styles.kpi}>
            <span className={styles.kpiLabel}>Margin &amp; shelf checks</span>
            <strong className={styles.kpiValue}>0</strong>
            <span className="label-text muted">&gt;20% off, draft, or out of stock</span>
          </div>
        )}
      </div>

      <nav aria-label="Offer status" className={styles.statusTabs}>
        <ul>
          {STATUS_TABS.map((t) => (
            <li key={t.key}>
              <Link
                href={href({ status: t.key === "CURRENT" ? undefined : t.key, attention: undefined, page: undefined })}
                aria-current={!attention && status === t.key ? "page" : undefined}
              >
                {t.label}
                <span className={styles.tabCount}>{tabCount[t.key]}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      {queue.counts.attention > 0 || attention ? (
        <p className={styles.row}>
          {attention ? (
            <Link href={href({ attention: undefined, page: undefined })}>Show current offers</Link>
          ) : (
            <Link href={href({ attention: "checks", status: undefined, page: undefined })} className={styles.attentionLink}>
              {queue.counts.attention === 1
                ? "1 offer needs review (>20% off or not on shelf)"
                : `${queue.counts.attention} offers need review (>20% off or not on shelf)`}
            </Link>
          )}
        </p>
      ) : null}

      <form className={styles.filterBar} action="/staff/offers" role="search" aria-label="Search offers">
        {!attention && status !== "CURRENT" ? <input type="hidden" name="status" value={status} /> : null}
        {attention ? <input type="hidden" name="attention" value="checks" /> : null}
        <div className={styles.filterField}>
          <label htmlFor="offers-q" className="label-text">
            Product, brand, SKU or campaign
          </label>
          <input
            id="offers-q"
            name="q"
            type="search"
            defaultValue={q}
            autoComplete="off"
            spellCheck={false}
            className={styles.filterInput}
          />
        </div>
        <div className={styles.filterField}>
          <label htmlFor="offers-campaign" className="label-text">
            Campaign
          </label>
          <select
            id="offers-campaign"
            name="campaign"
            defaultValue={campaign ?? ""}
            className={styles.selectCompact}
          >
            <option value="">All campaigns</option>
            {queue.campaigns.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name} ({c.currentCount > 0 ? `${c.currentCount} current` : `${c.totalCount} ended`})
              </option>
            ))}
          </select>
        </div>
        <div className={styles.filterField}>
          <label htmlFor="offers-sort" className="label-text">
            Sort
          </label>
          <select id="offers-sort" name="sort" defaultValue={sort} className={styles.selectCompact}>
            {SORTS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
        <div className={styles.filterActions}>
          <button type="submit" className={styles.filterButton}>
            Search
          </button>
          {filtered ? <Link href={clearHref}>Clear filters</Link> : null}
        </div>
      </form>

      <OffersWorkspace
        offers={queue.items}
        products={products}
        campaigns={queue.campaigns}
        canEdit={canEdit}
        activeCampaign={campaign ?? null}
        currentStatus={status}
        referenceNowIso={referenceNow.toISOString()}
        emptyText={emptyText}
        pagination={pagination}
      />
    </div>
  );
}
