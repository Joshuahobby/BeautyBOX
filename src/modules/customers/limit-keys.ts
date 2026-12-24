import "server-only";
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

// The bb_known cookie: a random nonce and a keyed hash over the address and the nonce, set after a
// sign-in. It gives this browser limits of its own for that one address, so a stranger who uses up the
// address's codes or guesses does not lock the shopper out.
const knownMac = (email: string, nonce: string) => hashToken(`bb-known-browser|v1|${email}|${nonce}`);

export function newKnownBrowser(email: string): string {
  const nonce = newOpaqueToken(16);
  return `${nonce}.${knownMac(email, nonce)}`;
}

/** The nonce when the cookie was made for exactly this address, else null. */
export function knownBrowserNonce(cookie: string | undefined, email: string): string | null {
  const [nonce, mac, ...rest] = cookie?.split(".") ?? [];
  if (!nonce || !mac || rest.length > 0 || !constantTimeEqual(mac, knownMac(email, nonce))) return null;
  return nonce;
}
