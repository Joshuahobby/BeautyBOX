import Link from "next/link";
import { z } from "zod";
import type { OrderState } from "@/generated/prisma/client";
import {
  staffOrderCounts,
  staffOrderQueue,
  type StaffOrderSort,
} from "@/modules/orders/staff-views";
import { formatKigaliDateTime } from "@/messages";
import { now } from "@/modules/shared/clock";
import { formatRwf } from "@/modules/shared/money";
import {
  WAITING_FLAG_MINUTES,
  formatAge,
  minutesBetween,
} from "@/modules/staff/overview-math";
import {
  humanize,
  ORDER_STATE_LABEL as STATE_LABEL,
} from "@/components/staff/labels";
import { Notice } from "@/components/ui/Notice";
import { staffPageAccess } from "@/server/staff-page";
import styles from "@/components/staff/Staff.module.css";

export const dynamic = "force-dynamic";

type SearchParams = Promise<Record<string, string | undefined>>;

// Tabs in the order work moves through, then the closed states.
const STATES = [
  "PAID",
  "PREPARING",
  "ON_HOLD",
  "DISPATCHED",
  "AWAITING_PAYMENT",
  "DELIVERED",
  "CANCELLED",
] as const satisfies readonly OrderState[];
type OrderStateFilter = (typeof STATES)[number];

/** Queues of paid work: oldest first by default, so nothing waits unseen at the bottom. */
const WORK_QUEUES = new Set<OrderStateFilter>([
  "PAID",
  "PREPARING",
  "ON_HOLD",
  "DISPATCHED",
]);

