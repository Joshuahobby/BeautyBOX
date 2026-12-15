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

// ---- When a request to the server fails ---------------------------------------------------------

type Failure = { status?: number; message?: string } | null | undefined;

/** The HTTP status of a failed request, or 0 when no answer came back (offline, a dropped connection). */
function statusOf(failure: unknown): number {
  const status = (failure as Failure)?.status;
  return typeof status === "number" ? status : 0;
}

/**
 * What a failed "what does the server know about this session?" request means. Only a real refusal
 * moves the seller on: no answer, a server error or a busy server says nothing about the session,
 * so the page offers a retry and changes nothing at the sign-in provider (and never offers to sign
 * the seller out). "continue": the server refused until both factors are proven again, so look at
 * the authenticator session next.
 */
export function routeStatusFailure(failure: unknown): "signedOut" | "noAccess" | "retry" | "continue" {
  const status = statusOf(failure);
  if (status === 401) return "signedOut";
  if (status === 403 && ((failure as Failure)?.message ?? "").includes("vendor access")) return "noAccess";
  if (status === 0 || status >= 500 || status === 408 || status === 429) return "retry";
  return "continue";
}

/**
 * What a failed confirmation means once the authenticator code was already accepted. Only a refusal
 * of the session needs a fresh sign-in; a lost connection or a server error leaves the accepted code
 * in place, so the seller retries just the confirmation and does not need another code.
 */
export function routeConfirmFailure(failure: unknown): "retryConfirm" | "signInAgain" | "signedOut" {
  const status = statusOf(failure);
  if (status === 401) return "signedOut";
  if (status === 403) return "signInAgain";
  return "retryConfirm";
}

/**
 * Ends this device's session so the seller can sign in again. Only this session: signing out of the
 * others (the provider's default) would end a seller's other devices because of a problem on this
 * one. A failure is reported, never ignored, so the page does not move on as if it had worked.
 */
export async function endThisSession(auth: { signOut: (options: { scope: "local" }) => Promise<{ error: unknown }> }): Promise<{ ok: boolean }> {
  try {
    const { error } = await auth.signOut({ scope: "local" });
    return { ok: !error };
  } catch {
    return { ok: false };
  }
}
