import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetServerEnvForTests, serverEnv } from "@/server/env";
import { setAdaptersForTests, turnstileAdapter } from "@/adapters/registry";
import { SupabaseStaffVerifier, SupabaseVendorOAuthExchanger } from "@/adapters/auth/supabase";
import { TestVendorVerifier } from "@/adapters/auth/test";
import type { VerifiedStaffClaims } from "@/adapters/auth/types";
import { hasVendorMfa, vendorFirstFactor } from "@/modules/vendors/identity";
import { issueVendorOAuthIntent, readVendorOAuthIntent } from "@/modules/vendors/oauth";
import { vendorRequestKind } from "@/pwa/vendor-policy";

// Phase 2 M2b Task 5: which session counts as a seller's first factor (DR-162). A seller signs in with
// the password, or with Google only when the switch is on and the account is linked to nothing but an
// e-mail and Google. A one-time code (otp) is never a seller factor.

const { getClaims, exchangeCodeForSession, signOut } = vi.hoisted(() => ({
  getClaims: vi.fn(), exchangeCodeForSession: vi.fn(), signOut: vi.fn(),
}));
vi.mock("@supabase/ssr", () => ({ createServerClient: () => ({ auth: { getClaims, exchangeCodeForSession, signOut } }) }));

const uid = "deaafafe-dfed-42ae-95b6-f7cb0b049ae2";

const BASE = {
  APP_ENV: "test", APP_ORIGIN: "https://shop.example", STAFF_AUTH_PROVIDER: "test",
  DATABASE_URL: "postgres://localhost:55346/beautybox_test", DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  TOKEN_HASH_SECRET: "t".repeat(40), WORKER_SECRET: "w".repeat(40),
  PAYMENT_PROVIDER: "fake", ROUTING_PROVIDER: "fake", SMS_PROVIDER: "disabled",
};

/** The settings a hosted shop needs to start, without any Turnstile or Google setting. */
const HOSTED = {
  STAFF_AUTH_PROVIDER: "disabled", ROUTING_PROVIDER: "bands", PAYMENT_PROVIDER: "pawapay",
  PAWAPAY_API_TOKEN: "test-only", DATABASE_SSL: "verify", DATABASE_SSL_CA: "fake-ca",
  MEDIA_STORAGE: "supabase", NEXT_PUBLIC_SUPABASE_URL: "https://auth.example", SUPABASE_SECRET_KEY: "test-only",
};

function stub(values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
  resetServerEnvForTests();
}

function hosted(appEnv: "staging" | "production", extra: Record<string, string> = {}) {
  stub({ ...HOSTED, APP_ENV: appEnv, PAWAPAY_MODE: appEnv === "production" ? "production" : "sandbox", ...extra });
}

beforeEach(() => stub(BASE));

afterEach(() => {
  setAdaptersForTests({});
  vi.unstubAllEnvs();
  vi.useRealTimers();
  resetServerEnvForTests();
});

const claims = (amr: string[], providers?: string[], over: Partial<VerifiedStaffClaims> = {}): VerifiedStaffClaims => ({
  authUserId: uid, aal: "aal2", sessionId: "session", amrMethods: amr, ...(providers ? { providers } : {}), ...over,
});

describe("vendorFirstFactor", () => {
  it.each([
    [["password"], undefined, false, "password"],
    [["password"], undefined, true, "password"],
    [["password", "totp"], ["email"], true, "password"],
    // A password seller whose Google identity Supabase linked still signs in with the password.
    [["password"], ["email", "google"], true, "password"],
    [["oauth"], ["google"], true, "google"],
    [["oauth", "totp"], ["email", "google"], true, "google"],
    [["oauth"], ["google"], false, null],
    [["oauth"], ["email", "google"], false, null],
    [["oauth"], ["github"], true, null],
    [["oauth"], ["google", "github"], true, null],
    [["oauth"], ["email", "google", "apple"], true, null],
    [["oauth"], ["email"], true, null],
    [["oauth"], [], true, null],
    [["oauth"], undefined, true, null],
    [["otp"], ["email"], true, null],
    [["otp", "totp"], ["email", "google"], true, null],
    [["magiclink"], ["email", "google"], true, null],
    [["recovery"], ["email", "google"], true, null],
    [["totp"], ["google"], true, null],
    [[], ["google"], true, null],
  ] as const)("amr %j with providers %j and the switch on=%s gives %s", (amr, providers, flag, expected) => {
    expect(vendorFirstFactor(claims([...amr], providers ? [...providers] : undefined), flag)).toBe(expected);
  });
});

