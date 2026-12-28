"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  api,
  ApiError,
  ensureGuestSession,
  newIdempotencyKey,
} from "@/lib/api-client";
import {
  emitBagDrop,
  rectFromElement,
  type BagDropItem,
  type BagDropUndoLine,
} from "@/lib/bag-drop";
import type { Cart } from "@/lib/types";
import { useMobile } from "@/components/pwa/context";
import {
  asPendingCart,
  basket,
  displayedLines,
  queueEdit,
  rememberCart,
  retainedBasket,
} from "@/pwa/storage";
import { displayedOption } from "@/pwa/options";
import { registerSync } from "@/pwa/background";
import { syncBasket } from "@/pwa/sync";

// The server owns checkout eligibility and totals. An offline projection always
// has canCheckout=false and is marked pending until every edit is reconciled.

export function createCartWriteQueue() {
  let tail = Promise.resolve();
  return <T,>(task: () => Promise<T>) => {
    const result = tail.then(task);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

type AddLine = { variantId: string; item: BagDropItem };
type AddRequest = { lines: AddLine[]; triggerEl?: Element | null };
type AddedLine = AddLine & { quantity: number };
type AddResult = {
  added: AddedLine[];
  failed: AddLine[];
  error?: unknown;
  pending: boolean;
};

type CartContextValue = {
  addToCart: (request: AddRequest) => Promise<AddResult>;
  undoBag: (lines: BagDropUndoLine[]) => Promise<boolean>;
  cart: Cart | null;
  status: "loading" | "ready" | "error";
  count: number;
  pending: boolean;
  refresh: () => Promise<Cart | null>;
  setLine: (variantId: string, quantity: number) => Promise<Cart>;
  removeLine: (variantId: string) => Promise<Cart>;
  replaceLine: (
    variantId: string,
    replacementVariantId: string,
  ) => Promise<Cart>;
  clearCart: (expectedVersion: number) => Promise<Cart>;
  /** DR-099: keep only this option in the cart; the other items are set aside. */
  buyNow: (variantId: string, quantity: number) => Promise<Cart>;
  /** DR-099: move the items Buy Now set aside back into the cart. */
  restoreSaved: () => Promise<Cart>;
  announce: (message: string) => void;
};

const CartContext = createContext<CartContextValue | null>(null);

export function CartProvider({ children }: { children: ReactNode }) {
  const [cart, setCart] = useState<Cart | null>(null);
  const [status, setStatus] = useState<CartContextValue["status"]>("loading");
  const [message, setMessage] = useState("");
  const {
    config: { pwaCart },
    lang,
  } = useMobile();
  const [pending, setPending] = useState(false);
  const cartRef = useRef<Cart | null>(null);

  const [enqueue] = useState(createCartWriteQueue);
  const pendingRef = useRef(false);
  const lastUndo = useRef<{ lines: BagDropUndoLine[]; cart: Cart } | null>(
    null,
  );
  const load = useCallback(async () => {
    try {
      await ensureGuestSession();
      const next = await api<Cart>("/cart");
      const saved = await (
        pwaCart ? rememberCart(next) : retainedBasket()
      ).catch(() => undefined);
      const edits = Boolean(saved?.edits.length);
      const view =
        pwaCart &&
        edits &&
        saved &&
        !next.paymentPending &&
        saved.cartId === next.id
          ? asPendingCart(saved)
          : edits
            ? { ...next, canCheckout: false }
            : next;
      pendingRef.current = edits;
      setPending(edits);
      cartRef.current = view;
      setCart(view);
      setStatus("ready");
      return view;
    } catch (error) {
      if (
        pwaCart &&
        error instanceof ApiError &&
        error.status === 0 &&
        !cartRef.current?.paymentPending
      ) {
        const saved = await basket().catch(() => undefined);
        if (saved) {
          const view = asPendingCart(saved);
          pendingRef.current = Boolean(saved.edits.length);
          setPending(pendingRef.current);
          cartRef.current = view;
          setCart(view);
          setStatus("ready");
          return view;
        }
      }
      setStatus("error");
      return null;
    }
  }, [pwaCart]);

  const refresh = useCallback(() => enqueue(load), [enqueue, load]);

  useEffect(() => {
    let active = true;
    // Deferred so the initial load runs after commit (no synchronous setState in the effect).
    async function resume() {
      if (!active) return;
      if (pwaCart && navigator.onLine) await syncBasket().catch(() => {});
      if (active) await refresh();
    }
    function visible() {
      if (document.visibilityState === "visible") void resume();
    }
    function updated(event: MessageEvent) {
      if (event.data?.type === "BB_SYNCED") void refresh();
    }
    void Promise.resolve().then(resume);
    if (pwaCart) {
      window.addEventListener("online", resume);
      window.addEventListener("bb:reviewed", resume);
      document.addEventListener("visibilitychange", visible);
      navigator.serviceWorker?.addEventListener("message", updated);
    }
    return () => {
      active = false;
      window.removeEventListener("online", resume);
      window.removeEventListener("bb:reviewed", resume);
      document.removeEventListener("visibilitychange", visible);
      navigator.serviceWorker?.removeEventListener("message", updated);
    };
  }, [refresh, pwaCart]);

  const mutate = useCallback(
    async (
      run: (current: Cart, key: string) => Promise<Cart>,
      confirms?: (before: Cart, after: Cart) => boolean,
      edit?: { id: string; quantity: number },
    ) => {
      const currentLocal = cartRef.current;
      async function saveEdit(): Promise<Cart> {
        try {
          const saved = await basket();
          if (
            !saved ||
            !edit ||
            !currentLocal ||
            saved.cartId !== currentLocal.id ||
            currentLocal.paymentPending
          )
            throw Error();
          const item =
            displayedLines(saved).find((line) => line.id === edit.id) ??
            displayedOption(edit.id);
          if (!item) throw Error();
          const next = await queueEdit({ ...item, quantity: edit.quantity });
          const view = asPendingCart(next);
          cartRef.current = view;
          setCart(view);
          pendingRef.current = true;
          setPending(true);
          setStatus("ready");
          if (edit.quantity > 0) window.dispatchEvent(new Event("bb:added"));
          void registerSync().catch(() => {});
          if (navigator.onLine) window.dispatchEvent(new Event("bb:reviewed"));
          return view;
        } catch {
          throw new ApiError(
            0,
            "NETWORK",
            lang === "fr"
              ? "Impossible d’enregistrer. Vérifiez le panier ou reconnectez-vous."
              : "Couldn’t save this change. Review the cart or reconnect.",
          );
        }
      }
      if (!pwaCart && pendingRef.current)
        throw new ApiError(
          409,
          "VERSION_CONFLICT",
          lang === "fr"
            ? "Vérifiez les modifications du panier dans les réglages."
            : "Review saved cart changes in App settings first.",
        );
      if (
        pwaCart &&
        (!navigator.onLine ||
          pendingRef.current ||
          (await basket().catch(() => undefined))?.edits.length)
      ) {
        if (edit) return saveEdit();
        throw new ApiError(
          0,
          "NETWORK",
          lang === "fr"
            ? "Reconnectez-vous et synchronisez le panier."
            : "Reconnect and sync your cart first.",
        );
      }
      await ensureGuestSession();
      const current = cartRef.current ?? (await load());
      if (!current)
        throw new ApiError(
          0,
          "NETWORK",
          "We couldn't load your cart. Please try again.",
        );
      const key = newIdempotencyKey();
      try {
        const next = await run(current, key);
        if (pwaCart) await rememberCart(next).catch(() => {});
        if (
          edit &&
          edit.quantity >
            (current.lines.find((l) => l.variantId === edit.id)?.quantity ?? 0)
        )
          window.dispatchEvent(new Event("bb:added"));
        cartRef.current = next;
        setCart(next);
        return next;
      } catch (error) {
        if (
          pwaCart &&
          edit &&
          error instanceof ApiError &&
          error.status === 0 &&
          error.code === "NETWORK"
        ) {
          return saveEdit();
        }
        const uncertain =
          error instanceof ApiError &&
          (error.status === 0 ||
            error.code === "UNCERTAIN" ||
            error.status >= 500);
        if (
          error instanceof ApiError &&
          (uncertain ||
            error.code === "VERSION_CONFLICT" ||
            error.code === "PAYMENT_UNRESOLVED")
        ) {
          const latest = await load();
          // Read the authoritative cart after a lost response. Accept only the exact
          // intended quantity/option, never send a second mutation automatically.
          if (
            uncertain &&
            latest &&
            latest.id === current.id &&
            latest.version >= current.version &&
            !latest.paymentPending &&
            confirms?.(current, latest)
          )
            return latest;
        }
        if (uncertain)
          throw new ApiError(
            0,
            "UNCERTAIN",
            "We couldn't confirm that cart change. Review your cart before trying again.",
          );
        throw error;
      }
    },
    [load, pwaCart, lang],
  );

  const writeLine = useCallback(
    (variantId: string, quantity: number, allowOffline = true) =>
      mutate(
        (current, key) =>
          api<Cart>("/cart/lines", {
            method: "POST",
            idempotencyKey: key,
            body: { variantId, quantity, expectedVersion: current.version },
          }),
        (_before, after) =>
          (after.lines.find((line) => line.variantId === variantId)?.quantity ??
            0) === quantity,
        allowOffline ? { id: variantId, quantity } : undefined,
      ),
    [mutate],
  );

  const deleteLine = useCallback(
    (variantId: string, allowOffline = true) =>
      mutate(
        (current, key) =>
          api<Cart>(`/cart/lines/${variantId}`, {
            method: "DELETE",
            idempotencyKey: key,
            body: { expectedVersion: current.version },
          }),
        (_before, after) =>
          !after.lines.some((line) => line.variantId === variantId),
        allowOffline ? { id: variantId, quantity: 0 } : undefined,
      ),
    [mutate],
  );

  // Steppers and Remove express an absolute edit against the line the shopper saw.
  // Never send that old value with a newer version after a queued add to the same line.
  const editLine = useCallback(
    (id: string, quantity: number) => {
      const shown = cart ?? cartRef.current;
      const units = (view: Cart | null) =>
        view?.lines.find((line) => line.variantId === id)?.quantity ?? 0;
      return enqueue(async () => {
        const latest = cartRef.current;
        if (shown?.id !== latest?.id || units(shown) !== units(latest)) {
          throw new ApiError(
            409,
            "VERSION_CONFLICT",
            lang === "fr"
              ? "La quantité a changé. Vérifiez votre panier et réessayez."
              : "The quantity changed. Check your cart and try again.",
          );
        }
        return quantity === 0 ? deleteLine(id) : writeLine(id, quantity);
      });
    },
    [cart, enqueue, lang, writeLine, deleteLine],
  );

  const removeLine = useCallback(
    (id: string) => editLine(id, 0),
    [editLine],
  );

  const announce = useCallback((text: string) => {
    setMessage("");
    window.setTimeout(() => setMessage(text), 50);
  }, []);

  // Read quantities inside the queue. A second tap can arrive before React renders the first answer.
  const addToCart = useCallback(
    ({ lines, triggerEl }: AddRequest) => {
      const triggerRect = rectFromElement(triggerEl);
      return enqueue(async (): Promise<AddResult> => {
        const before = cartRef.current ?? (await load());
        const added: AddedLine[] = [];
        const undo: BagDropUndoLine[] = [];
        let error: unknown;
        let current = before;
        try {
          if (!current)
            throw new ApiError(
              0,
              "NETWORK",
              lang === "fr"
                ? "Panier indisponible."
                : "Could not load your cart.",
            );
          for (const line of lines) {
            const { variantId, item } = line;
            const previousQuantity =
              current.lines.find((l) => l.variantId === variantId)?.quantity ??
              0;
            current = await writeLine(
              variantId,
              previousQuantity + (item.quantity ?? 1),
            );
            if (!undo.some((l) => l.variantId === variantId))
              undo.push({ variantId, previousQuantity });
            added.push({
              ...line,
              quantity: previousQuantity + (item.quantity ?? 1),
            });
          }
        } catch (reason) {
          error = reason;
        }
        const failed = lines.slice(added.length);
        const pending = pendingRef.current;
        if (before && current && added.length) {
          const savings = (cart: Cart) =>
            cart.lines.reduce((sum, l) => sum + l.bundleSavingRwf, 0);
          const names = (cart: Cart) =>
            new Set(cart.lines.flatMap((l) => l.bundleNames));
          const oldNames = names(before);
          const newNames = [...names(current)].filter((n) => !oldNames.has(n));
          const confirmed = !pending && current === cartRef.current;
          const saving = confirmed
            ? Math.max(0, savings(current) - savings(before))
            : 0;
          lastUndo.current = confirmed ? { lines: undo, cart: current } : null;
          const fr = lang === "fr";
          const count = current.lines.reduce((sum, l) => sum + l.quantity, 0);
          const description = added
            .map(({ item }) =>
              [item.title, item.detail].filter(Boolean).join(", "),
            )
            .join(". ");
          const status = pending
            ? fr
              ? "En attente de synchronisation"
              : "Waiting to sync"
            : fr
              ? "Ajouté au panier"
              : "Added to cart";
          const total = confirmed
            ? (fr ? ". Sous-total : " : ". Subtotal: ") +
              current.subtotalRwf.toLocaleString(fr ? "fr-FR" : "en-US") +
              " RWF"
            : "";
          announce(
            status +
              ": " +
              description +
              (fr ? ". Articles dans le panier : " : ". Items in cart: ") +
              count +
              total,
          );
          emitBagDrop({
            items: added.map((l) => l.item),
            addedCount: added.reduce((n, l) => n + (l.item.quantity ?? 1), 0),
            triggerRect,
            triggerEl,
            pending,
            undo: confirmed ? undo : undefined,
            bundleSavingRwf: saving,
            bundleName: saving && newNames.length === 1 ? newNames[0] : null,
            failedTitles: failed.map((l) => l.item.title),
          });
        }
        return { added, failed, error, pending };
      });
    },
    [enqueue, load, writeLine, lang, announce],
  );

  const undoBag = useCallback(
    (lines: BagDropUndoLine[]) =>
      enqueue(async () => {
        const last = lastUndo.current;
        if (
          !last ||
          lines !== last.lines ||
          cartRef.current !== last.cart ||
          pendingRef.current
        )
          return false;
        lastUndo.current = null;
        try {
          for (const { variantId, previousQuantity } of lines) {
            // Undo promises a confirmed reversal. Never enqueue it as an offline edit.
            if (previousQuantity) await writeLine(variantId, previousQuantity, false);
            else await deleteLine(variantId, false);
            if (pendingRef.current) return false;
          }
          return true;
        } catch {
          return false;
        }
      }),
    [enqueue, writeLine, deleteLine],
  );

  const replaceLine = useCallback(
    (variantId: string, replacementVariantId: string) =>
      enqueue(() =>
        mutate(
          (current, key) =>
            api<Cart>("/cart/lines/" + variantId, {
              method: "PATCH",
              idempotencyKey: key,
              body: { replacementVariantId, expectedVersion: current.version },
            }),
          (before, after) => {
            const source = before.lines.find(
              (line) => line.variantId === variantId,
            );
            if (!source) return false;
            const previousTarget = before.lines.find(
              (line) => line.variantId === replacementVariantId,
            );
            const expected =
              variantId === replacementVariantId
                ? source.quantity
                : source.quantity + (previousTarget?.quantity ?? 0);
            return (
              (variantId === replacementVariantId ||
                !after.lines.some((line) => line.variantId === variantId)) &&
              after.lines.find(
                (line) => line.variantId === replacementVariantId,
              )?.quantity === expected
            );
          },
        ),
      ),
    [enqueue, mutate],
  );

  const clearCart = useCallback(
    (expectedVersion: number) =>
      enqueue(() =>
        mutate(
          (_current, key) =>
            api<Cart>("/cart", {
              method: "DELETE",
              idempotencyKey: key,
              body: { expectedVersion },
            }),
          (before, after) =>
            after.version > before.version && after.lines.length === 0,
        ),
      ),
    [enqueue, mutate],
  );

  const buyNow = useCallback(
    (variantId: string, quantity: number) =>
      enqueue(() =>
        mutate(
          (current, key) =>
            api<Cart>("/cart/buy-now", {
              method: "POST",
              idempotencyKey: key,
              body: { variantId, quantity, expectedVersion: current.version },
            }),
          (_before, after) =>
            after.lines.length === 1 &&
            after.lines[0]!.variantId === variantId &&
            after.lines[0]!.quantity === quantity,
        ),
      ),
    [enqueue, mutate],
  );

  const restoreSaved = useCallback(
    () =>
      enqueue(() =>
        mutate(
          (current, key) =>
            api<Cart>("/cart/saved/restore", {
              method: "POST",
              idempotencyKey: key,
              body: { expectedVersion: current.version },
            }),
          (_before, after) => after.savedForLater === null,
        ),
      ),
    [enqueue, mutate],
  );

  const value = useMemo<CartContextValue>(
    () => ({
      cart,
      status,
      pending,
      count: cart?.lines.reduce((n, l) => n + l.quantity, 0) ?? 0,
      refresh,
      addToCart,
      undoBag,
      setLine: editLine,
      removeLine,
      replaceLine,
      clearCart,
      buyNow,
      restoreSaved,
      announce,
    }),
    [
      cart,
      status,
      pending,
      refresh,
      addToCart,
      undoBag,
      editLine,
      removeLine,
      replaceLine,
      clearCart,
      buyNow,
      restoreSaved,
      announce,
    ],
  );

  return (
    <CartContext.Provider value={value}>
      {children}
      <div
        className="visually-hidden"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {message}
      </div>
    </CartContext.Provider>
  );
}

export function useCart(): CartContextValue {
  const value = useContext(CartContext);
  if (!value) throw new Error("useCart must be used inside CartProvider");
  return value;
}
