"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import type { VendorNewShop } from "@/modules/vendors/new-shop";
import { NEW_SHOP_COPY as copy } from "./labels";
import styles from "./Vendor.module.css";

// The owner of a closed shop applies for a new shop with the same account (DR-223). One tap and one question, as
// pausing a shop asks (ShopStatusPanel); what stands in the way is said in place of the button, as closing a shop
// says it (CloseShopForm). The server checks every rule again.
export function NewShopPanel({ state }: { state: VendorNewShop }) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per intent, so a retry after a dropped connection opens one application, never two.
  const retry = useRef<{ intent: string; key: string } | null>(null);

  async function start() {
    setBusy(true);
    setError(null);
    const body = { closedSellerId: state.closedSellerId };
    const intent = JSON.stringify(body);
    if (retry.current?.intent !== intent) retry.current = { intent, key: newIdempotencyKey() };
    try {
      await api("/vendor/new-shop", { method: "POST", idempotencyKey: retry.current.key, body });
      retry.current = null;
      // The account now opens the new application. The button stays busy until that page has replaced this one.
      router.replace("/sell");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : copy.failed);
      setBusy(false);
    }
  }

  return (
    <section className={styles.fieldset} aria-labelledby="new-shop-title">
      <h2 id="new-shop-title" className="section-title">{copy.title}</h2>
      {error ? <Notice tone="danger" title={error} role="alert" /> : null}
      {state.blockers.length > 0 ? (
        <Notice tone="warning" title={copy.blockedTitle} role="status">
          <p>{copy.blockedBody}</p>
          <ul>{state.blockers.map((blocker) => <li key={blocker.code}>{blocker.message}</li>)}</ul>
        </Notice>
      ) : asking ? (
        <Notice tone="warning" title={copy.confirmTitle}>
          <p>{copy.confirmBody}</p>
          <div className={styles.actions}>
            <Button onClick={() => void start()} busy={busy} busyLabel={copy.confirming}>{copy.confirm}</Button>
            <Button variant="quiet" onClick={() => setAsking(false)} disabled={busy}>{copy.cancel}</Button>
          </div>
        </Notice>
      ) : (
        <>
          <p>{copy.lead}</p>
          <p>{copy.keeps}</p>
          <div>
            <Button variant="secondary" onClick={() => setAsking(true)}>{copy.apply}</Button>
          </div>
        </>
      )}
    </section>
  );
}
