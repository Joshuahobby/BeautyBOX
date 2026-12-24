"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useCart } from "@/components/cart/CartProvider";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api, ensureGuestSession, isDefiniteRejection } from "@/lib/api-client";
import { createIntentKey } from "@/lib/intent-key";
import type { Cart } from "@/lib/types";
import type { ReorderLine, ReorderResult } from "@/modules/cart/reorder";
import { formatRwf } from "@/modules/shared/money";
import { errorText, focusSoon } from "./CodeField";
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
  const [intentKey] = useState(createIntentKey);
  // The cart as it was at the first press. Kept with the key until there is a definite answer, so that a
  // second press after a lost answer is the same request and never doubles the cart.
  const cartVersion = useRef<number | null>(null);

  async function reorder() {
    if (pending) {
      setError("Your cart has changes that are not saved yet. Open your cart, then try again.");
      return;
    }
    setBusy(true);
    setError(null);
    let sent = false;
    try {
      await ensureGuestSession();
      cartVersion.current ??= (await api<Cart>("/cart")).version;
      const body = { expectedVersion: cartVersion.current };
      sent = true;
      const { added, adjusted, skipped } = await api<ReorderResult>(`/orders/${orderId}/reorder`, {
        method: "POST",
        idempotencyKey: intentKey.keyFor(body),
        body,
      });
      intentKey.answered();
      cartVersion.current = null;
      result = { added, adjusted, skipped };
      await refresh();
      router.push("/cart");
    } catch (e) {
      const lost = sent && !isDefiniteRejection(e);
      if (!lost) {
        intentKey.answered(e);
        cartVersion.current = null;
      }
      setError(lost ? "We could not confirm whether that worked. Choose “Order again” once more: nothing is added twice." : errorText(e));
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="secondary" busy={busy} busyLabel="Adding to your cart" onClick={() => void reorder()}>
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
            focusSoon("cart-heading");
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
