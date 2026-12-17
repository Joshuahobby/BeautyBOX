import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import VendorMfaPage from "@/app/vendor/(auth)/mfa/page";
import VendorResetPasswordPage from "@/app/vendor/(auth)/reset-password/page";

// Run the opening effects with a synthetic browser and provider. No live auth client is created.
const { effects, replace, setStage, auth } = vi.hoisted(() => ({
  effects: [] as (() => void)[],
  replace: vi.fn(),
  setStage: vi.fn(),
  auth: {
    initialize: vi.fn(async () => {
      window.location.href = "http://localhost/vendor/reset-password";
      return { error: null };
    }),
    getUser: vi.fn(async () => ({ data: { user: { email: "seller@example.test" } } })),
    updateUser: vi.fn(),
    mfa: {
      listFactors: vi.fn(async () => ({ data: { totp: [], all: [{ status: "unverified", id: "pending" }] } })),
      getAuthenticatorAssuranceLevel: vi.fn(async () => ({ data: { currentLevel: "aal1" } })),
      enroll: vi.fn(), unenroll: vi.fn(), challengeAndVerify: vi.fn(),
    },
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
vi.mock("@/lib/supabase-browser", () => ({ vendorAuthClient: () => ({ auth }) }));
vi.mock("@/components/vendor/VendorAuthFrame", () => ({ VendorAuthFrame: () => null }));
vi.mock("react", async importOriginal => ({
  ...await importOriginal<typeof import("react")>(),
  useState: (initial: unknown) => [initial, setStage],
  useEffect: (effect: () => void) => effects.push(effect),
}));

function open(page: typeof VendorMfaPage, response: Response) {
  vi.stubGlobal("fetch", vi.fn(async () => response));
  vi.stubGlobal("window", {
    location: { href: "http://localhost/vendor/reset-password?code=synthetic" },
    history: { replaceState: vi.fn() },
  });
  renderToStaticMarkup(createElement(page));
  for (const effect of effects.splice(0)) effect();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([["USE_GOOGLE", "use-google"], ["USE_PASSWORD", "use-password"]])("stops before any provider operation on %s", async (reason, target) => {
  open(VendorMfaPage, Response.json({ reason, code: "FORBIDDEN", message: "Wrong method" }, { status: 403 }));
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/vendor/sign-in?error=" + target));
  expect(auth.getUser).not.toHaveBeenCalled();
  for (const operation of Object.values(auth.mfa)) expect(operation).not.toHaveBeenCalled();
});

it("a Google recovery session never reaches the password form or changes credentials", async () => {
  open(VendorResetPasswordPage, Response.json({ method: "GOOGLE" }));
  await vi.waitFor(() => expect(setStage).toHaveBeenCalledWith({ kind: "google" }));
  expect(setStage).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "choose" }));
  expect(auth.updateUser).not.toHaveBeenCalled();
});
