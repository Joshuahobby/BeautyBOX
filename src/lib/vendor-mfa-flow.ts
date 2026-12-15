// Decides what the seller two-step page does with the session it finds. Kept apart from the page so
// the decisions that used to loop (/vendor sends a seller to /vendor/mfa, /vendor/mfa sends them
// back) can be tested without a browser.

export type MfaServerStatus = { mfaState: string; sessionVerified: boolean };

/**
 * What the server says first. "done": nothing left to do. "promote": the session already carries
 * both factors but the shop's stored protection is not "required" yet, so the server must be told
 * (POST) before the seller is sent on, otherwise /vendor refuses them again. "check": look at the
 * authenticator session next.
 */
export function decideFromServerStatus(status: MfaServerStatus): "done" | "promote" | "check" {
  if (!status.sessionVerified) return "check";
  return status.mfaState === "VERIFIED_REQUIRED" ? "done" : "promote";
}

/**
 * Used when the server did not accept the session. A session the provider calls fully verified but
 * the server refuses (for example one from before a reset) cannot be repaired here: sending it on to
 * /vendor would loop, so the seller signs in again with both factors.
 */
export function decideFromSession(input: { level: string | null | undefined; hasVerifiedFactor: boolean }): "signInAgain" | "verify" | "enroll" {
  if (input.hasVerifiedFactor && input.level === "aal2") return "signInAgain";
  return input.hasVerifiedFactor ? "verify" : "enroll";
}
