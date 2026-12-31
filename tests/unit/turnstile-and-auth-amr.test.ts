import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetServerEnvForTests, serverEnv } from "@/server/env";
import { setDbForTests, type Db } from "@/server/db";
import { requireStaff, resolveStaff } from "@/modules/staff/identity";
import { grantStaffMembership } from "@/modules/staff/members";
import { SupabaseStaffVerifier } from "@/adapters/auth/supabase";
import { turnstileAdapter } from "@/adapters/registry";
import { requireEligibleVendorContext, resolveVendor } from "@/modules/vendors/identity";
import { vendorFrom } from "@/server/http/vendor";
import { CloudflareTurnstileVerifier } from "@/adapters/turnstile/cloudflare";
import { vendorPageAccess } from "@/server/vendor-page";
import robots from "@/app/robots";

const getClaims = vi.hoisted(() => vi.fn());
vi.mock("@supabase/ssr", () => ({ createServerClient: () => ({ auth: { getClaims } }) }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ getAll: () => [{ name: "bb_test_vendor", value: `${uid}:aal1` }] }),
  headers: async () => new Headers(),
}));

const uid = "deaafafe-dfed-42ae-95b6-f7cb0b049ae2";
const email = "owner@example.test";
const staff = { id: "staff", authUserId: uid, email, displayName: "Test", role: "ADMIN" as const, isActive: true };
const seller = { type: "THIRD_PARTY", status: "APPROVED", isActive: true, slug: "shop" };
const member = { id: "member", authUserId: uid, email, sellerId: "seller", seller, role: "OWNER", isActive: true, credentialEpoch: 3, mfaState: "OPTIONAL" };
const staffMatch = vi.fn();
const vendorMatch = vi.fn();
const membership = vi.fn();
const auditFindMany = vi.fn();
const db = {
  staffMember: { findUnique: vi.fn(), findFirst: staffMatch, create: async () => staff },
  // The seller behind a sign-in is its membership that is not superseded (DR-223); any other look-up is the
  // check for a seller with the same identity.
  sellerMembership: {
    findFirst: (args: { where?: { supersededAt?: null } }) => (args.where?.supersededAt === null ? membership(args) : vendorMatch(args)),
  },
  $transaction: (fn: (tx: unknown) => unknown) => fn(db),
  $executeRaw: async () => 1,
  auditEvent: { create: async () => ({}), findMany: auditFindMany },
};

const revocation = (credentialEpoch: number, agoMs: number) => {
  const at = new Date(Date.now() - agoMs);
  return { afterSummary: { credentialEpoch, revokedAt: at.toISOString() }, occurredAt: at };
};

function auth(persona: "staff" | "vendor", methods: string) {
  return { cookies: { getAll: () => [] }, headers: new Headers({ [`x-test-${persona}`]: `${uid}:${methods}` }) };
}

beforeEach(() => {
  for (const [key, value] of Object.entries({
    APP_ENV: "test", APP_ORIGIN: "https://shop.example", STAFF_AUTH_PROVIDER: "test",
    DATABASE_URL: "postgres://localhost:55346/beautybox_test", DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    TOKEN_HASH_SECRET: "t".repeat(40), WORKER_SECRET: "w".repeat(40),
    PAYMENT_PROVIDER: "fake", ROUTING_PROVIDER: "fake", SMS_PROVIDER: "disabled",
  })) vi.stubEnv(key, value);
  resetServerEnvForTests();
  db.staffMember.findUnique.mockResolvedValue(staff);
  membership.mockResolvedValue(member);
  staffMatch.mockResolvedValue(null);
  vendorMatch.mockResolvedValue(null);
  // The provider finished revoking this owner's epoch-3 credentials a minute ago.
  auditFindMany.mockResolvedValue([revocation(3, 60_000)]);
  setDbForTests(db as unknown as Db);
});

