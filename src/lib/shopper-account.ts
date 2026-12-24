// Small rules the shopper account screens share (Phase 2 M4a, DR-199). Safe in the browser and on the
// server: nothing here reads a cookie, a session or the network.

const ORDER_ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ALLOWED = new RegExp(`^/(?:account|orders|orders/${ORDER_ID}|cart|checkout|products/[a-z0-9-]{1,200})$`);

/** Where to go after signing in. Only these pages of the shop are allowed; anything else becomes the account page. */
export function afterSignIn(raw: string | null | undefined): string {
  return raw && ALLOWED.test(raw) ? raw : "/account";
}

/**
 * The address of the sign-in page, with the page to come back to. Open it with a full page load (a plain
 * link): only the sign-in document itself may load the security check (see src/proxy.ts).
 */
export function signInHref(next?: string | null): string {
  return next && afterSignIn(next) === next ? `/login?next=${encodeURIComponent(next)}` : "/login";
}

/** An order number as the server reads it (normalizeOrderReference in src/modules/orders/private-links.ts). */
export function orderNumber(typed: string): string {
  const compact = typed.trim().toUpperCase().replace(/\s+/g, "");
  return /^BB[A-Z0-9]{8}$/.test(compact) ? `BB-${compact.slice(2, 6)}-${compact.slice(6)}` : compact;
}

/** What the server allows (src/modules/customers/addresses.ts). */
export const MAX_ADDRESSES = 5;

/** "a•••@example.com": enough for the owner to recognise, not enough to copy from someone's screen. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "•••";
  return `${at > 1 ? email[0] : ""}•••${email.slice(at)}`;
}

export function waitText(seconds: number): string {
  if (seconds <= 60) return seconds === 1 ? "1 second" : `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minutes`;
}