describe("hasVendorMfa", () => {
  const reset = new Date("2026-12-16T10:00:00Z");
  const before = new Date(reset.getTime() - 60_000);
  const after = new Date(reset.getTime() + 60_000);
  const google = (oauthAt: Date | null, totpAt: Date | null, aal: "aal1" | "aal2" = "aal2") =>
    claims(["oauth", "totp"], ["email", "google"], { aal, oauthVerifiedAt: oauthAt, totpVerifiedAt: totpAt });

  it("accepts Google and an authenticator code only while the switch is on", () => {
    expect(hasVendorMfa(google(before, before), undefined, true)).toBe(true);
    expect(hasVendorMfa(google(before, before), undefined, false)).toBe(false);
    expect(hasVendorMfa(google(before, before, "aal1"), undefined, true)).toBe(false);
    expect(hasVendorMfa(claims(["oauth"], ["google"]), undefined, true)).toBe(false);
    expect(hasVendorMfa(claims(["oauth", "totp"], ["google", "github"]), undefined, true)).toBe(false);
    expect(hasVendorMfa(claims(["otp", "totp"], ["email"]), undefined, true)).toBe(false);
  });

  it("needs both Google and the code proven after a two-step reset", () => {
    expect(hasVendorMfa(google(before, before), reset, true)).toBe(false);
    expect(hasVendorMfa(google(after, before), reset, true)).toBe(false);
    expect(hasVendorMfa(google(before, after), reset, true)).toBe(false);
    expect(hasVendorMfa(google(null, after), reset, true)).toBe(false);
    expect(hasVendorMfa(google(reset, after), reset, true)).toBe(false);
    expect(hasVendorMfa(google(after, after), reset, true)).toBe(true);
    expect(hasVendorMfa(google(after, after), reset, false)).toBe(false);
  });

  it("never lets a Google timestamp stand in for the password after a reset", () => {
    const mixed = claims(["password", "totp"], ["email", "google"], {
      passwordVerifiedAt: before, oauthVerifiedAt: after, totpVerifiedAt: after,
    });
    expect(hasVendorMfa(mixed, reset, true)).toBe(false);
    expect(hasVendorMfa({ ...mixed, passwordVerifiedAt: after }, reset, true)).toBe(true);
  });
});

