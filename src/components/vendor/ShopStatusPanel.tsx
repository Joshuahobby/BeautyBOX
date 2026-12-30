"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import type { VendorShopStatus } from "@/modules/vendors/shop-status";
import styles from "./Vendor.module.css";

// The owner pauses the shop and opens it again (DR-214). One tap and one question: it hides the shop and moves
// no money, so no code is asked for. The server checks every rule again.

const copy = {
  title: "Shop status",
  openTitle: "Your shop is open",
  openBody: "Shoppers can see your shop and order from it.",
  pause: "Pause my shop",
  askTitle: "Pause your shop?",
  askBody: "Shoppers will not see your shop, and nobody can order from it. Orders that are already paid go on, so keep accepting them and handing them over. You can open your shop again whenever you like.",
  confirmPause: "Yes, pause my shop",
  keepOpen: "Keep my shop open",
  pausedTitle: "Your shop is paused",
  pausedBody: "Shoppers cannot see your shop or order from it. Orders that are already paid go on as usual.",
  open: "Open my shop again",
  working: "Please wait",
  failed: "Something went wrong. Please try again.",
} as const;

export function ShopStatusPanel({ sellerId, state }: { sellerId: string; state: VendorShopStatus }) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per intent, so a retry after a dropped connection cannot change the shop twice.
  const retry = useRef<{ intent: string; key: string } | null>(null);
  const paused = state.state === "PAUSED";

  async function change(next: "OPEN" | "PAUSED") {
    setBusy(true);
    setError(null);
    const body = { expectedSellerId: sellerId, expectedVersion: state.version, state: next };
    const intent = JSON.stringify(body);
    if (retry.current?.intent !== intent) retry.current = { intent, key: newIdempotencyKey() };
    try {
      await api("/vendor/shop-status", { method: "POST", idempotencyKey: retry.current.key, body });
      retry.current = null;
      setAsking(false);
      router.refresh();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : copy.failed);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.stack} aria-labelledby="shop-status-title">
      <h2 id="shop-status-title" className="section-title">{copy.title}</h2>
      {error ? <Notice tone="danger" title={error} role="alert" /> : null}
      {paused ? (
        <Notice tone="warning" title={copy.pausedTitle}>
          <p>{copy.pausedBody}</p>
          <Button onClick={() => void change("OPEN")} busy={busy} busyLabel={copy.working}>{copy.open}</Button>
        </Notice>
      ) : asking ? (
        <Notice tone="warning" title={copy.askTitle}>
          <p>{copy.askBody}</p>
          <div className={styles.actions}>
            <Button onClick={() => void change("PAUSED")} busy={busy} busyLabel={copy.working}>{copy.confirmPause}</Button>
            <Button variant="quiet" onClick={() => setAsking(false)} disabled={busy}>{copy.keepOpen}</Button>
          </div>
        </Notice>
      ) : (
        <>
          <p><strong>{copy.openTitle}.</strong> {copy.openBody}</p>
          <div>
            <Button variant="secondary" onClick={() => setAsking(true)}>{copy.pause}</Button>
          </div>
        </>
      )}
    </section>
  );
}
