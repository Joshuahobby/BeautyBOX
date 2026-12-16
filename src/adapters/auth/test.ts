import "server-only";
import { now } from "@/modules/shared/clock";
import { serverEnv } from "@/server/env";
import type { AuthInput, StaffIdentityVerifier, VerifiedStaffClaims } from "./types";

function testClaims(raw: string | undefined | null): VerifiedStaffClaims | null {
  const match = raw && /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):(aal1|aal2)(?::([^:]*))?$/i.exec(raw);
  if (!match) return null;
  const aal = match[2]!.toLowerCase() === "aal2" ? "aal2" : "aal1";
  const defaults = aal === "aal2" ? ["password", "totp"] : ["password"];
  const amrMethods = match[3]?.split(",").map((method) => method.trim().toLowerCase()).filter(Boolean) ?? defaults;
  return { authUserId: match[1]!.toLowerCase(), aal, sessionId: null, amrMethods };
}

/**
 * TEST-ONLY identity: `x-test-staff: <authUserId>:<aal1|aal2>[:<amrCsv>]`. The registry refuses to
 * construct it unless APP_ENV=test, so it can never authenticate anyone in local
 * development, staging or production.
 */
export class TestStaffVerifier implements StaffIdentityVerifier {
  readonly provider = "TEST" as const;

  async verify(input: { headers: Headers }): Promise<VerifiedStaffClaims | null> {
    return testClaims(input.headers.get("x-test-staff"));
  }
}

export const TEST_VENDOR_COOKIE = "bb_test_vendor";
export const TEST_VENDOR_COOKIE_OPTIONS = { httpOnly: true, sameSite: "lax", path: "/" } as const;

export class TestVendorVerifier implements StaffIdentityVerifier {
  readonly provider = "TEST" as const;

  async verify(input: AuthInput): Promise<VerifiedStaffClaims | null> {
    const env = serverEnv();
    if (env.STAFF_AUTH_PROVIDER !== "test" || env.APP_ENV !== "test") return null;
    const raw = input.headers.get("x-test-vendor") ??
      input.cookies.getAll().find((cookie) => cookie.name === TEST_VENDOR_COOKIE)?.value;
    const claims = testClaims(raw);
    if (!claims) return null;
    const timestamp = input.headers.get("x-test-vendor-auth-at");
    const at = timestamp === null ? now() : new Date(/^-?\d+$/.test(timestamp) ? Number(timestamp) : timestamp);
    const verifiedAt = Number.isFinite(at.getTime()) ? at : null;
    return {
      ...claims,
      sessionId: input.headers.get("x-test-vendor-session") ?? `test:${claims.authUserId}`,
      passwordVerifiedAt: claims.amrMethods.includes("password") ? verifiedAt : null,
      totpVerifiedAt: claims.amrMethods.includes("totp") ? verifiedAt : null,
    };
  }
}