afterEach(() => {
  setDbForTests(undefined);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetServerEnvForTests();
});

describe("verified session methods", () => {
  it("extracts only signed method entries and normalizes them", async () => {
    const verifier = new SupabaseStaffVerifier("https://auth.example", "public");
    getClaims.mockResolvedValueOnce({ data: { claims: {
      sub: uid, aal: "aal2", session_id: "session", amr: [null, "oauth", { method: 9 }, { method: "PASSWORD" }, { method: "totp" }],
    } } });
    await expect(verifier.verify(auth("staff", "aal1"))).resolves.toMatchObject({ sessionId: "session", amrMethods: ["password", "totp"] });
    getClaims.mockResolvedValueOnce({ data: { claims: { sub: uid, aal: "aal2" } } });
    await expect(verifier.verify(auth("staff", "aal2"))).resolves.toMatchObject({
      amrMethods: [], passwordVerifiedAt: null, totpVerifiedAt: null,
    });
  });

  it("keeps the latest valid Unix timestamp for each signed factor independently", async () => {
    const verifier = new SupabaseStaffVerifier("https://auth.example", "public");
    const verify = (amr: unknown[]) => {
      getClaims.mockResolvedValueOnce({ data: { claims: { sub: uid, aal: "aal2", amr } } });
      return verifier.verify(auth("vendor", "aal2"));
    };
    const invalid = [
      { method: "password", timestamp: "1800000010" }, { method: "totp", timestamp: Infinity },
      { method: "totp", timestamp: Number.MAX_VALUE }, { method: "password", timestamp: NaN },
    ];
    await expect(verify(invalid)).resolves.toMatchObject({ passwordVerifiedAt: null, totpVerifiedAt: null });
    await expect(verify([
      { method: " PASSWORD ", timestamp: 1800000002 }, { method: "password", timestamp: 1800000001 },
      { method: "totp", timestamp: 1800000003 }, { method: "TOTP", timestamp: 1800000004 },
      ...invalid,
    ])).resolves.toMatchObject({
      passwordVerifiedAt: new Date(1800000002000), totpVerifiedAt: new Date(1800000004000),
    });
  });

  it.each(["aal2", "aal2:password,totp"])("allows staff with both factors via %s", async (methods) => {
    await expect(requireStaff(auth("staff", methods))).resolves.toMatchObject({ staffId: "staff" });
  });

  it.each(["aal1", "aal1:password,totp", "aal2:oauth", "aal2:recovery", "aal2:totp", "aal2:password", "aal2:"])("denies staff with %s", async (methods) => {
    await expect(requireStaff(auth("staff", methods))).rejects.toMatchObject({ httpStatus: methods.startsWith("aal1") ? 403 : 401 });
  });

  it("sends recovery sessions to fresh sign-in instead of an aal2 MFA redirect loop", async () => {
    await expect(resolveStaff(auth("staff", "aal1:recovery"))).resolves.toEqual({ kind: "SIGNED_OUT" });
    await expect(resolveStaff(auth("staff", "aal2:recovery,totp"))).resolves.toEqual({ kind: "SIGNED_OUT" });
    await expect(resolveStaff(auth("staff", "aal1:password"))).resolves.toMatchObject({ kind: "MFA_REQUIRED" });
  });
});

