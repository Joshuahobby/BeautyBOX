"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useCart } from "@/components/cart/CartProvider";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api, ApiError, ensureGuestSession } from "@/lib/api-client";
import type { Cart } from "@/lib/types";
import type { ReorderLine, ReorderResult } from "@/modules/cart/reorder";
import { formatRwf } from "@/modules/shared/money";
import { errorText } from "./CodeField";
import styles from "./Account.module.css";

// "Order again" (Phase 2 M4a, DR-201). The server adds what can still be bought to this browser's cart at
// today's price. What it added, changed and left out travels to the cart in memory only.

type Changes = Omit<ReorderResult, "cart">;
let result: Changes | null = null;

export function ReorderButton({ orderId }: { orderId: string }) {
  const router = useRouter();
  const { refresh, pending } = useCart();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reorder() {
    if (pending) {
      setError("Your cart has changes that are not saved yet. Open your cart, then try again.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await ensureGuestSession();
      const { version } = await api<Cart>("/cart");
      const { added, adjusted, skipped } = await api<ReorderResult>(`/orders/${orderId}/reorder`, {
        method: "POST",
        body: { expectedVersion: version },
      });
      result = { added, adjusted, skipped };
      await refresh();
      router.push("/cart");
    } catch (e) {
      setError(
        e instanceof ApiError && (e.code === "UNCERTAIN" || e.status === 0)
          ? "We could not confirm whether that worked. Check your cart before trying again."
          : errorText(e),
      );
      setBusy(false);
    }
  }

  return (
    <>
      <Button busy={busy} busyLabel="Adding to your cart" onClick={() => void reorder()}>
        Order again
      </Button>
      {error ? <Notice tone="danger" title={error} role="alert" /> : null}
    </>
  );
}

const nameOf = (line: ReorderLine) => [line.title, ...Object.values(line.attributes)].join(", ");

function whatChanged(line: ReorderLine): string {
  const parts: string[] = [];
  if (line.quantity === 0) parts.push("your cart already has all that is left");
  else if (line.quantity < line.orderedQuantity) parts.push(`${line.quantity} added, you ordered ${line.orderedQuantity}`);
  if (line.unitPriceRwf !== line.orderedUnitPriceRwf)
    parts.push(`now ${formatRwf(line.unitPriceRwf)} each, you paid ${formatRwf(line.orderedUnitPriceRwf)}`);
  if (line.bundleSavingRwf < line.orderedBundleSavingRwf)
    parts.push(
      line.bundleSavingRwf === 0
        ? `the bundle saving of ${formatRwf(line.orderedBundleSavingRwf)} has ended`
        : `the bundle saving is now ${formatRwf(line.bundleSavingRwf)}, it was ${formatRwf(line.orderedBundleSavingRwf)}`,
    );
  return parts.join("; ");
}

/** On the cart after "Order again": what is in the cart now, what is different and what is missing. */
export function ReorderBanner() {
  const [changes, setChanges] = useState<Changes | null>(() => result);
  useEffect(
    () => () => {
      result = null;
    },
    [],
  );
  if (!changes) return null;
  const { added, adjusted, skipped } = changes;
  const nothing = added.length === 0 && adjusted.every((line) => line.quantity === 0);
  return (
    <Notice
      tone={nothing || adjusted.length > 0 || skipped.length > 0 ? "warning" : "success"}
      role="status"
      title={
        nothing
          ? "Nothing was added. Your cart is unchanged."
          : adjusted.length > 0 || skipped.length > 0
            ? "We added what we could from your earlier order."
            : "Everything from your earlier order is in your cart."
      }
      actions={
        <Button
          variant="quiet"
          onClick={() => {
            result = null;
            setChanges(null);
          }}
        >
          Close this message
        </Button>
      }
    >
      {added.length > 0 ? (
        <>
          <p>Added:</p>
          <ul className={styles.changes}>
            {added.map((line) => (
              <li key={line.variantId}>
                {nameOf(line)} <span className="tabular">({line.quantity})</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {adjusted.length > 0 ? (
        <>
          <p>Changed:</p>
          <ul className={styles.changes}>
            {adjusted.map((line) => (
              <li key={line.variantId}>
                {nameOf(line)}: {whatChanged(line)}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {skipped.length > 0 ? (
        <>
          <p>Left out:</p>
          <ul className={styles.changes}>
            {skipped.map((item, index) => (
              <li key={index}>
                {item.title}: {item.reason === "SOLD_OUT" ? "sold out" : "no longer sold"}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </Notice>
  );
}
