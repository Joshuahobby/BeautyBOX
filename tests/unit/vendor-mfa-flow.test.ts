import { describe, expect, it } from "vitest";
import { decideFromServerStatus, decideFromSession } from "@/lib/vendor-mfa-flow";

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
