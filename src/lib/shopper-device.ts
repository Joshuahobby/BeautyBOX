import { clearDeliveryLocation, readDeliveryLocation } from "@/lib/delivery-location";

// What a shopper leaves in this browser, and how it goes when they leave (Phase 2 M4a, DR-200): sign-out,
// deletion, a sign-in that ended, and another customer signing in. The cart is not private: it stays.

/** Typed checkout details, the code step, a favourite to save after signing in, and the chat with Neza. */
const PRIVATE = /^(bb_(checkout_draft_v1:|code_|favorite_)|bb-neza-chat-v1$)/;

/** Removes this tab's private entries. True when there were any. */
export function clearPrivate(): boolean {
  let found = false;
  try {
    for (const key of Object.keys(window.sessionStorage))
      if (PRIVATE.test(key)) {
        window.sessionStorage.removeItem(key);
        found = true;
      }
  } catch {
    // Without storage there is nothing to remove.
  }
  return found;
}

/** The same before a full page load: again as the page closes, because the open page may still save once more. */
export function clearPrivateAndLeave() {
  clearPrivate();
  window.addEventListener("pagehide", () => void clearPrivate(), { once: true });
  // The "Deliver to" place belongs to the device, but an exact place can be the shopper's own door.
  const place = readDeliveryLocation();
  if (place && place.source !== "area") clearDeliveryLocation();
}
