import { clearDeliveryLocation, readDeliveryLocation } from "@/lib/delivery-location";

// What a shopper leaves in this browser, and how it goes when they leave (Phase 2 M4a, DR-200): sign-out,
// deletion, a sign-in that ended, and another customer signing in. The cart is not private: it stays.

/** Typed checkout details, the code step, a favourite to save after signing in, and the chat with Neza. */
const PRIVATE = /^(bb_(checkout_draft_v1:|code_|favorite_)|bb-neza-chat-v1$)/;

/**
 * This tab was used by somebody who was signed in. It names nobody: its value is a random one that changes
 * with every sign-in in this browser, so a tab that slept meanwhile sees that its own is not the last one.
 * This tab's copy (HERE) outlives the cookies of a sign-in, which end after 30 days without a word. The
 * browser's own (VISIT) is removed as soon as a page learns that nobody is signed in.
 */
const HERE = "bb_account_here";
const VISIT = "bb_account_visit";

/** Call it for every sign-in that worked, or may have worked. */
export function newSignIn() {
  try {
    window.localStorage.setItem(VISIT, crypto.randomUUID());
  } catch {
    // Without storage no tab keeps anything either.
  }
}
/** Nobody is signed in here any more. A tab that slept keeps its own copy, which then fits nothing. */
export function forgetSignIn() {
  try {
    window.localStorage.removeItem(VISIT);
  } catch {
    // As above.
  }
}
export function markSignedIn() {
  try {
    if (!window.localStorage.getItem(VISIT)) newSignIn();
    window.sessionStorage.setItem(HERE, window.localStorage.getItem(VISIT) ?? "");
  } catch {
    // As above.
  }
}
export function signedInHere(): boolean {
  try {
    return window.sessionStorage.getItem(HERE) !== null;
  } catch {
    return false;
  }
}
/** False when what this tab keeps may be another person's: they are signed out, or somebody signed in since. */
export function markFits(signedIn: boolean): boolean {
  if (!signedInHere()) return true;
  try {
    return signedIn && window.sessionStorage.getItem(HERE) === (window.localStorage.getItem(VISIT) ?? "");
  } catch {
    return true;
  }
}

/** Nobody has been signed in in this tab, as far as the next page knows. */
export function forgetHere() {
  try {
    window.sessionStorage.removeItem(HERE);
  } catch {
    // As above.
  }
}

const privateKeys = () => Object.keys(window.sessionStorage).filter((key) => PRIVATE.test(key));

/** Does this tab hold private entries? */
export function holdsPrivate(): boolean {
  try {
    return privateKeys().length > 0;
  } catch {
    return false;
  }
}

/** Removes this tab's private entries, and the mark above. True when there were any entries. */
export function clearPrivate(): boolean {
  const found = holdsPrivate();
  forgetHere();
  if (found) for (const key of privateKeys()) window.sessionStorage.removeItem(key);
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