/** States where the customer has paid and is waiting for the parcel. */
const WAITING_STATES = new Set<string>([
  "PAID",
  "PREPARING",
  "ON_HOLD",
  "DISPATCHED",
]);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A YYYY-MM-DD date as the start of that Kigali day (UTC+2, no daylight saving). */
function kigaliDay(value: string | undefined): Date | undefined {
  if (!value || !DAY.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00+02:00`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

type QueueItem = Awaited<ReturnType<typeof staffOrderQueue>>["items"][number];

// A01 order queue. Payment and fulfilment are separate facts; contact details are not
// listed in bulk (CC-11).
export default async function StaffOrdersPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const access = await staffPageAccess("orders.read");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN")
    return <Notice tone="warning" title="Your role does not include orders." />;
  const sp = await searchParams;
  const cancellationOnly = sp.attention === "cancellation";
  const state =
    !cancellationOnly && STATES.includes(sp.state as OrderStateFilter)
      ? (sp.state as OrderStateFilter)
      : undefined;
  const reference = sp.reference?.trim().slice(0, 20) || undefined;
  const fromDay = kigaliDay(sp.from);
  const toDay = kigaliDay(sp.to);
  const from = fromDay ? sp.from : undefined;
  const to = toDay ? sp.to : undefined;
  const defaultSort: StaffOrderSort =
    cancellationOnly || (state && WORK_QUEUES.has(state)) ? "oldest" : "newest";
  const sort: StaffOrderSort =
    sp.sort === "oldest" || sp.sort === "newest" ? sp.sort : defaultSort;
  const cursor = z.uuid().safeParse(sp.cursor).success ? sp.cursor! : null;

  const range = {
    reference,
    from: fromDay,
    // Through the end of the chosen Kigali day.
    to: toDay ? new Date(toDay.getTime() + 24 * 60 * 60 * 1000 - 1) : undefined,
  };
  const [page, counts] = await Promise.all([
    staffOrderQueue({
      ...range,
      state,
      cancellationRequested: cancellationOnly || undefined,
      sort,
      cursor,
      limit: 25,
    }),
    staffOrderCounts(range),
  ]);
  const at = now();

  // Search terms carry across tabs; the sort returns to each tab's default.
  const search = {
    ...(reference ? { reference } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
  const href = (params: Record<string, string>) => {
    const query = new URLSearchParams({ ...search, ...params }).toString();
    return query ? `/staff/orders?${query}` : "/staff/orders";
  };
  const current = {
    ...(state ? { state } : {}),
    ...(cancellationOnly ? { attention: "cancellation" } : {}),
    ...(sort !== defaultSort ? { sort } : {}),
  };
  const filtered = Boolean(reference || from || to);
  const clearQuery = new URLSearchParams(current).toString();
  const clearHref = clearQuery
    ? `/staff/orders?${clearQuery}`
    : "/staff/orders";
  const matching = cancellationOnly
    ? counts.cancellationRequests
    : state
      ? (counts.states[state] ?? 0)
      : counts.total;
  const tabs = [
    {
      key: "all",
      label: "All",
      count: counts.total,
      href: href({}),
      current: !state && !cancellationOnly,
    },
    ...STATES.map((s) => ({
      key: s,
      label: STATE_LABEL[s] ?? humanize(s),
      count: counts.states[s] ?? 0,
      href: href({ state: s }),
      current: state === s,
    })),
  ];
  const title = cancellationOnly
    ? "Orders with a cancellation request"
    : state
      ? `Orders: ${STATE_LABEL[state]}`
      : "Orders";

  const waiting = (o: QueueItem) => {
    if (!WAITING_STATES.has(o.state) || !o.paidAt) return null;
    const minutes = minutesBetween(new Date(o.paidAt), at);
    return {
      label: formatAge(minutes),
      late: o.state === "PAID" && minutes >= WAITING_FLAG_MINUTES,
    };
  };

  return (
    <div className={styles.stack}>
      <div className={styles.queueHeader}>
        <h1 className="page-title">{title}</h1>
        <p className="label-text muted" aria-live="polite">
          {`${matching} ${matching === 1 ? "order" : "orders"}${filtered ? " match your search" : ""} · ${sort === "oldest" ? "oldest first" : "newest first"}`}
        </p>
      </div>

      <nav aria-label="Order status" className={styles.statusTabs}>
        <ul>
          {tabs.map((t) => (
            <li key={t.key}>
              <Link href={t.href} aria-current={t.current ? "page" : undefined}>
                {t.label}
                <span className={styles.tabCount}>{t.count}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      {counts.cancellationRequests > 0 || cancellationOnly ? (
        <p className={styles.row}>
          {cancellationOnly ? (
            <Link href={href({})}>Show all orders</Link>
          ) : (
            <Link
              href={href({ attention: "cancellation" })}
              className={styles.attentionLink}
            >
              {counts.cancellationRequests === 1
                ? "1 cancellation request to decide"
                : `${counts.cancellationRequests} cancellation requests to decide`}
            </Link>
          )}
        </p>
      ) : null}

      <form
        className={styles.filterBar}
        action="/staff/orders"
        role="search"
        aria-label="Search orders"
      >
        {state ? <input type="hidden" name="state" value={state} /> : null}
        {cancellationOnly ? (
          <input type="hidden" name="attention" value="cancellation" />
        ) : null}
        <div className={styles.filterField}>
          <label htmlFor="order-ref" className="label-text">
            Reference
          </label>
          <input
            id="order-ref"
            name="reference"
            defaultValue={reference}
            placeholder="BB-"
            autoComplete="off"
            spellCheck={false}
            className={`${styles.filterInput} ${styles.filterInputNarrow}`}
          />
        </div>
        <div className={styles.filterField}>
          <label htmlFor="order-from" className="label-text">
            Placed from
          </label>
          <input
            id="order-from"
            name="from"
            type="date"
            defaultValue={from}
            max={to}
            className={styles.filterInput}
          />
        </div>
        <div className={styles.filterField}>
          <label htmlFor="order-to" className="label-text">
            Placed to
          </label>
          <input
            id="order-to"
            name="to"
            type="date"
            defaultValue={to}
            min={from}
            className={styles.filterInput}
          />
        </div>
        <div className={styles.filterField}>
          <label htmlFor="order-sort" className="label-text">
            Sort
          </label>
          <select
            id="order-sort"
            name="sort"
            defaultValue={sort}
            className={styles.selectCompact}
          >
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
          </select>
        </div>
        <div className={styles.filterActions}>
          <button type="submit" className={styles.filterButton}>
            Search
          </button>
          {filtered ? <Link href={clearHref}>Clear search</Link> : null}
        </div>
      </form>

      <ul className={styles.mobileOrderList} aria-label="Order cards">
        {page.items.length === 0 ? (
          <li>{emptyText(filtered, cursor !== null)}</li>
        ) : (
          page.items.map((o) => {
            const flags = orderFlags(o);
            const wait = waiting(o);
            return (
              <li key={o.id}>
                <Link href={`/staff/orders/${o.id}`}>
                  <strong>{o.reference}</strong>
                </Link>
                <p className="label-text muted">
                  {formatKigaliDateTime(o.createdAt)}
                </p>
                <dl>
                  <dt>Order</dt>
                  <dd>{STATE_LABEL[o.state] ?? o.state}</dd>
                  <dt>Payment</dt>
                  <dd>{humanize(o.paymentState)}</dd>
                  <dt>Delivery</dt>
                  <dd>{o.deliveryState ? humanize(o.deliveryState) : "—"}</dd>
                  {wait ? (
                    <>
                      <dt>Paid</dt>
                      <dd>{wait.label} ago</dd>
                    </>
                  ) : null}
                  <dt>Items</dt>
                  <dd>{o.itemCount}</dd>
                  <dt>Total</dt>
                  <dd>
                    <strong>{formatRwf(o.totalRwf)}</strong>
                  </dd>
                </dl>
                {flags.length || wait?.late ? (
                  <p className={styles.row}>
                    {wait?.late ? (
                      <span className={`${styles.status} ${styles.statusWarn}`}>
                        Waiting {wait.label}
                      </span>
                    ) : null}
                    {flags.map((f) => (
                      <span
                        key={f}
                        className={`${styles.status} ${styles.statusWarn}`}
                      >
                        {f}
                      </span>
                    ))}
                  </p>
                ) : null}
              </li>
            );
          })
        )}
      </ul>
      <div
        className={styles.tableRegion + " " + styles.orderTable}
        role="region"
        aria-label="Orders"
        tabIndex={0}
      >
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Reference</th>
              <th scope="col">Placed</th>
              <th scope="col">Order</th>
              <th scope="col">Payment</th>
              <th scope="col">Delivery</th>
              <th scope="col">Since payment</th>
              <th scope="col" className={styles.num}>
                Items
              </th>
              <th scope="col" className={styles.num}>
                Total
              </th>
              <th scope="col">Attention</th>
            </tr>
          </thead>
          <tbody>
            {page.items.length === 0 ? (
              <tr>
                <td colSpan={9}>{emptyText(filtered, cursor !== null)}</td>
              </tr>
            ) : (
              page.items.map((o) => {
                const flags = orderFlags(o);
                const wait = waiting(o);
                return (
                  <tr key={o.id}>
                    <td>
                      <Link href={`/staff/orders/${o.id}`}>
                        <code>{o.reference}</code>
                      </Link>
                    </td>
                    <td>{formatKigaliDateTime(o.createdAt)}</td>
                    <td>{STATE_LABEL[o.state] ?? o.state}</td>
                    <td>{humanize(o.paymentState)}</td>
                    <td>{o.deliveryState ? humanize(o.deliveryState) : "—"}</td>
                    <td className="tabular">
                      {wait ? (
                        wait.late ? (
                          <span
                            className={`${styles.status} ${styles.statusWarn}`}
                          >
                            {wait.label}
                          </span>
                        ) : (
                          wait.label
                        )
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className={styles.num}>{o.itemCount}</td>
                    <td className={styles.num}>{formatRwf(o.totalRwf)}</td>
                    <td>
                      {flags.map((f) => (
                        <span
                          key={f}
                          className={`${styles.status} ${styles.statusWarn} u-mr-4px`}
                        >
                          {f}
                        </span>
                      ))}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {page.nextCursor || cursor ? (
        <nav aria-label="Order pages" className={styles.row}>
          {cursor ? <Link href={href(current)}>First page</Link> : null}
          {page.nextCursor ? (
            <Link href={href({ ...current, cursor: page.nextCursor })}>
              Next page
            </Link>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}

function emptyText(filtered: boolean, laterPage: boolean) {
  if (laterPage) return "No more orders on this page.";
  return filtered ? "No orders match your search." : "No orders match.";
}

function orderFlags(o: QueueItem) {
  return [
    o.isDemo ? "Demo" : null,
    o.cancellationRequested ? "Cancellation requested" : null,
    o.attentionFlag ? `Payment ${humanize(o.attentionFlag)}` : null,
    o.holdReason ? `Hold: ${humanize(o.holdReason)}` : null,
    o.smsProblem ? "Message problem" : null,
  ].filter((flag): flag is string => flag !== null);
}
