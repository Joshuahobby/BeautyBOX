import { describe, expect, it } from "vitest";
import { decideFromServerStatus, decideFromSession, endThisSession, routeConfirmFailure, routeStatusFailure } from "@/lib/vendor-mfa-flow";

describe("what the server already knows about this session", () => {
  it("is finished only when the session carries both factors and protection is already required", () => {
    expect(decideFromServerStatus({ mfaState: "VERIFIED_REQUIRED", sessionVerified: true })).toBe("done");
  });

  it("tells the server first when the session is verified but the stored state is not yet required", () => {
    // Skipping this step sends a recovering seller back to /vendor, which sends them straight back here.
    expect(decideFromServerStatus({ mfaState: "RECOVERY_PENDING", sessionVerified: true })).toBe("promote");
    expect(decideFromServerStatus({ mfaState: "OPTIONAL", sessionVerified: true })).toBe("promote");
  });

  it("looks at the authenticator when the session is not verified or the server refused to say", () => {
    expect(decideFromServerStatus({ mfaState: "VERIFIED_REQUIRED", sessionVerified: false })).toBe("check");
    expect(decideFromServerStatus({ mfaState: "RECOVERY_PENDING", sessionVerified: false })).toBe("check");
    expect(decideFromServerStatus({ mfaState: "UNKNOWN", sessionVerified: false })).toBe("check");
  });
});

describe("what the authenticator session says when the server did not accept the session", () => {
  it("asks for a fresh sign-in when the provider calls the session verified but the server does not", () => {
    // Redirecting to /vendor here would loop: the server refuses /vendor and returns to /vendor/mfa.
    expect(decideFromSession({ level: "aal2", hasVerifiedFactor: true })).toBe("signInAgain");
  });

  it("asks for the code when a factor exists but the session is only at the first level", () => {
    expect(decideFromSession({ level: "aal1", hasVerifiedFactor: true })).toBe("verify");
  });

  it("starts a new enrolment when there is no verified factor", () => {
    expect(decideFromSession({ level: "aal1", hasVerifiedFactor: false })).toBe("enroll");
    expect(decideFromSession({ level: null, hasVerifiedFactor: false })).toBe("enroll");
  });
});

describe("what a failed status request means", () => {
  it("routes a lost connection, a gateway error or a busy server to a retry, never to a sign-out", () => {
    expect(routeStatusFailure({ status: 0, message: "We couldn't reach BeautyBOX." })).toBe("retry");
    expect(routeStatusFailure({ status: 502, message: "Bad gateway" })).toBe("retry");
    expect(routeStatusFailure({ status: 503, message: "Unavailable" })).toBe("retry");
    expect(routeStatusFailure({ status: 429, message: "Slow down" })).toBe("retry");
    expect(routeStatusFailure(new Error("boom"))).toBe("retry");
    expect(routeStatusFailure(null)).toBe("retry");
  });

  it.each(["USE_GOOGLE", "USE_PASSWORD"])("stops setup for %s irrespective of message", reason => {
    expect(routeStatusFailure({ status: 403, reason })).toBe(reason);
  });

  it("keeps a real refusal on the existing paths", () => {
    expect(routeStatusFailure({ status: 401, message: "Sign in" })).toBe("signedOut");
    expect(routeStatusFailure({ status: 403, message: "You do not have vendor access." })).toBe("noAccess");
    // A recovering seller is refused until both factors are proven again: carry on to the factor check.
    expect(routeStatusFailure({ status: 403, reason: "MFA_REQUIRED", message: "Two-step verification is required." })).toBe("continue");
    expect(routeStatusFailure({ status: 400, message: "Bad" })).toBe("retry");
  });

  it("with a verified factor, a real refusal reaches the fresh sign-in; a failed request never does", () => {
    const refused = { status: 403, reason: "MFA_REQUIRED", message: "Two-step verification is required." };
    const verifiedAtProvider = { level: "aal2", hasVerifiedFactor: true };
    // A real refusal carries on to the factor check, which asks for a fresh sign-in.
    expect(routeStatusFailure(refused)).toBe("continue");
    expect(decideFromSession(verifiedAtProvider)).toBe("signInAgain");
    // The same factor state behind a failed request is never looked at: the route is a retry.
    expect(routeStatusFailure({ status: 503, message: "Unavailable" })).toBe("retry");
  });

  it("without a verified factor, a real refusal carries on to enrolment only through the factor check", () => {
    expect(routeStatusFailure({ status: 403, reason: "MFA_REQUIRED", message: "Two-step verification is required." })).toBe("continue");
    expect(decideFromSession({ level: "aal1", hasVerifiedFactor: false })).toBe("enroll");
    expect(routeStatusFailure({ status: 500, message: "Boom" })).toBe("retry");
  });
});

describe("what a failed confirmation after a correct code means", () => {
  it("keeps the accepted code and retries only the confirmation when the server could not be reached", () => {
    expect(routeConfirmFailure({ status: 0, message: "network" })).toBe("retryConfirm");
    expect(routeConfirmFailure({ status: 503, message: "Unavailable" })).toBe("retryConfirm");
    expect(routeConfirmFailure({ status: 429, message: "Slow down" })).toBe("retryConfirm");
  });

  it("asks for a fresh sign-in only when the server refuses the session", () => {
    expect(routeConfirmFailure({ status: 403, message: "Not accepted" })).toBe("signInAgain");
    expect(routeConfirmFailure({ status: 401, message: "Sign in" })).toBe("signedOut");
  });
});

describe("starting over from the sign-in page", () => {
  it("ends only this device's session", async () => {
    const calls: unknown[] = [];
    const result = await endThisSession({
      signOut: async (options) => {
        calls.push(options);
        return { error: null };
      },
    });
    expect(calls).toEqual([{ scope: "local" }]);
    expect(result).toEqual({ ok: true });
  });

  it("does not move on when signing out failed, and says so", async () => {
    const result = await endThisSession({ signOut: async () => ({ error: { message: "network" } }) });
    expect(result.ok).toBe(false);
    const thrown = await endThisSession({
      signOut: async () => {
        throw new Error("offline");
      },
    });
    expect(thrown.ok).toBe(false);
  });

  it("moves on when the revoke failed but this device is already signed out", async () => {
    // The provider removes the local session before it reports a network or server error.
    const gone = await endThisSession({ signOut: async () => ({ error: { message: "network" } }), getSession: async () => ({ data: { session: null } }) });
    expect(gone.ok).toBe(true);
    const still = await endThisSession({ signOut: async () => ({ error: { message: "network" } }), getSession: async () => ({ data: { session: { user: {} } } }) });
    expect(still.ok).toBe(false);
  });

  it("does not move on when the session check itself failed", async () => {
    // A failed refresh also comes back without a session, but with an error.
    const failed = await endThisSession({
      signOut: async () => ({ error: { message: "network" } }),
      getSession: async () => ({ data: { session: null }, error: { message: "refresh failed" } }),
    });
    expect(failed.ok).toBe(false);
    const thrown = await endThisSession({
      signOut: async () => ({ error: { message: "network" } }),
      getSession: async () => {
        throw new Error("offline");
      },
    });
    expect(thrown.ok).toBe(false);
  });
});
