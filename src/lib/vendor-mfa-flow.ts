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

type Failure = { reason?: string; status?: number; code?: string; message?: string } | null | undefined;

/**
 * A page that is not the server's own answer (a gateway, CDN or firewall page, which api() reports
 * as UNCERTAIN) says nothing about the session, whatever its status: it is never read as a refusal.
 */
const isUncertain = (failure: unknown) => (failure as Failure)?.code === "UNCERTAIN";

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
export function routeStatusFailure(failure: unknown): "signedOut" | "noAccess" | "retry" | "continue" | "USE_PASSWORD" | "USE_GOOGLE" {
  if (isUncertain(failure)) return "retry";
  const status = statusOf(failure);
  if (status === 401) return "signedOut";
  if (status !== 403) return "retry";
  const reason = (failure as Failure)?.reason;
  if (reason === "USE_PASSWORD" || reason === "USE_GOOGLE") return reason;
  return reason === "MFA_REQUIRED" ? "continue" : "noAccess";
}

/**
 * What a failed confirmation means once the authenticator code was already accepted. Only a refusal
 * of the session needs a fresh sign-in; a lost connection or a server error leaves the accepted code
 * in place, so the seller retries just the confirmation and does not need another code.
 */
export function routeConfirmFailure(failure: unknown): "retryConfirm" | "signInAgain" | "signedOut" {
  if (isUncertain(failure)) return "retryConfirm";
  const status = statusOf(failure);
  if (status === 401) return "signedOut";
  if (status === 403) return "signInAgain";
  return "retryConfirm";
}

/**
 * MFA ends only this session. Workspace sign-out ends all sessions.
 * The provider removes this device's session before it reports a network or server error from the
 * revoke call. When that has happened, this device is signed out and the seller moves on.
 */
export async function endThisSession(auth: {
  signOut: (options: { scope: "local" | "global" }) => Promise<{ error: unknown }>;
  getSession?: () => Promise<{ data: { session: unknown | null }; error?: unknown }>;
}, scope: "local" | "global" = "local"): Promise<{ ok: boolean }> {
  try {
    const { error } = await auth.signOut({ scope });
    if (!error) return { ok: true };
  } catch {
    // Fall through to the session check.
  }
  try {
    if (!auth.getSession) return { ok: false };
    // The provider also answers "no session" when it could not refresh one: only an answer without an
    // error proves this device is signed out.
    const { data, error } = await auth.getSession();
    return { ok: data.session === null && !error };
  } catch {
    return { ok: false };
  }
}
