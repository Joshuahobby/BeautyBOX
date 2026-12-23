"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { api } from "@/lib/api-client";
import type { VendorOrderPage } from "@/modules/orders/vendor-views";
import { VENDOR_EMPTY } from "./labels";
import { itemCountLabel, kigaliTime, ORDER_COPY as copy, ORDER_FILTERS, orderProblem, orderTimeLabel, type OrderFilterId } from "./order-labels";
import { OrderStatePill } from "./OrderStatePill";
import styles from "./Vendor.module.css";

type Busy = { kind: "filter"; id: OrderFilterId } | { kind: "refresh" } | { kind: "more" } | null;

/**
 * The shop's orders, newest first. The server sends the first page; the filters, Refresh and Load
 * more read GET /vendor/orders for the account this screen was opened for (409 ACCOUNT_CHANGED
 * otherwise). Times are fixed words from the last load: nothing here ticks.
 */
export function VendorOrdersList({ sellerId, initial, at }: { sellerId: string; initial: VendorOrderPage; at: string }) {
  const router = useRouter();
  const [filter, setFilter] = useState<OrderFilterId>("all");
  const [page, setPage] = useState(initial);
  const [loadedAt, setLoadedAt] = useState(at);
  const [busy, setBusy] = useState<Busy>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [stopped, setStopped] = useState(false);
  // Only the newest request may change the list: a slow answer to an older tap is dropped.
  const latest = useRef(0);
  const list = useRef<HTMLUListElement>(null);

  async function load(next: OrderFilterId, why: NonNullable<Busy>) {
    if (stopped) return;
    const request = ++latest.current;
    const more = why.kind === "more";
    const params = new URLSearchParams({ expectedSellerId: sellerId });
    const state = ORDER_FILTERS.find((item) => item.id === next)!.state;
    if (state) params.set("state", state);
    if (more && page.nextCursor) params.set("cursor", page.nextCursor);
    setBusy(why);
    setProblem(null);
    try {
      const answer = await api<VendorOrderPage>(`/vendor/orders?${params.toString()}`);
      if (request !== latest.current) return;
      const known = new Set(page.items.map((order) => order.vendorOrderId));
      setPage(more ? { items: [...page.items, ...answer.items.filter((order) => !known.has(order.vendorOrderId))], nextCursor: answer.nextCursor } : answer);
      setFilter(next);
      setLoadedAt(new Date().toISOString());
      // The Orders tab's waiting count comes from the server frame: bring it up to date too.
      if (!more) router.refresh();
      // Load more takes its own button away when the list ends: the cursor goes to the first order it added.
      else requestAnimationFrame(() => list.current?.querySelectorAll("a")[known.size]?.focus());
    } catch (error) {
      if (request !== latest.current) return;
      const refused = orderProblem(error);
      setProblem(refused.message);
      setStopped(refused.stopped);
    } finally {
      if (request === latest.current) setBusy(null);
    }
  }

  const everEmpty = filter === "all" && page.items.length === 0;
  return (
    <div className={styles.stack}>
      <div className={styles.titleRow}>
        <h1 className="page-title">{copy.title}</h1>
        <Button variant="secondary" disabled={stopped} busy={busy?.kind === "refresh"} busyLabel={copy.refreshing} onClick={() => void load(filter, { kind: "refresh" })}>
          <RefreshCw size={18} aria-hidden="true" /> {copy.refresh}
        </Button>
      </div>

      <div className={styles.filterBar} role="group" aria-label={copy.filterLabel}>
        {ORDER_FILTERS.map((item) => (
          <Button key={item.id} className={styles.filterButton} variant={filter === item.id ? "primary" : "secondary"} aria-pressed={filter === item.id}
            disabled={stopped} busy={busy?.kind === "filter" && busy.id === item.id} onClick={() => void load(item.id, { kind: "filter", id: item.id })}>
            {item.label}
          </Button>
        ))}
      </div>

      {problem ? (
        <Notice tone="danger" title={stopped ? copy.stoppedTitle : problem} role="alert"
          actions={stopped ? <Button variant="secondary" onClick={() => window.location.reload()}>{copy.reload}</Button> : undefined}>
          {stopped ? <p>{problem}</p> : null}
        </Notice>
      ) : null}

      <p role="status" className={`label-text tabular ${styles.lead}`}>
        {busy?.kind === "filter" ? copy.loading : copy.showing(page.items.length, kigaliTime(loadedAt))}
      </p>

      {everEmpty ? (
        <section className={styles.fieldset} aria-labelledby="orders-empty-title">
          <h2 id="orders-empty-title" className="section-title">{VENDOR_EMPTY.orders.title}</h2>
          <p>{VENDOR_EMPTY.orders.body}</p>
        </section>
      ) : page.items.length === 0 ? (
        <p className={styles.fieldset}>{copy.noneForFilter}</p>
      ) : (
        <ul ref={list} className={styles.orderList} aria-label={copy.listLabel}>
          {page.items.map((order) => (
            <li key={order.vendorOrderId} className={styles.orderCard}>
              <div className={styles.orderHead}>
                <Link href={`/vendor/orders/${order.vendorOrderId}`} className={`${styles.productLink} tabular`}>
                  {copy.orderName(order.reference)}
                </Link>
                <OrderStatePill state={order.state} />
              </div>
              <p className={`label-text tabular ${styles.lead}`}>
                {itemCountLabel(order.lineCount)} · {orderTimeLabel(order, loadedAt)}
              </p>
              <dl className={styles.amounts}>
                <div>
                  <dt>{copy.itemsTotal}</dt>
                  <dd><Money amount={order.subtotalRwf} /></dd>
                </div>
                {order.vendorNetRwf !== null ? (
                  <div>
                    <dt>{copy.youKeep}</dt>
                    <dd><Money amount={order.vendorNetRwf} className="u-w-700" /></dd>
                  </div>
                ) : null}
              </dl>
            </li>
          ))}
        </ul>
      )}

      {page.nextCursor ? (
        <div>
          <Button variant="secondary" disabled={stopped} busy={busy?.kind === "more"} busyLabel={copy.loadingMore} onClick={() => void load(filter, { kind: "more" })}>
            {copy.loadMore}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
