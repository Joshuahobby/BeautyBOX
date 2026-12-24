import "server-only";
import { now } from "@/modules/shared/clock";
import { constantTimeEqual, hashToken, newOpaqueToken } from "@/server/crypto";

// Whom a limit on shopper codes counts against (Phase 2 M4a, DR-199). Used only in rate-limit keys: an
// account is always the exact address, and nothing here proves who anybody is.

/** One mailbox, however it is written: without a +tag and, at Gmail, without dots. Never an account identity. */
export function limitAddress(email: string): string {
  const at = email.lastIndexOf("@");
  const domain = email.slice(at + 1);
  const plain = email.slice(0, at).replace(/\+.*$/, "");
  const local = domain === "gmail.com" || domain === "googlemail.com" ? plain.replaceAll(".", "") : plain;
  return local ? `${local}@${domain}` : email;
}

// The bb_known cookie: a random nonce, the time it was made and a keyed hash over the address and both,
// set after a sign-in. It gives this browser limits of its own for that one address, so a stranger who
// uses up the address's codes or guesses does not lock the shopper out.
export const KNOWN_BROWSER_SECONDS = 180 * 86_400;
const knownMac = (email: string, nonce: string, issued: string) => hashToken(`bb-known-browser|v2|${email}|${nonce}|${issued}`);

/** A cookie made now. `nonce` renews an earlier one: the limits count by nonce, so it brings no fresh allowance. */
export function newKnownBrowser(email: string, nonce: string = newOpaqueToken(16)): string {
  const issued = String(Math.floor(now().getTime() / 1000));
  return `${nonce}.${issued}.${knownMac(email, nonce, issued)}`;
}

/** The nonce when the cookie was made for exactly this address in the last 180 days, else null. */
export function knownBrowserNonce(cookie: string | undefined, email: string): string | null {
  const [nonce, issued, mac, ...rest] = cookie?.split(".") ?? [];
  if (!nonce || !issued || !mac || rest.length > 0 || !constantTimeEqual(mac, knownMac(email, nonce, issued))) return null;
  return now().getTime() / 1000 - Number(issued) < KNOWN_BROWSER_SECONDS ? nonce : null;
}

/** One signed-in browser. Limits count per session, so a stolen one cannot use up the owner's sign-out or deletion. */
export const sessionSubject = (customer: { customerId: string; sessionId: string }) => `customer:${customer.customerId}:${customer.sessionId}`;
