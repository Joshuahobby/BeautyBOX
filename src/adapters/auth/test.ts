import "server-only";
import { now } from "@/modules/shared/clock";
import { serverEnv } from "@/server/env";
import type { AuthInput, StaffIdentityVerifier, VendorOAuthExchanger, VendorOAuthSession, VerifiedStaffClaims } from "./types";

const list = (csv: string | undefined) => csv?.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);

function testClaims(raw: string | undefined | null): VerifiedStaffClaims | null {
  const match = raw && /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):(aal1|aal2)(?::([^:]*)(?::([^:]*))?)?$/i.exec(raw);
  if (!match) return null;
  const aal = match[2]!.toLowerCase() === "aal2" ? "aal2" : "aal1";
  const defaults = aal === "aal2" ? ["password", "totp"] : ["password"];
  const amrMethods = list(match[3]) ?? defaults;
  return { authUserId: match[1]!.toLowerCase(), aal, sessionId: null, amrMethods, providers: list(match[4]) ?? [] };
}

/**
 * TEST-ONLY identity: `x-test-staff: <authUserId>:<aal1|aal2>[:<amrCsv>[:<providersCsv>]]`. The registry
 * refuses to construct it unless APP_ENV=test, so it can never authenticate anyone in local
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

/** `x-test-vendor` (or the bb_test_vendor cookie) in the same format as `x-test-staff`. */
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
      oauthVerifiedAt: claims.amrMethods.includes("oauth") ? verifiedAt : null,
    };
  }
}

/** The only code the test exchange accepts; any other code fails like a used or forged one. */
export const TEST_OAUTH_CODE = "test-oauth-code";

/**
 * TEST-ONLY stand-in for the Google code exchange. The session comes from `x-test-vendor` and the
 * Google identity from `x-test-vendor-google-email` (`x-test-vendor-google-verified: false` marks it
 * unverified, `x-test-vendor-google-name` names it, `x-test-vendor-google-subject` is its Google id). It starts the test session cookie, as the hosted
 * exchange writes the Supabase session cookies.
 */
export class TestVendorOAuthExchanger implements VendorOAuthExchanger {
  async exchange(code: string, input: AuthInput): Promise<VendorOAuthSession | null> {
    if (code !== TEST_OAUTH_CODE) return null;
    const claims = await new TestVendorVerifier().verify(input);
    const raw = input.headers.get("x-test-vendor");
    if (!claims || !raw) return null;
    const email = input.headers.get("x-test-vendor-google-email")?.trim();
    input.cookies.setAll?.([{ name: TEST_VENDOR_COOKIE, value: raw, options: { ...TEST_VENDOR_COOKIE_OPTIONS } }]);
    return {
      claims,
      google: email
        ? {
            subject: input.headers.get("x-test-vendor-google-subject") ?? `test-google:${claims.authUserId}`,
            email, emailVerified: input.headers.get("x-test-vendor-google-verified") !== "false", name: input.headers.get("x-test-vendor-google-name"),
          }
        : null,
      discard: async () => {
        input.cookies.setAll?.([{ name: TEST_VENDOR_COOKIE, value: "", options: { ...TEST_VENDOR_COOKIE_OPTIONS, maxAge: 0 } }]);
      },
    };
  }
}
