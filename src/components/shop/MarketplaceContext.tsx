"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { useCart } from "@/components/cart/CartProvider";
import { SavedForLater } from "@/components/cart/SavedForLater";
import { ApiError } from "@/lib/api-client";
import { messages } from "@/messages";
import { countLabel } from "./marketplace";

// Whether the marketplace is open, for the shop pages' client components (M3b-2). The shop layout
// reads the setting once and passes it down; anything rendered outside the provider sees "off",
// so a component can never show marketplace wording by accident.
const MarketplaceContext = createContext(false);

export function MarketplaceProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  return <MarketplaceContext.Provider value={enabled}>{children}</MarketplaceContext.Provider>;
}

export function useMarketplaceOpen(): boolean {
  return useContext(MarketplaceContext);
}

/**
 * The items set aside in this session's saved cart, with "Move back to cart".
 *
 * With the marketplace off this is the Phase 1 notice unchanged (items are set aside only by Buy
 * Now, and it says so). With it open, items are also set aside by "Save shop for later", so the
 * wording names neither. `lead` is one sentence about what was just saved.
 */
export function SavedItems({ lead = null, onRestored }: { lead?: string | null; onRestored?: () => void }) {
  const open = useMarketplaceOpen();
  const { cart, restoreSaved, announce } = useCart();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) return <SavedForLater />;
  const saved = cart?.savedForLater;
  if (!cart || !saved) return null;

  const items = countLabel(saved.itemCount, "item", "items");

  async function moveBack() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await restoreSaved();
      onRestored?.();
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
          <Button variant="secondary" busy={busy} busyLabel="Moving items…" onClick={() => void moveBack()}>
            Move back to cart
          </Button>
        )
      }
    >
      <p>
        {lead ? `${lead} ` : ""}
        Saved items are not part of this order. Move them back whenever you like; they also return to your cart once this order is paid.
      </p>
      {error ? (
        <p role="alert" className="u-danger">
          {error}
        </p>
      ) : null}
    </Notice>
  );
}
