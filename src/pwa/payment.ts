import { api, ApiError } from "@/lib/api-client";
import type { Cart } from "@/lib/types";
import { hasMobile, type MobileConfig } from "./config";
import { basket, retainedBasket } from "./storage";
import type { Language } from "./locale";

// A non-authorizing fingerprint is the only persistent recovery marker. No
// credentials, attempt identifiers, recipients, amounts or payment states.
const marker = "bb_request_fingerprint";
let inMemory: string | null = null;
async function digestOf(key: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  );
  return Array.from(new Uint8Array(hash), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
export async function beginRecovery(key: string, checkoutId: string) {
  const digest = await digestOf(key);
  // The second hash only lets this browser recognize the same live checkout.
  // Never save the checkout ID or the idempotency key.
  inMemory = digest + "." + (await digestOf(digest + checkoutId));
  try {
    localStorage.setItem(marker, inMemory);
    // Other tabs can now settle this attempt and clear the shared marker.
    inMemory = null;
  } catch {}
}
export function fingerprint() {
  try {
    return inMemory ?? localStorage.getItem(marker);
  } catch {
    return inMemory;
  }
}
export function stopRecovery(digest: string | null) {
  if (!digest) return;
  if (inMemory === digest) inMemory = null;
  try {
    if (localStorage.getItem(marker) === digest)
      localStorage.removeItem(marker);
  } catch {}
  window.dispatchEvent(new Event("bb:recovery"));
}
export async function recover(value: string, manual = false) {
  const [digest, binding] = value.split(".");
  let closeIfMissingFor: string | undefined;
  if (manual && digest && binding) {
    const cart = await api<Cart>("/cart");
    if (
      !cart.paymentPending &&
      cart.checkoutId &&
      (await digestOf(digest + cart.checkoutId)) === binding
    )
      closeIfMissingFor = cart.checkoutId;
  }
  return api<
    | {
        attemptId: string;
        state: "CREATED" | "PENDING" | "SUCCEEDED" | "FAILED";
      }
    | { attemptId: null; state: "NOT_STARTED" }
  >("/mobile-app/payment", {
    method: "POST",
    body: { digest, closeIfMissingFor },
  });
}
export async function checkConnection(
  config: MobileConfig,
  lang: Language,
  cartId?: string,
) {
  const fr = lang === "fr";
  if (
    (
      await (config.pwaCart ? basket() : retainedBasket()).catch(
        () => undefined,
      )
    )?.edits.length
  ) {
    throw new ApiError(
      409,
      "VERSION_CONFLICT",
      fr
        ? "Vérifiez vos modifications du panier avant de payer."
        : "Review pending cart changes before checkout.",
    );
  }
  if (!hasMobile(config)) return;
  if (!navigator.onLine)
    throw new ApiError(
      0,
      "NETWORK",
      fr
        ? "Reconnectez-vous pour payer."
        : "You’re offline. Reconnect to complete payment.",
    );
  if (config.pwaRecovery && fingerprint()) {
    window.dispatchEvent(new Event("bb:recovery"));
    throw new ApiError(
      409,
      "PAYMENT_UNRESOLVED",
      fr
        ? "Vérifiez le paiement en cours avant de réessayer."
        : "Check the existing payment before trying again.",
    );
  }
  const live = await api<Cart>("/cart", { signal: AbortSignal.timeout(10000) });
  if (live.paymentPending)
    throw new ApiError(
      409,
      "PAYMENT_UNRESOLVED",
      fr ? "Paiement en cours." : "Payment is still being checked.",
    );
  if (
    cartId &&
    (live.id !== cartId ||
      !live.canCheckout ||
      (config.pwaCart &&
        live.lines.some((l) => l.issues.includes("PRICE_CHANGED"))))
  )
    throw new ApiError(
      409,
      "VERSION_CONFLICT",
      fr
        ? "Vérifiez votre panier avant de payer."
        : "Review your cart before checkout.",
    );
}
