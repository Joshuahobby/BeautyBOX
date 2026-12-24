"use client";

import Link from "next/link";
import { useState } from "react";
import { AccountError } from "@/components/account/AccountError";
import { ClaimByCode, SaveOrderButton } from "@/components/account/ClaimOrder";
import { focusSoon } from "@/components/account/CodeField";
import { Outcome } from "@/components/account/Outcome";
import styles from "@/components/account/Account.module.css";
import { ProgressPill } from "@/components/shop/ShopBits";
import { orderStatusPill } from "@/components/shop/marketplace";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { api } from "@/lib/api-client";
import { signInHref } from "@/lib/shopper-account";
import { formatKigaliDateTime } from "@/messages";
import type { OrderSummary } from "@/modules/customers/orders";

type Page = { items: OrderSummary[]; nextCursor: string | null; onThisBrowser: OrderSummary[] };

function OrderRow({ order, action }: { order: OrderSummary; action?: React.ReactNode }) {
  return (
    <li className={styles.item}>
      <div className={styles.itemMain}>
        <h3 className={styles.itemTitle}>
          <Link id={`order-${order.id}`} href={`/orders/${order.id}`} className="tabular">
            {order.reference}
          </Link>
          <ProgressPill status={orderStatusPill(order)} />
        </h3>
        <p>{order.itemTitles.join(", ") + (order.moreItems > 0 ? ` and ${order.moreItems} more` : "")}</p>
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
  const [done, setDone] = useState<{ text: string; at: number } | null>(null);

  async function loadMore() {
    setBusy(true);
    setError(null);
    try {
      const page = await api<Page>(`/account/orders?cursor=${cursor}`);
      const more = page.items.filter((order) => !saved.some((known) => known.id === order.id));
      setSaved([...saved, ...more]);
      setCursor(page.nextCursor);
      setStatus(more.length === 1 ? "1 more order loaded." : `${more.length} more orders loaded.`);
      // On to the first new order: the button may be gone.
      focusSoon(more[0] ? `order-${more[0].id}` : "saved-orders");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  /** The newest saved order comes first, so reading the first page again shows it. */
  async function readAgain(message: string) {
    setDone((before) => ({ text: message, at: (before?.at ?? 0) + 1 }));
    setStatus("");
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
      {done ? (
        <Outcome key={done.at}>
          <Notice tone="success" title={done.text} role="status" />
        </Outcome>
      ) : null}
      {signedIn ? (
        <section className={styles.section} aria-labelledby="saved-orders">
          <h2 id="saved-orders" tabIndex={-1} className={styles.heading}>
            Saved to your account
          </h2>
          {saved.length === 0 ? (
            <p className={styles.lead}>
              No orders yet. An order that you pay for while signed in is saved here automatically.
            </p>
          ) : (
            <ul className={styles.list}>
              {saved.map((order) => (
                <OrderRow key={order.id} order={order} />
              ))}
            </ul>
          )}
          <p role="status" className={status ? "label-text" : "visually-hidden"}>
            {status}
          </p>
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
            On this device
          </h2>
          {local.length === 0 ? (
            <p className={styles.lead}>No orders to show here. If you saved an order to an account, sign in to see it.</p>
          ) : (
            <>
              <p className={styles.lead}>
                {signedIn
                  ? "You can open these orders on this device. Save them to your account to find them on any device."
                  : "You can open these orders on this device. Sign in to keep them in an account."}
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
                          onSaved={() => readAgain(`Order ${order.reference} is saved to your account.`)}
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
          <ClaimByCode known={saved.map((order) => order.id)} onSaved={() => void readAgain("The order is saved to your account.")} />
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
