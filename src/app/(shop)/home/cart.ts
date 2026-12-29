"use client";

import { useState } from "react";
import { useCart } from "@/components/cart/CartProvider";
import { ApiError } from "@/lib/api-client";
import type { BagDropItem } from "@/lib/bag-drop";
import { useMobile } from "@/components/pwa/context";
import type { Cart } from "@/lib/types";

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

function qtyIn(current: Cart | null, variantId: string) {
  return current?.lines.find((l) => l.variantId === variantId)?.quantity ?? 0;
}

// A group is several server writes. Remember its completed prefix separately for
// each selection. Undo or removing a completed line makes it eligible again.
export function remainingIndexes(
  ids: string[],
  completed: number[],
  cart: Cart | null,
) {
  return ids.flatMap((id, i) =>
    qtyIn(cart, id) >= (completed[i] ?? Infinity) ? [] : [i],
  );
}

export function useCartAdd() {
  const { cart, addToCart, setLine, removeLine, announce } = useCart();
  const { lang } = useMobile();
  const fr = lang === "fr";
  const [active, setActive] = useState<string | null>(null);
  const [progress, setProgress] = useState<Record<string, number[]>>({});
  const [error, setError] = useState<string | null>(null);
  const keyFor = (ids: string[]) => JSON.stringify(ids);
  function action(ids: string[], label: string) {
    const key = keyFor(ids);
    if (active === key) return fr ? "Ajout…" : "Adding…";
    const count = remainingIndexes(ids, progress[key] ?? [], cart).length;
    if (count < ids.length && count > 0)
      return fr
        ? "Réessayer les articles manquants (" + count + ")"
        : "Retry missing items (" + count + ")";
    return label;
  }

  async function add(
    variantIds: string[],
    label: string,
    dropItems: BagDropItem[],
    triggerEl: Element,
  ): Promise<boolean> {
    if (!variantIds.length) {
      setError(fr ? "Aucun article disponible." : "No items are available.");
      return false;
    }
    const key = keyFor(variantIds);
    const completed = [...(progress[key] ?? [])];
    const indexes = remainingIndexes(variantIds, completed, cart);
    setActive(key);
    setError(null);
    try {
      const result = await addToCart({
        triggerEl,
        lines: indexes.map((i) => ({
          variantId: variantIds[i]!,
          item: dropItems[i]!,
        })),
      });
      if (result.failed.length) {
        result.added.forEach((line, i) => {
          completed[indexes[i]!] = line.quantity;
        });
        setProgress((prev) => ({ ...prev, [key]: completed }));
        const missing = result.failed.map((l) => l.item.title).join(", ");
        const reason =
          result.error instanceof ApiError
            ? result.error.message
            : fr
              ? "Réessayez."
              : "Try again.";
        setError(
          completed.some(Boolean)
            ? (fr
                ? "Ajout partiel. Articles manquants : "
                : "Partly added. Missing: ") +
                label +
                " — " +
                missing +
                ". " +
                reason
            : reason,
        );
        return false;
      }
      setProgress((prev) => ({ ...prev, [key]: [] }));

      return true;
    } finally {
      setActive(null);
    }
  }

  async function set(variantId: string, quantity: number, label: string) {
    setActive("adjust");
    setError(null);
    try {
      if (quantity === 0) await removeLine(variantId);
      else await setLine(variantId, quantity);
      announce((fr ? "Panier mis à jour : " : "Cart updated: ") + label);
    } catch (e) {
      setError(
        e instanceof ApiError
          ? e.message
          : fr
            ? "Impossible de modifier le panier."
            : "The cart could not be updated. Try again.",
      );
    } finally {
      setActive(null);
    }
  }
  return {
    cart,
    busy: active !== null,
    error,
    add,
    set,
    action,
    qty: (id: string) => qtyIn(cart, id),
  };
}
