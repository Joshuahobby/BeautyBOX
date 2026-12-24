"use client";

import Link from "next/link";
import { useState } from "react";
import { AccountError } from "@/components/account/AccountError";
import { ClaimByCode, SaveOrderButton } from "@/components/account/ClaimOrder";
import styles from "@/components/account/Account.module.css";
import { ProgressPill } from "@/components/shop/ShopBits";
import type { StatusPill } from "@/components/shop/marketplace";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { api } from "@/lib/api-client";
import { signInHref } from "@/lib/shopper-account";
import { formatKigaliDateTime } from "@/messages";
import type { OrderSummary } from "@/modules/customers/orders";

type Page = { items: OrderSummary[]; nextCursor: string | null; onThisBrowser: OrderSummary[] };

// The words of the order page's badge, with an icon beside them.
const STATUS: Record<OrderSummary["state"], StatusPill> = {
  AWAITING_PAYMENT: { tone: "pending", icon: "clock", label: "Waiting for payment" },
  PAID: { tone: "delivered", icon: "check", label: "Order confirmed" },
  PREPARING: { tone: "packed", icon: "package", label: "Packed" },
  ON_HOLD: { tone: "pending", icon: "alert", label: "On hold" },
  DISPATCHED: { tone: "onWay", icon: "truck", label: "On the way" },
  DELIVERED: { tone: "delivered", icon: "check", label: "Delivered" },
  CANCELLED: { tone: "pending", icon: "x", label: "Cancelled" },
};

function OrderRow({ order, action }: { order: OrderSummary; action?: React.ReactNode }) {
  return (
    <li className={styles.item}>
      <div className={styles.itemMain}>
        <h3 className={styles.itemTitle}>
          <Link href={`/orders/${order.id}`} className="tabular">
            {order.reference}
          </Link>
          <ProgressPill status={STATUS[order.state]} />
        </h3>
        <p>{order.itemTitles.join(", ")}</p>
        <p className="tabular">
          {formatKigaliDateTime(order.createdAt)} · <Money amount={order.totalRwf} />
        </p>
      </div>
      {action ? <div className={styles.itemActions}>{action}</div> : null}
    </li>
  );
}

export function OrderHistory({
  signedIn,
  saved: firstPage,
  cursor: firstCursor,
  onThisBrowser,
}: {
  signedIn: boolean;
  saved: OrderSummary[];
  cursor: string | null;
  onThisBrowser: OrderSummary[];
}) {
  const [saved, setSaved] = useState(firstPage);
  const [cursor, setCursor] = useState(firstCursor);
  const [local, setLocal] = useState(onThisBrowser);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [status, setStatus] = useState("");

  async function loadMore() {
    setBusy(true);
    setError(null);
    try {
      const page = await api<Page>(`/account/orders?cursor=${cursor}`);
      setSaved((now) => [...now, ...page.items.filter((order) => !now.some((known) => known.id === order.id))]);
      setCursor(page.nextCursor);
      setStatus(page.items.length === 1 ? "1 more order loaded." : `${page.items.length} more orders loaded.`);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  /** The newest saved order comes first, so reading the first page again shows it. */
  async function readAgain(message: string) {
    setStatus(message);
    try {
      const page = await api<Page>("/account/orders");
      setSaved(page.items);
      setCursor(page.nextCursor);
      setLocal(page.onThisBrowser);
    } catch (e) {
      setError(e);
    }
  }

  return (
    <div className={styles.stack}>
      <h1 className={styles.title}>Your orders</h1>
      {status ? <Notice tone="success" title={status} role="status" /> : null}
      {signedIn ? (
        <section className={styles.section} aria-labelledby="saved-orders">
          <h2 id="saved-orders" className={styles.heading}>
            Saved to your account
          </h2>
          {saved.length === 0 ? (
            <p className={styles.lead}>
              No orders yet. An order that you pay for while signed in is saved here by itself.
            </p>
          ) : (
            <ul className={styles.list}>
              {saved.map((order) => (
                <OrderRow key={order.id} order={order} />
              ))}
            </ul>
          )}
          <AccountError error={error} next="/orders" />
          {cursor ? (
            <Button variant="secondary" full busy={busy} busyLabel="Loading orders" onClick={() => void loadMore()}>
              Load more
            </Button>
          ) : null}
        </section>
      ) : null}

      {!signedIn || local.length > 0 ? (
        <section className={styles.section} aria-labelledby="browser-orders">
          <h2 id="browser-orders" className={styles.heading}>
            From this browser
          </h2>
          {local.length === 0 ? (
            <p className={styles.lead}>No order was placed in this browser, or it is saved to an account.</p>
          ) : (
            <>
              <p className={styles.lead}>
                {signedIn
                  ? "These orders were placed on this device and are not saved to an account yet."
                  : "These orders were placed on this device. Sign in to keep them in an account."}
              </p>
              <ul className={styles.list}>
                {local.map((order) => (
                  <OrderRow
                    key={order.id}
                    order={order}
                    action={
                      signedIn ? (
                        <SaveOrderButton
                          order={order}
                          next="/orders"
                          onSaved={() => void readAgain(`Order ${order.reference} is saved to your account.`)}
                        />
                      ) : null
                    }
                  />
                ))}
              </ul>
            </>
          )}
        </section>
      ) : null}

      {signedIn ? (
        <section className={styles.section} aria-labelledby="older-order">
          <h2 id="older-order" className={styles.heading}>
            Add an order from another device
          </h2>
          <ClaimByCode onSaved={() => void readAgain("The order is saved to your account.")} />
        </section>
      ) : (
        <div className={styles.actions}>
          <ButtonLink href="/order-access">Find an order</ButtonLink>
          <ButtonLink href={signInHref("/orders")} reload variant="secondary">
            Sign in
          </ButtonLink>
        </div>
      )}
    </div>
  );
}
