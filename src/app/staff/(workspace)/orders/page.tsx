import { staffPaymentReadiness } from "@/modules/payments/staff-request";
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
import { receiptBudget } from "@/modules/refunds/refunds";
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
import orders from "./orders.module.css";
import { BulkOrders } from "./BulkOrders";
import {
  BulkSelectionProvider,
  SelectAllOrders,
  SelectOrder,
} from "./BulkSelection";
import { allowedBulkActions } from "@/modules/orders/bulk-actions";
import { NewStaffOrder } from "./NewStaffOrder";
import { db } from "@/server/db";
import { can } from "@/modules/staff/capabilities";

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
  const archived = sp.archived === "1";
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
    archived,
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
  const options = can(access.staff.role, "orders.payment")
    ? await db().variant.findMany({
        where: { isActive: true, product: { publishState: "PUBLISHED" } },
        include: { product: { select: { title: true } } },
        orderBy: { sku: "asc" },
      })
    : [];
  const at = now();
  // Same readiness the order page uses: the total is the current cart plus the current quote.
  const paymentDetails = new Map(
    can(access.staff.role, "orders.payment") && !archived
      ? (
          await Promise.all(
            page.items
              .filter((item) => item.state === "AWAITING_PAYMENT")
              .map(
                async (item) =>
                  [item.id, await staffPaymentReadiness(item.id)] as const,
              ),
          )
        ).flatMap(([id, r]) =>
          r.kind === "READY"
            ? [
                [
                  id,
                  {
                    expectedRevision: r.expectedRevision,
                    quoteId: r.quoteId,
                    totalRwf: r.totalRwf,
                  },
                ] as const,
              ]
            : [],
        )
      : [],
  );
  const refundReceipts =
    can(access.staff.role, "refunds.request") && !archived
      ? await db().paymentReceipt.findMany({
          where: { orderId: { in: page.items.map((item) => item.id) } },
          select: { id: true, orderId: true, verifiedAt: true },
          orderBy: { verifiedAt: "desc" },
        })
      : [];
  const refundDetails = await Promise.all(
    refundReceipts.map(async (receipt) => {
      const budget = await receiptBudget(db(), receipt.id);
      return {
        ...receipt,
        remaining: budget.remaining,
        collected: budget.collected,
      };
    }),
  );
  const financeRefunds =
    (can(access.staff.role, "refunds.approve") ||
      can(access.staff.role, "payments.reconcile")) &&
    !archived
      ? await db().refund.findMany({
          where: {
            refundCase: { orderId: { in: page.items.map((item) => item.id) } },
          },
          select: {
            id: true,
            version: true,
            amountRwf: true,
            receiptId: true,
            state: true,
            verificationFlag: true,
            reason: true,
            refundCase: { select: { orderId: true } },
          },
        })
      : [];
  const financeAttempts =
    can(access.staff.role, "payments.reconcile") && !archived
      ? await db().paymentAttempt.findMany({
          where: { orderId: { in: page.items.map((item) => item.id) } },
          select: {
            id: true,
            orderId: true,
            state: true,
            verificationFlag: true,
            createdAt: true,
          },
        })
      : [];

  // Search terms carry across tabs; the sort returns to each tab's default.
  const search = {
    ...(archived ? { archived: "1" } : {}),
    ...(reference ? { reference } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  };
  const href = (params: Record<string, string>) => {
    const query = new URLSearchParams({ ...search, ...params }).toString();
    return query ? `/staff/orders?${query}` : "/staff/orders";
  };
  const current = {
    ...(archived ? { archived: "1" } : {}),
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

  const bulkPermissions = {
    fulfillment: can(access.staff.role, "fulfillment.write"),
    cancel: can(access.staff.role, "orders.cancel"),
    delivery: can(access.staff.role, "delivery.override"),
    delete: can(access.staff.role, "orders.delete"),
    payment: can(access.staff.role, "orders.payment"),
    access: can(access.staff.role, "access.reissue"),
    refund: can(access.staff.role, "refunds.request"),
    approve: can(access.staff.role, "refunds.approve"),
    reconcile: can(access.staff.role, "payments.reconcile"),
  };
  const bulk =
    page.items.length > 0 &&
    allowedBulkActions(bulkPermissions, archived).length > 0;

  const waiting = (o: QueueItem) => {
    if (!WAITING_STATES.has(o.state) || !o.paidAt) return null;
    const minutes = minutesBetween(new Date(o.paidAt), at);
    return {
      label: formatAge(minutes),
      late: o.state === "PAID" && minutes >= WAITING_FLAG_MINUTES,
    };
  };

  return (
    <div className={`${styles.stack} ${orders.page}`}>
      <div className={styles.queueHeader}>
        <div>
          <h1 className="page-title">{title}</h1>
          <p className={orders.intro}>
            Track orders from payment through delivery.
          </p>
        </div>
        <p className="label-text muted" aria-live="polite">
          {`${matching} ${matching === 1 ? "order" : "orders"}${filtered ? " match your search" : ""} · ${sort === "oldest" ? "oldest first" : "newest first"}`}
        </p>
      </div>

      <p>
        <Link href={archived ? "/staff/orders" : "/staff/orders?archived=1"}>
          {archived ? "Back to orders" : "View removed orders"}
        </Link>
      </p>
      <nav
        aria-label="Order status"
        className={`${styles.statusTabs} ${orders.tabs}`}
      >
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
        className={`${styles.filterBar} ${orders.filters}`}
        action="/staff/orders"
        role="search"
        aria-label="Search orders"
      >
        {archived ? <input type="hidden" name="archived" value="1" /> : null}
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

      {!archived && options.length ? (
        <NewStaffOrder
          options={options.map((v) => ({
            id: v.id,
            label: `${v.product.title} · ${v.sku}`,
          }))}
        />
      ) : null}
      <BulkSelectionProvider
        key={archived ? "removed" : "active"}
        archived={archived}
        permissions={bulkPermissions}
        items={page.items.map(
          ({ id, reference, version, state, deliveryState }) => ({
            id,
            reference,
            version,
            state,
            deliveryState,
            payment: paymentDetails.get(id) ?? null,
            receipts: refundDetails
              .filter(
                (receipt) => receipt.orderId === id && receipt.remaining > 0,
              )
              .map((receipt) => ({
                id: receipt.id,
                remaining: receipt.remaining,
                verifiedAt: receipt.verifiedAt.toISOString(),
              })),
            financeRefunds: financeRefunds
              .filter((r) => r.refundCase.orderId === id)
              .map((r) => ({
                id: r.id,
                version: r.version,
                amount: Number(r.amountRwf),
                state: r.state,
                flag: r.verificationFlag,
                reason: r.reason,
                collected:
                  refundDetails.find((receipt) => receipt.id === r.receiptId)
                    ?.collected ?? null,
                remaining:
                  refundDetails.find((receipt) => receipt.id === r.receiptId)
                    ?.remaining ?? null,
                waiting: financeRefunds.filter(
                  (other) =>
                    other.receiptId === r.receiptId &&
                    other.state === "REQUESTED",
                ).length,
                paymentFlagged: financeRefunds.some(
                  (other) =>
                    other.receiptId === r.receiptId &&
                    ["NEEDS_REVIEW", "MISMATCH"].includes(
                      other.verificationFlag ?? "",
                    ),
                ),
              })),
            financeAttempts: financeAttempts
              .filter((a) => a.orderId === id)
              .map((a) => ({
                id: a.id,
                state: a.state,
                flag: a.verificationFlag,
                createdAt: a.createdAt.toISOString(),
              })),
          }),
        )}
      >
        {bulk ? <BulkOrders /> : null}

        <div className={orders.listHeading}>
          <div>
            <h2>{archived ? "Removed orders" : "Order queue"}</h2>
            <p>Open a reference to view and manage an order.</p>
          </div>
          <span>
            {matching} {matching === 1 ? "order" : "orders"}
          </span>
        </div>
        <ul
          className={`${styles.mobileOrderList} ${orders.mobileList}`}
          aria-label="Order cards"
        >
          {page.items.length === 0 ? (
            <li>{emptyText(filtered, cursor !== null)}</li>
          ) : (
            page.items.map((o) => {
              const flags = orderFlags(o);
              const wait = waiting(o);
              return (
                <li key={o.id}>
                  <div className={orders.cardTitle}>
                    {bulk ? (
                      <SelectOrder id={o.id} reference={o.reference} />
                    ) : null}
                    <Link href={`/staff/orders/${o.id}`}>
                      <strong>{o.reference}</strong>
                    </Link>
                  </div>
                  <p className="label-text muted">
                    {formatKigaliDateTime(o.createdAt)}
                  </p>
                  <dl>
                    <dt>Order</dt>
                    <dd>
                      <span
                        className={`${orders.state} ${orders[o.state] ?? ""}`}
                      >
                        {STATE_LABEL[o.state] ?? o.state}
                      </span>
                    </dd>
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
                        <span
                          className={`${styles.status} ${styles.statusWarn}`}
                        >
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
          className={`${styles.tableRegion} ${styles.orderTable} ${orders.tableRegion}`}
          role="region"
          aria-label="Orders"
          tabIndex={0}
        >
          <table className={styles.table}>
            <thead>
              <tr>
                {bulk ? (
                  <th scope="col" className={orders.selectCell}>
                    <SelectAllOrders />
                  </th>
                ) : null}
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
                  <td colSpan={bulk ? 10 : 9}>
                    {emptyText(filtered, cursor !== null)}
                  </td>
                </tr>
              ) : (
                page.items.map((o) => {
                  const flags = orderFlags(o);
                  const wait = waiting(o);
                  return (
                    <tr key={o.id}>
                      {bulk ? (
                        <td className={orders.selectCell}>
                          <SelectOrder id={o.id} reference={o.reference} />
                        </td>
                      ) : null}
                      <td>
                        <Link href={`/staff/orders/${o.id}`}>
                          <span className={orders.reference}>
                            {o.reference}
                          </span>
                        </Link>
                      </td>
                      <td>{formatKigaliDateTime(o.createdAt)}</td>
                      <td>
                        <span
                          className={`${orders.state} ${orders[o.state] ?? ""}`}
                        >
                          {STATE_LABEL[o.state] ?? o.state}
                        </span>
                      </td>
                      <td>{humanize(o.paymentState)}</td>
                      <td>
                        {o.deliveryState ? humanize(o.deliveryState) : "—"}
                      </td>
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
      </BulkSelectionProvider>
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
  return filtered
    ? "No orders match your search. Try changing or clearing your filters."
    : "No orders in this queue yet.";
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