describe("the hosted Google code exchange", () => {
  const input = { cookies: { getAll: () => [], setAll: vi.fn() }, headers: new Headers() };
  const exchanger = () => new SupabaseVendorOAuthExchanger("https://auth.example", "public");
  const signed = { sub: uid, aal: "aal1", session_id: "s", amr: [{ method: "oauth", timestamp: 1800000005 }], app_metadata: { providers: ["google"] } };
  type Identity = { provider: string; identity_data?: Record<string, unknown> };
  const user = (over: { email?: string | null; identities?: Identity[]; user_metadata?: Record<string, unknown>; id?: string } = {}) => ({
    id: over.id ?? uid,
    email: over.email === undefined ? "Amina@Example.test" : over.email,
    user_metadata: over.user_metadata ?? {},
    identities: over.identities ?? [{ provider: "google", identity_data: { email: "amina@example.test", email_verified: true, full_name: " Amina Salon " } }],
  });
  const exchanged = (u: ReturnType<typeof user>) =>
    exchangeCodeForSession.mockResolvedValueOnce({ data: { session: { access_token: "access" }, user: u }, error: null });

  beforeEach(() => {
    getClaims.mockReset();
    exchangeCodeForSession.mockReset();
    signOut.mockReset();
    signOut.mockResolvedValue({ error: null });
    getClaims.mockResolvedValue({ data: { claims: signed }, error: null });
  });

  it("reads the verified e-mail and name from the provider-issued Google identity", async () => {
    exchanged(user());
    const session = await exchanger().exchange("code", input);
    expect(exchangeCodeForSession).toHaveBeenCalledWith("code");
    // The new access token is verified, not taken on trust.
    expect(getClaims).toHaveBeenCalledWith("access");
    expect(session).toMatchObject({
      claims: { authUserId: uid, amrMethods: ["oauth"], providers: ["google"], oauthVerifiedAt: new Date(1800000005000) },
      google: { email: "amina@example.test", emailVerified: true, name: "Amina Salon" },
    });
    expect(signOut).not.toHaveBeenCalled();
    await session!.discard();
    expect(signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("never takes the e-mail or its verification from user_metadata", async () => {
    exchanged(user({
      user_metadata: { email: "amina@example.test", email_verified: true },
      identities: [{ provider: "google", identity_data: { email: "other@example.test", email_verified: true } }],
    }));
    expect((await exchanger().exchange("code", input))?.google).toBeNull();
    exchanged(user({
      user_metadata: { email: "amina@example.test", email_verified: true, full_name: "Edited" },
      identities: [{ provider: "google", identity_data: { email: "amina@example.test" } }],
    }));
    expect((await exchanger().exchange("code", input))?.google).toEqual({ subject: "", email: "amina@example.test", emailVerified: false, name: null });
    exchanged(user({ user_metadata: { email: "amina@example.test", email_verified: true }, identities: [{ provider: "email", identity_data: { email: "amina@example.test", email_verified: true } }] }));
    expect((await exchanger().exchange("code", input))?.google).toBeNull();
  });

  it("takes Google's account id only from the identity record, and only as text", async () => {
    for (const [sub, subject] of [["1098", "1098"], [" 1098 ", "1098"], [undefined, ""], [1098, ""], [null, ""]] as const) {
      exchanged(user({ user_metadata: { sub: "edited", provider_id: "edited" }, identities: [{ provider: "google", identity_data: { sub, email: "amina@example.test", email_verified: true } }] }));
      expect((await exchanger().exchange("code", input))?.google?.subject, String(sub)).toBe(subject);
    }
  });

  it("refuses a Google identity whose e-mail is not the account's", async () => {
    for (const [accountEmail, identityEmail] of [
      ["amina@example.test", "amina@example.org"], [null, "amina@example.test"], ["amina@example.test", ""], ["amina@example.test", 7],
    ] as const) {
      exchanged(user({ email: accountEmail, identities: [{ provider: "google", identity_data: { email: identityEmail, email_verified: true } }] }));
      expect((await exchanger().exchange("code", input))?.google, String(identityEmail)).toBeNull();
    }
  });

  it.each([[undefined], [false], ["true"], [1], [null]])("counts email_verified=%j as not verified", async (verified) => {
    exchanged(user({ identities: [{ provider: "google", identity_data: { email: "amina@example.test", email_verified: verified } }] }));
    expect((await exchanger().exchange("code", input))?.google).toMatchObject({ emailVerified: false });
  });

  it("ends the session and refuses when the verified token names another user or cannot be verified", async () => {
    exchanged(user({ id: "11111111-2222-4333-8444-555555555555" }));
    expect(await exchanger().exchange("code", input)).toBeNull();
    expect(signOut).toHaveBeenCalledTimes(1);
    exchanged(user());
    getClaims.mockResolvedValueOnce({ data: null, error: new Error("bad signature") });
    expect(await exchanger().exchange("code", input)).toBeNull();
    exchanged(user());
    getClaims.mockRejectedValueOnce(new Error("offline"));
    expect(await exchanger().exchange("code", input)).toBeNull();
    exchanged(user());
    getClaims.mockResolvedValueOnce({ data: { claims: { ...signed, is_anonymous: true } }, error: null });
    expect(await exchanger().exchange("code", input)).toBeNull();
    expect(signOut).toHaveBeenCalledTimes(4);
  });

  it("refuses a code the provider rejects, or an exchange that fails, without a session to end", async () => {
    exchangeCodeForSession.mockResolvedValueOnce({ data: { session: null, user: null }, error: new Error("invalid grant") });
    expect(await exchanger().exchange("code", input)).toBeNull();
    exchangeCodeForSession.mockRejectedValueOnce(new Error("offline"));
    expect(await exchanger().exchange("code", input)).toBeNull();
    exchangeCodeForSession.mockResolvedValueOnce({ data: { session: { access_token: "access" }, user: null }, error: null });
    expect(await exchanger().exchange("code", input)).toBeNull();
    expect(getClaims).not.toHaveBeenCalled();
  });

  it("never throws when ending the session fails", async () => {
    exchanged(user());
    signOut.mockRejectedValueOnce(new Error("offline"));
    const session = await exchanger().exchange("code", input);
    await expect(session!.discard()).resolves.toBeUndefined();
  });
});

describe("verified provider claims", () => {
  it("reads the linked providers from signed app_metadata and the Google sign-in time from amr", async () => {
    const verifier = new SupabaseStaffVerifier("https://auth.example", "public");
    const input = { cookies: { getAll: () => [] }, headers: new Headers() };
    getClaims.mockResolvedValueOnce({ data: { claims: {
      sub: uid, aal: "aal1", session_id: "s", amr: [{ method: "oauth", timestamp: 1800000005 }],
      app_metadata: { provider: "google", providers: ["Google", " email ", 7, ""] },
      user_metadata: { providers: ["github"] },
    } } });
    await expect(verifier.verify(input)).resolves.toMatchObject({
      amrMethods: ["oauth"], providers: ["google", "email"], oauthVerifiedAt: new Date(1800000005000), passwordVerifiedAt: null,
    });
    getClaims.mockResolvedValueOnce({ data: { claims: { sub: uid, aal: "aal1", amr: [{ method: "oauth" }], app_metadata: { providers: "google" } } } });
    await expect(verifier.verify(input)).resolves.toMatchObject({ providers: [], oauthVerifiedAt: null });
  });

  it("lets a test session name its providers", async () => {
    const verify = (value: string) => new TestVendorVerifier().verify({ cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": value }) });
    await expect(verify(`${uid}:aal1:oauth:email,google`)).resolves.toMatchObject({
      amrMethods: ["oauth"], providers: ["email", "google"], oauthVerifiedAt: expect.any(Date), passwordVerifiedAt: null,
    });
    await expect(verify(`${uid}:aal1`)).resolves.toMatchObject({ amrMethods: ["password"], providers: [] });
    await expect(verify(`${uid}:aal1:oauth:email:extra`)).resolves.toBeNull();
  });
});

// Sellers and shoppers (DR-199) have a switch each, with the same rules.
const SWITCHES = ["VENDOR_GOOGLE_SIGN_IN", "SHOPPER_GOOGLE_SIGN_IN"] as const;

describe("Google sign-in switch and the security check", () => {
  it.each(SWITCHES)("keeps %s off unless set to on", (name) => {
    expect(serverEnv()[name]).toBe("off");
    stub({ [name]: "on" });
    expect(serverEnv()[name]).toBe("on");
    expect(serverEnv()[SWITCHES.find((other) => other !== name)!]).toBe("off");
    stub({ [name]: "yes" });
    expect(serverEnv).toThrow(new RegExp(name));
  });

  it.each(SWITCHES)("keeps %s off, and the app running, when it is set to nothing", (name) => {
    stub({ [name]: "" });
    expect(serverEnv()[name]).toBe("off");
  });

  it.each(SWITCHES)("needs a sign-in provider when %s is on", (name) => {
    stub({ [name]: "on", STAFF_AUTH_PROVIDER: "disabled" });
    expect(serverEnv).toThrow(new RegExp(name));
  });

  it("uses the simulated check locally and in tests when nothing is set", () => {
    expect(serverEnv().TURNSTILE_PROVIDER).toBe("fake");
    stub({ APP_ENV: "local", STAFF_AUTH_PROVIDER: "disabled" });
    expect(serverEnv().TURNSTILE_PROVIDER).toBe("fake");
  });

  it.each(["staging", "production"] as const)("keeps a hosted %s shop open without Turnstile keys, with the check disabled", (appEnv) => {
    hosted(appEnv);
    expect(serverEnv().TURNSTILE_PROVIDER).toBe("disabled");
    expect(serverEnv().VENDOR_GOOGLE_SIGN_IN).toBe("off");
    expect(turnstileAdapter).toThrow(/Turnstile/);
    hosted(appEnv, { TURNSTILE_PROVIDER: "disabled" });
    expect(serverEnv().TURNSTILE_PROVIDER).toBe("disabled");
  });

  it.each(["staging", "production"] as const)("refuses the simulated check on a hosted %s shop", (appEnv) => {
    hosted(appEnv, { TURNSTILE_PROVIDER: "fake" });
    expect(serverEnv).toThrow(/TURNSTILE_PROVIDER/);
  });

  it.each(SWITCHES.flatMap((name) => (["staging", "production"] as const).map((appEnv) => [appEnv, name] as const)))("needs Cloudflare Turnstile on a hosted %s shop once %s is on", (appEnv, name) => {
    const google = { [name]: "on", STAFF_AUTH_PROVIDER: "supabase", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "public" };
    hosted(appEnv, google);
    expect(serverEnv).toThrow(/TURNSTILE_PROVIDER/);
    hosted(appEnv, { ...google, TURNSTILE_PROVIDER: "disabled" });
    expect(serverEnv).toThrow(/TURNSTILE_PROVIDER/);
    hosted(appEnv, { ...google, TURNSTILE_PROVIDER: "cloudflare", TURNSTILE_SECRET_KEY: "test-only", NEXT_PUBLIC_TURNSTILE_SITE_KEY: "public" });
    expect(serverEnv()[name]).toBe("on");
  });

  it("allows Google sign-in with the simulated check in tests", () => {
    stub({ VENDOR_GOOGLE_SIGN_IN: "on" });
    expect(serverEnv().TURNSTILE_PROVIDER).toBe("fake");
  });
});

describe("sign-in intent cookie", () => {
  it("round-trips the purpose and refuses a changed, foreign or expired value", () => {
    vi.useFakeTimers({ now: new Date("2026-12-17T08:00:00Z") });
    const signin = issueVendorOAuthIntent("signin");
    const signup = issueVendorOAuthIntent("signup");
    expect(readVendorOAuthIntent(signin)).toEqual({ purpose: "signin", nonce: signin.split(".")[3] });
    expect(readVendorOAuthIntent(signup)).toEqual({ purpose: "signup", nonce: signup.split(".")[3] });
    expect(signin).not.toBe(issueVendorOAuthIntent("signin"));
    const [version, , expires, nonce, mac] = signin.split(".");
    expect(readVendorOAuthIntent([version, "signup", expires, nonce, mac].join("."))).toBeNull();
    expect(readVendorOAuthIntent([version, "signin", String(Number(expires) + 600), nonce, mac].join("."))).toBeNull();
    expect(readVendorOAuthIntent(signin.slice(0, -2))).toBeNull();
    for (const value of [undefined, "", "v1", "garbage", `${signin}.x`]) expect(readVendorOAuthIntent(value)).toBeNull();
    vi.setSystemTime(new Date("2026-12-17T08:09:59Z"));
    expect(readVendorOAuthIntent(signin)).toEqual({ purpose: "signin", nonce: signin.split(".")[3] });
    vi.setSystemTime(new Date("2026-12-17T08:10:01Z"));
    expect(readVendorOAuthIntent(signin)).toBeNull();
    vi.setSystemTime(new Date("2026-12-17T08:00:00Z"));
    stub({ TOKEN_HASH_SECRET: "u".repeat(40) });
    expect(readVendorOAuthIntent(signin)).toBeNull();
  });
});

describe("the seller app worker and the Google callback", () => {
  it("never handles the sign-in callback or any other auth route", () => {
    const kind = (path: string) => vendorRequestKind(new URL(path, "https://shop.example"), new Headers(), "navigate");
    for (const path of ["/vendor/auth/callback", "/vendor/auth/callback?code=abc", "/vendor/auth", "/vendor/auth/other"]) {
      expect(kind(path), path).toBe("NEVER_CACHE");
    }
    expect(kind("/vendor/authority")).toBe("NAVIGATION");
    expect(kind("/vendor/sign-in")).toBe("NAVIGATION");
  });
});
