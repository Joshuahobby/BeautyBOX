import { describe, expect, it, vi } from "vitest";
import {
  completeStaffPasswordReset,
  hasPasswordResetNotice,
  linkProblemFromCode,
  passwordProblem,
  POST_RESET_SIGN_IN_PATH,
  readResetLink,
  STAFF_PASSWORD_MAX_BYTES,
  STAFF_PASSWORD_MIN,
} from "@/lib/staff-password";

describe("staff password rules", () => {
  it("needs at least 12 characters, at most 72 bytes, typed the same twice", () => {
    expect(passwordProblem("short", "short")).toMatch(/at least 12/);
    expect(passwordProblem("x".repeat(STAFF_PASSWORD_MIN), "x".repeat(STAFF_PASSWORD_MIN))).toBeNull();
    expect(passwordProblem("x".repeat(STAFF_PASSWORD_MAX_BYTES), "x".repeat(STAFF_PASSWORD_MAX_BYTES))).toBeNull();
    expect(passwordProblem("x".repeat(STAFF_PASSWORD_MAX_BYTES + 1), "x".repeat(STAFF_PASSWORD_MAX_BYTES + 1))).toMatch(/at most 72 bytes/);
    expect(passwordProblem("a long enough one", "a long enough two")).toMatch(/do not match/);
  });

  it("measures the upper limit in bytes, as bcrypt does", () => {
    const accented = "é".repeat(40); // 40 characters, 80 bytes
    expect(passwordProblem(accented, accented)).toMatch(/at most 72 bytes/);
  });
});

describe("reset links", () => {
  const base = "http://localhost:3000/staff/reset-password";

  it("recognises a working link by its code", () => {
    expect(readResetLink(`${base}?code=abc`)).toEqual({ hasCode: true, problem: null });
    expect(readResetLink(base)).toEqual({ hasCode: false, problem: null });
  });

  it("reads Supabase link errors from the query or the fragment", () => {
    expect(readResetLink(`${base}?error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired`).problem).toBe("expired");
    expect(readResetLink(`${base}#error=access_denied&error_code=otp_expired`).problem).toBe("expired");
    expect(readResetLink(`${base}?error=server_error`).problem).toBe("invalid");
  });

  it("maps exchange error codes", () => {
    expect(linkProblemFromCode("flow_state_expired")).toBe("expired");
    expect(linkProblemFromCode("bad_code_verifier")).toBe("invalid");
    expect(linkProblemFromCode(undefined)).toBe("invalid");
  });

  it("signs out both others and local recovery session and lands on sign-in notice path", async () => {
    const calls: string[] = [];
    const auth = {
      updateUser: vi.fn(async () => {
        calls.push("updateUser");
        return { error: null };
      }),
      signOut: vi.fn(async ({ scope }: { scope: "others" | "local" }) => {
        calls.push(`signOut:${scope}`);
      }),
    };
    const result = await completeStaffPasswordReset(auth, "new-strong-password-123");
    expect(result).toEqual({ ok: true, redirectTo: POST_RESET_SIGN_IN_PATH });
    expect(POST_RESET_SIGN_IN_PATH).toBe("/staff/sign-in?reset=1");
    expect(calls).toEqual(["updateUser", "signOut:others", "signOut:local"]);
  });

  it("keeps the user on reset on password error without signing out the session", async () => {
    const signOut = vi.fn();
    const result = await completeStaffPasswordReset(
      { updateUser: async () => ({ error: { code: "same_password" } }), signOut },
      "unchanged-password",
    );
    expect(result).toEqual({ ok: false, message: "That is already your password. Choose a new one." });
    expect(signOut).not.toHaveBeenCalled();
  });

  it("lets a caller say who to contact when the update fails for another reason", async () => {
    const result = await completeStaffPasswordReset(
      { updateUser: async () => ({ error: { code: "unexpected_failure" } }), signOut: vi.fn() },
      "another-strong-password",
      { unavailableMessage: "Password reset is unavailable right now. Try again shortly, or contact BeautyBOX support." },
    );
    expect(result).toEqual({ ok: false, message: "Password reset is unavailable right now. Try again shortly, or contact BeautyBOX support." });
    const staff = await completeStaffPasswordReset(
      { updateUser: async () => ({ error: { code: "unexpected_failure" } }), signOut: vi.fn() },
      "another-strong-password",
    );
    expect(staff).toMatchObject({ ok: false, message: expect.stringContaining("BeautyBOX administrator") });
  });

  it("reads the post-reset query indicator strictly", () => {
    expect(hasPasswordResetNotice("?reset=1")).toBe(true);
    expect(hasPasswordResetNotice("?reset=0")).toBe(false);
    expect(hasPasswordResetNotice("")).toBe(false);
  });
});
