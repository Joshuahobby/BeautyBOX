"use client";

import { useState } from "react";
import { useCart } from "@/components/cart/CartProvider";
import { ApiError } from "@/lib/api-client";
import {
  emitBagDrop,
  type BagDropItem,
  type BagDropPayload,
} from "@/lib/bag-drop";
import type { Cart } from "@/lib/types";

export function computeAddedDelta(previousQty: number, nextQty: number): number {
  const delta = nextQty - previousQty;
  return delta > 0 ? delta : 0;
}

/** Filter multi-item drop entries so only items with an available variant drop into the bag. */
export function filterAvailableDropItems<T>(
  entries: readonly T[],
  resolveVariantId: (entry: T) => string | null | undefined,
  toDropItem: (entry: T, index: number) => BagDropItem,
): BagDropItem[] {
  const out: BagDropItem[] = [];
  entries.forEach((entry, index) => {
    if (resolveVariantId(entry)) {
      out.push(toDropItem(entry, index));
    }
  });
  return out;
}

export async function runGroupedCartAdd(params: {
  cart: Cart | null;
  variantIds: string[];
  setLine: (variantId: string, quantity: number) => Promise<Cart>;
  dropItems?: BagDropItem[];
  emit?: (payload: BagDropPayload) => void;
}): Promise<boolean> {
  const { cart, variantIds, setLine, dropItems, emit = emitBagDrop } = params;
  const qtyIn = (current: Cart | null, variantId: string) =>
    current?.lines.find((l) => l.variantId === variantId)?.quantity ?? 0;

  let current = cart;
  for (const id of variantIds) {
    current = await setLine(id, qtyIn(current, id) + 1);
  }
  if (dropItems && dropItems.length > 0 && variantIds.length > 0) {
    emit({ items: dropItems, addedCount: variantIds.length });
  }
  return true;
}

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

  async function add(
    variantIds: string[],
    label: string,
    dropItems?: BagDropItem[],
  ): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      await runGroupedCartAdd({
        cart,
        variantIds,
        setLine,
        dropItems,
      });
      announce(`Added to cart: ${label}`);
      return true;
    } catch (e) {
      setError(
        e instanceof ApiError
          ? e.message
          : "This could not be added. Try again.",
      );
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function set(
    variantId: string,
    quantity: number,
    label: string,
    dropItem?: BagDropItem,
  ) {
    setBusy(true);
    setError(null);
    const previousQty = qtyIn(cart, variantId);
    try {
      await setLine(variantId, quantity);
      const delta = computeAddedDelta(previousQty, quantity);
      if (delta > 0 && dropItem) {
        emitBagDrop({ items: [dropItem], addedCount: delta });
      }
      if (quantity > 0) announce(`Cart updated: ${label}`);
    } catch (e) {
      setError(
        e instanceof ApiError
          ? e.message
          : "The cart could not be updated. Try again.",
      );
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
