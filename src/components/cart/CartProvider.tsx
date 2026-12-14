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

type CartContextValue = {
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

  const refresh = useCallback(async () => {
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
          setPending(Boolean(saved.edits.length));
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
      if (!pwaCart && pending)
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
          pending ||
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
      const current = cartRef.current ?? (await refresh());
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
          const latest = await refresh();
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
    [refresh, pwaCart, pending, lang],
  );

  const setLine = useCallback(
    (variantId: string, quantity: number) =>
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
        { id: variantId, quantity },
      ),
    [mutate],
  );

  const removeLine = useCallback(
    (variantId: string) =>
      mutate(
        (current, key) =>
          api<Cart>(`/cart/lines/${variantId}`, {
            method: "DELETE",
            idempotencyKey: key,
            body: { expectedVersion: current.version },
          }),
        (_before, after) =>
          !after.lines.some((line) => line.variantId === variantId),
        { id: variantId, quantity: 0 },
      ),
    [mutate],
  );

  const replaceLine = useCallback(
    (variantId: string, replacementVariantId: string) =>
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
            after.lines.find((line) => line.variantId === replacementVariantId)
              ?.quantity === expected
          );
        },
      ),
    [mutate],
  );

  const clearCart = useCallback(
    (expectedVersion: number) =>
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
    [mutate],
  );

  const buyNow = useCallback(
    (variantId: string, quantity: number) =>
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
    [mutate],
  );

  const restoreSaved = useCallback(
    () =>
      mutate(
        (current, key) =>
          api<Cart>("/cart/saved/restore", {
            method: "POST",
            idempotencyKey: key,
            body: { expectedVersion: current.version },
          }),
        (_before, after) => after.savedForLater === null,
      ),
    [mutate],
  );

  const announce = useCallback((text: string) => {
    setMessage("");
    window.setTimeout(() => setMessage(text), 50);
  }, []);

  const value = useMemo<CartContextValue>(
    () => ({
      cart,
      status,
      pending,
      count: cart?.lines.reduce((n, l) => n + l.quantity, 0) ?? 0,
      refresh,
      setLine,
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
      setLine,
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
