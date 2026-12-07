"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { ApiError } from "@/lib/api-client";
import { messages } from "@/messages";
import { useCart } from "./CartProvider";

/**
 * DR-099: the items Buy Now set aside. They return on their own after the order is
 * paid; the shopper can also move them back at any time the cart can change.
 */
export function SavedForLater() {
  const { cart, restoreSaved, announce } = useCart();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saved = cart?.savedForLater;
  if (!cart || !saved) return null;

  const items = `${saved.itemCount} ${saved.itemCount === 1 ? "item" : "items"}`;

  async function moveBack() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await restoreSaved();
      announce(`${items} moved back to your cart`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : messages.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Notice
      tone="info"
      title={`${items} saved for later`}
      actions={
        cart.paymentPending ? undefined : (
          <Button
            variant="secondary"
            busy={busy}
            busyLabel="Moving items…"
            onClick={() => void moveBack()}
          >
            Move back to cart
          </Button>
        )
      }
    >
      <p>
        You used Buy Now, so we kept the rest of your cart aside. It comes back
        to your cart once this order is paid.
      </p>
      {error ? (
        <p role="alert" className="u-danger">
          {error}
        </p>
      ) : null}
    </Notice>
  );
}