describe("vendor identity", () => {
  it("uses the signed session ID and ignores test headers outside the test provider", async () => {
    vi.stubEnv("STAFF_AUTH_PROVIDER", "supabase");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://auth.example");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "public");
    const claims = { sub: uid, aal: "aal1", session_id: "signed-session", amr: [{ method: "password" }] };
    const input = auth("vendor", "aal2");
    getClaims.mockResolvedValueOnce({ data: { claims } });
    await expect(requireEligibleVendorContext(input)).resolves.toMatchObject({ sessionId: "signed-session", aal: "aal1" });
    for (const invalid of [{ session_id: null }, { is_anonymous: true }, { amr: [{ method: "oauth" }] }]) {
      getClaims.mockResolvedValueOnce({ data: { claims: { ...claims, ...invalid } } });
      await expect(requireEligibleVendorContext(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
  });

  it("rechecks the vendor page cookie and redirects when MFA becomes mandatory", async () => {
    await expect(vendorPageAccess()).resolves.toMatchObject({ kind: "OK", vendor: { sellerId: "seller" } });
    membership.mockResolvedValue({ ...member, mfaState: "VERIFIED_REQUIRED" });
    await expect(vendorPageAccess()).rejects.toMatchObject({ digest: expect.stringContaining("/vendor/mfa") });
  });

  it("derives the tenant from membership, hashes request details and accepts a test cookie", async () => {
    const req = new NextRequest("https://shop.example/api/v1/vendor/me?sellerId=other", { headers: {
      cookie: `bb_test_vendor=${uid}:aal1`, "x-seller-id": "other", "x-forwarded-for": "192.0.2.1", "user-agent": "agent",
    } });
    const ctx = await vendorFrom(req);
    expect(ctx).toMatchObject({
      authUserId: uid, email, membershipId: "member", sellerId: "seller", role: "OWNER", mfaState: "OPTIONAL",
      sellerStatus: "APPROVED", sellerSlug: "shop", sessionId: expect.any(String), credentialEpoch: 3,
      aal: "aal1", amrMethods: ["password"], ipHash: expect.stringMatching(/^[a-f0-9]{64}$/), userAgentHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(ctx.ipHash).not.toBe(ctx.userAgentHash);
    req.headers.set("x-test-vendor", `${uid}:aal2:oauth`);
    await expect(vendorFrom(req)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    req.headers.delete("x-test-vendor");
    vi.stubEnv("STAFF_AUTH_PROVIDER", "disabled");
    resetServerEnvForTests();
    await expect(vendorFrom(req)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it.each(["aal1:oauth", "aal2:otp,totp", "aal1:anonymous", "aal2:"])("rejects %s without password proof", async (methods) => {
    await expect(requireEligibleVendorContext(auth("vendor", methods))).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it.each([
    ["OPTIONAL", "aal1", "OK"], ["VERIFIED_REQUIRED", "aal1:password,totp", "MFA_REQUIRED"],
    ["VERIFIED_REQUIRED", "aal2:password", "MFA_REQUIRED"], ["VERIFIED_REQUIRED", "aal2", "OK"],
    ["RECOVERY_PENDING", "aal2", "MFA_REQUIRED"],
  ])("checks %s against %s", async (mfaState, methods, kind) => {
    membership.mockResolvedValue({ ...member, mfaState });
    await expect(resolveVendor(auth("vendor", methods))).resolves.toMatchObject({ kind });
  });

  describe("after a two-step reset", () => {
    const at = (value: Date | number) => String(typeof value === "number" ? value : value.getTime());
    const withProof = (methods: string, proofAt: string) => {
      const input = auth("vendor", methods);
      input.headers.set("x-test-vendor-auth-at", proofAt);
      return input;
    };
    const recovery = { allowRecoveryEnrollment: true };

    it("needs no revocation record before the first reset", async () => {
      membership.mockResolvedValue({ ...member, mfaState: "VERIFIED_REQUIRED", credentialEpoch: 1 });
      auditFindMany.mockResolvedValue([]);
      await expect(resolveVendor(auth("vendor", "aal2"))).resolves.toMatchObject({ kind: "OK" });
    });

    it("keeps a recovered owner out until the provider revocation is recorded", async () => {
      membership.mockResolvedValue({ ...member, mfaState: "VERIFIED_REQUIRED", credentialEpoch: 3 });
      auditFindMany.mockResolvedValue([]);
      await expect(resolveVendor(auth("vendor", "aal2"))).resolves.toEqual({ kind: "MFA_REQUIRED" });
      expect(auditFindMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ entityType: "SellerMembership", entityId: "member", action: "VENDOR_MFA_REVOKED" }),
      }));
    });

    it("denies a recovered owner's session that signed in at or before the revocation", async () => {
      membership.mockResolvedValue({ ...member, mfaState: "VERIFIED_REQUIRED", credentialEpoch: 3 });
      const revoked = new Date(Date.now() - 60_000);
      auditFindMany.mockResolvedValue([{ afterSummary: { credentialEpoch: 3, revokedAt: revoked.toISOString() }, occurredAt: revoked }]);
      for (const proof of [at(revoked), at(revoked.getTime() - 5_000)]) {
        await expect(resolveVendor(withProof("aal2", proof))).resolves.toEqual({ kind: "MFA_REQUIRED" });
      }
      await expect(resolveVendor(withProof("aal2", at(revoked.getTime() + 1)))).resolves.toMatchObject({ kind: "OK" });
    });

    it("uses the latest valid revocation and falls back to the audit time for an unreadable one", async () => {
      membership.mockResolvedValue({ ...member, mfaState: "VERIFIED_REQUIRED", credentialEpoch: 3 });
      const early = new Date(Date.now() - 120_000);
      const late = new Date(Date.now() - 60_000);
      auditFindMany.mockResolvedValue([
        { afterSummary: { credentialEpoch: 3, revokedAt: early.toISOString() }, occurredAt: early },
        { afterSummary: { credentialEpoch: 3, revokedAt: "not a date" }, occurredAt: late },
      ]);
      await expect(resolveVendor(withProof("aal2", at(late.getTime() - 1)))).resolves.toEqual({ kind: "MFA_REQUIRED" });
      await expect(resolveVendor(withProof("aal2", at(late.getTime() + 1)))).resolves.toMatchObject({ kind: "OK" });
    });

    it("admits recovery enrolment only for the enrolment endpoint, after the revocation, with fresh proof", async () => {
      membership.mockResolvedValue({ ...member, mfaState: "RECOVERY_PENDING", credentialEpoch: 3 });
      await expect(resolveVendor(auth("vendor", "aal2"))).resolves.toEqual({ kind: "MFA_REQUIRED" });
      await expect(resolveVendor(auth("vendor", "aal2"), recovery)).resolves.toMatchObject({ kind: "OK" });
      auditFindMany.mockResolvedValue([]);
      await expect(resolveVendor(auth("vendor", "aal2"), recovery)).resolves.toEqual({ kind: "MFA_REQUIRED" });
      const revoked = new Date(Date.now() - 60_000);
      auditFindMany.mockResolvedValue([{ afterSummary: { credentialEpoch: 3, revokedAt: revoked.toISOString() }, occurredAt: revoked }]);
      await expect(resolveVendor(withProof("aal2", at(revoked)), recovery)).resolves.toEqual({ kind: "MFA_REQUIRED" });
    });
  });

  it.each(["DRAFT", "REJECTED", "PENDING_APPROVAL", "CLOSED", "SUSPENDED"])("restricts %s access", async (status) => {
    membership.mockResolvedValue({ ...member, seller: { ...seller, status, isActive: false } });
    const input = auth("vendor", "aal1");
    await expect(requireEligibleVendorContext(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const result = requireEligibleVendorContext(input, { allowDraft: status !== "PENDING_APPROVAL", allowPending: status === "PENDING_APPROVAL" });
    if (["CLOSED", "SUSPENDED"].includes(status)) await expect(result).rejects.toMatchObject({ code: "FORBIDDEN" });
    else await expect(result).resolves.toMatchObject({ sellerStatus: status });
  });

  it.each([{ isActive: false }, { seller: { ...seller, type: "FIRST_PARTY" } }, { seller: { ...seller, isActive: false } }])("denies ineligible membership %j", async (change) => {
    membership.mockResolvedValue({ ...member, ...change });
    await expect(requireEligibleVendorContext(auth("vendor", "aal2"))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("denies a vendor who also holds a staff identity", async () => {
    staffMatch.mockResolvedValue(staff);
    await expect(requireEligibleVendorContext(auth("vendor", "aal2"))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("denies staff access on a conflicting membership even with valid MFA", async () => {
    vendorMatch.mockResolvedValue(member);
    await expect(requireStaff(auth("staff", "aal2"))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses to grant staff access to a vendor", async () => {
    db.staffMember.findUnique.mockResolvedValue(null);
    vendorMatch.mockResolvedValue(member);
    await expect(grantStaffMembership({ ...staff, reason: "test" })).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });
});

describe("Turnstile", () => {
  it("requires both keys only for Cloudflare", () => {
    expect(serverEnv().TURNSTILE_PROVIDER).toBe("fake");
    vi.stubEnv("TURNSTILE_PROVIDER", "cloudflare");
    resetServerEnvForTests();
    expect(serverEnv).toThrow(/TURNSTILE_SECRET_KEY/);
    vi.stubEnv("TURNSTILE_SECRET_KEY", "test-only");
    expect(serverEnv).toThrow(/NEXT_PUBLIC_TURNSTILE_SITE_KEY/);
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "public");
    expect(serverEnv().TURNSTILE_PROVIDER).toBe("cloudflare");
  });

  it("allows production boot, keeps private areas out of robots and refuses fake verification", async () => {
    for (const [key, value] of Object.entries({
      APP_ENV: "production", STAFF_AUTH_PROVIDER: "disabled", ROUTING_PROVIDER: "bands", PAYMENT_PROVIDER: "pawapay",
      PAWAPAY_MODE: "production", PAWAPAY_API_TOKEN: "test-only", DATABASE_SSL: "verify", DATABASE_SSL_CA: "fake-ca",
      MEDIA_STORAGE: "supabase", NEXT_PUBLIC_SUPABASE_URL: "https://auth.example", SUPABASE_SECRET_KEY: "test-only",
    })) vi.stubEnv(key, value);
    expect(serverEnv().APP_ENV).toBe("production");
    await expect(robots()).resolves.toMatchObject({ rules: { disallow: ["/staff", "/vendor", "/api/", "/login", "/account", "/orders"] } });
    expect(turnstileAdapter).toThrow(/Turnstile/);
  });

  it("uses an explicit test token only", async () => {
    const verifier = turnstileAdapter();
    await expect(verifier.verify({ token: "invalid", expectedAction: "vendor_signup" })).resolves.toBe(false);
    await expect(verifier.verify({ token: "test-pass", expectedAction: "vendor_signup" })).resolves.toBe(true);
  });

  it("fails closed on transport errors and invalid provider responses", async () => {
    const verifier = new CloudflareTurnstileVerifier("test-only", "https://shop.example");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response("not JSON"))
      .mockResolvedValueOnce(Response.json({ success: true, hostname: "shop.example", action: "login" }, { status: 503 })));
    for (let i = 0; i < 3; i++) {
      await expect(verifier.verify({ token: "token", expectedAction: "login" })).resolves.toBe(false);
    }
  });

  it.each([
    [true, "shop.example", "vendor_signup", true], [false, "shop.example", "vendor_signup", false],
    ["true", "shop.example", "vendor_signup", false], [true, "evil.example", "vendor_signup", false],
    [true, "shop.example", "login", false],
  ] as const)("binds success %s, host %s and action %s", async (success, hostname, action, expected) => {
    vi.stubGlobal("fetch", async () => Response.json({ success, hostname, action }));
    const verifier = new CloudflareTurnstileVerifier("test-only", "https://shop.example");
    await expect(verifier.verify({ token: "token", expectedAction: "vendor_signup", remoteIp: "192.0.2.1" })).resolves.toBe(expected);
  });
});
