"use client";

import { useState } from "react";
import { useCart } from "@/components/cart/CartProvider";
import { ApiError } from "@/lib/api-client";
import type { Cart } from "@/lib/types";

/** Adds variants to the real server cart one after another (bundles, gift boxes, the box
 * builder and "add the full look" add several products). Each product goes in at its own
 * price: the live offer price when it is on offer (DR-073), otherwise the regular price. The
 * cart then takes a bundle's saving off every complete set it holds (DR-075). */
export function useCartAdd() {
  const { cart, setLine, announce } = useCart();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const qtyIn = (current: Cart | null, variantId: string) =>
    current?.lines.find((l) => l.variantId === variantId)?.quantity ?? 0;

  async function add(variantIds: string[], label: string): Promise<boolean> {
    setBusy(true);
    setError(null);
    let current = cart;
    try {
      for (const id of variantIds) {
        current = await setLine(id, qtyIn(current, id) + 1);
      }
      announce(`Added to cart: ${label}`);
      return true;
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "This could not be added. Try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function set(variantId: string, quantity: number, label: string) {
    setBusy(true);
    setError(null);
    try {
      await setLine(variantId, quantity);
      if (quantity > 0) announce(`Cart updated: ${label}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "The cart could not be updated. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return {
    cart,
    busy,
    error,
    add,
    set,
    qty: (variantId: string) => qtyIn(cart, variantId),
  };
}
