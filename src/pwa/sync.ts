import { api, ApiError } from "@/lib/api-client";
import type { Cart } from "@/lib/types";
import {
  asBasket,
  basket,
  changeBasket,
  rememberCart,
  type Edit,
  type Review,
} from "./storage";

export function reconcile(edit: Edit, remote: number) {
  if (remote === edit.quantity) return "matched";
  if (remote === edit.base) return "send";
  return "conflict";
}

function mark(edit: Edit, review?: Review) {
  return changeBasket(
    (current) =>
      current && {
        ...current,
        edits: current.edits.flatMap((e) =>
          e.key !== edit.key ? [e] : review ? [{ ...e, review }] : [],
        ),
      },
  );
}

async function liveCart() {
  try {
    return await api<Cart>("/cart");
  } catch (error) {
    if (!(error instanceof ApiError) || ![401, 404].includes(error.status))
      throw error;
    await api("/session", { method: "POST" });
    return api<Cart>("/cart");
  }
}

async function syncOnce() {
  const local = await basket();
  if (!local?.edits.length) return;
  let live = await liveCart();
  if (live.paymentPending) return;
  if (live.id !== local.cartId) {
    await changeBasket((current) =>
      current?.cartId === local.cartId
        ? {
            ...current,
            edits: current.edits.map((e) => ({
              ...e,
              review: { reason: "session" as const, remote: 0 },
            })),
          }
        : current,
    );
    return;
  }
  for (const edit of local.edits) {
    if (edit.review) continue;
    const latest = await basket();
    if (
      latest?.cartId !== live.id ||
      !latest.edits.some((e) => e.key === edit.key)
    )
      continue;
    const line = live.lines.find((l) => l.variantId === edit.id);
    const remote = line?.quantity ?? 0;
    const outcome = reconcile(edit, remote);
    if (outcome === "conflict") {
      await mark(edit, { reason: "conflict", remote });
      continue;
    }
    if (
      outcome === "matched" &&
      (!line || (line.unitPriceRwf === edit.price && !line.issues.length))
    ) {
      await mark(edit);
      continue;
    }
    // A changed cart version means a different request. Match the exact body on retry.
    const result = await api<{ cart: Cart; review?: Review }>("/cart/sync", {
      method: "POST",
      idempotencyKey: edit.key + "-" + live.version,
      body: {
        cartId: live.id,
        expectedVersion: live.version,
        variantId: edit.id,
        quantity: edit.quantity,
        seenPrice: edit.price,
      },
    });
    if (result.cart.id !== local.cartId) return;
    live = result.cart;
    await rememberCart(live);
    const applied =
      live.lines.find((l) => l.variantId === edit.id)?.quantity ?? 0;
    await mark(
      edit,
      result.review ??
        (applied === edit.quantity
          ? undefined
          : { reason: "conflict", remote: applied }),
    );
    if (live.paymentPending) break;
  }
  await rememberCart(live);
}

// Web Locks coordinates every tab with the service worker. Without it, the cart
// version, edit identifier and atomic server claims protect the same exact write.
export function syncBasket() {
  if (typeof navigator !== "undefined" && navigator.locks)
    return navigator.locks.request("bb-cart-sync", syncOnce);
  return syncOnce();
}

export async function resolveEdit(
  key: string,
  action: "accept" | "remote" | "restore" | "discard",
) {
  const live = action === "restore" ? await liveCart() : null;
  await changeBasket((current) => {
    if (!current) return;
    if (action === "discard") return { ...current, edits: [] };
    if (live) {
      if (
        live.paymentPending ||
        !current.edits.some(
          (e) => e.key === key && e.review?.reason === "session",
        )
      )
        return current;
      // Only positive quantities can be restored. An old removal must never delete
      // an unrelated line from the new cart. Divergent quantities still need review.
      return {
        ...asBasket(live),
        edits: current.edits
          .filter((e) => e.quantity > 0)
          .map((e) => ({
            ...e,
            base: 0,
            version: live.version,
            review: undefined,
            key: crypto.randomUUID(),
          })),
      };
    }
    return {
      ...current,
      edits: current.edits.flatMap((e) => {
        if (e.key !== key) return [e];
        if (action === "remote") return [];
        const review = e.review;
        if (!review || review.reason === "session" || review.available === 0)
          return [e];
        return [
          {
            ...e,
            base: review.remote,
            price: review.price ?? e.price,
            quantity:
              review.available === undefined
                ? e.quantity
                : Math.min(e.quantity, review.available),
            key: crypto.randomUUID(),
            review: undefined,
          },
        ];
      }),
    };
  });
}
