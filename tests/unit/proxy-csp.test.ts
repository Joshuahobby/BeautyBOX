import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

vi.mock("@supabase/ssr", () => ({
  createServerClient: (_url: string, _key: string, { cookies }: { cookies: { setAll(values: { name: string; value: string }[]): void } }) => ({
    auth: { getClaims: async () => cookies.setAll([{ name: "session", value: "rotated" }]) },
  }),
}));

// The production CSP the proxy sends (DR-039, DR-041): product photos may load from the
// public media origin on every page. Auth and Turnstile connections are route-specific.

const KEYS = ["MEDIA_STORAGE", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "NEXT_PUBLIC_MEDIA_BASE_URL", "SUPABASE_PUBLIC_MEDIA_BUCKET", "APP_ORIGIN"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  vi.unstubAllEnvs();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function set(values: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { APP_ORIGIN: "https://shop.example" }, values);
}

async function csp(path: string): Promise<Record<string, string>> {
  const res = await proxy(new NextRequest(`https://shop.example${path}`));
  const header = res.headers.get("content-security-policy") ?? "";
  return Object.fromEntries(
    header
      .split(";")
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => [d.split(" ")[0]!, d.slice(d.indexOf(" ") + 1)]),
  );
}

describe("content security policy from the proxy", () => {
  it.each(["/sell", "/vendor", "/staff"])("passes fresh session cookies to the page and browser on %s", async (path) => {
    set({ NEXT_PUBLIC_SUPABASE_URL: "https://abc.supabase.co", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "public" });
    vi.stubEnv("STAFF_AUTH_PROVIDER", "supabase");
    const request = () => new NextRequest(`https://shop.example${path}`, { headers: { cookie: "session=old" } });
    const response = await proxy(request());
    expect(response.cookies.get("session")?.value).toBe("rotated");
    expect(response.headers.get("x-middleware-request-cookie")).toContain("session=rotated");
    vi.stubEnv("STAFF_AUTH_PROVIDER", "test");
    expect((await proxy(request())).cookies.get("session")).toBeUndefined();
  });

  it.each(["/sell", "/sell/onboarding", "/vendor", "/vendor/sign-in"])("limits Turnstile on %s to scripts, frames and connections", async (path) => {
    set({ NEXT_PUBLIC_SUPABASE_URL: "https://abc.supabase.co" });
    const policy = await csp(path);
    expect(Object.keys(policy).filter((key) => policy[key]!.includes("https://challenges.cloudflare.com")).sort())
      .toEqual(["connect-src", "frame-src", "script-src"]);
    expect(policy["script-src"]).toContain("'strict-dynamic'");
    expect(policy["connect-src"]).toContain("https://abc.supabase.co");
    expect(Object.values(policy).join(" ")).not.toContain("'unsafe-inline'");
    const res = await proxy(new NextRequest(`https://shop.example${path}`));
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each(["/", "/staff/vendors", "/seller", "/vendors"])("keeps Turnstile off %s", async (path) => {
    set({ NEXT_PUBLIC_SUPABASE_URL: "https://abc.supabase.co" });
    const policy = await csp(path);
    expect(Object.values(policy).join(" ")).not.toContain("challenges.cloudflare.com");
    expect(policy["connect-src"]).toBe(path.startsWith("/staff") ? "'self' https://abc.supabase.co" : "'self'");
  });

  // Shopper accounts (Phase 2 M4a, DR-199): private pages, but never a Supabase session surface.
  it.each(["/login", "/login/google/callback", "/account", "/account/addresses", "/orders", "/orders/3f0f8e0a-0000-4000-8000-000000000000"])(
    "keeps %s private, out of search and away from the Supabase session", async (path) => {
      set({ NEXT_PUBLIC_SUPABASE_URL: "https://abc.supabase.co", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "public" });
      vi.stubEnv("STAFF_AUTH_PROVIDER", "supabase");
      const response = await proxy(new NextRequest(`https://shop.example${path}`, { headers: { cookie: "session=seller" } }));
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(response.cookies.get("session")).toBeUndefined();
      expect(response.headers.get("x-middleware-request-cookie") ?? "").not.toContain("rotated");
      expect((await csp(path))["connect-src"]).not.toContain("supabase");
    });

  it("allows Turnstile on /login only among the shopper pages", async () => {
    set({ NEXT_PUBLIC_SUPABASE_URL: "https://abc.supabase.co" });
    const login = await csp("/login");
    expect(Object.keys(login).filter((key) => login[key]!.includes("https://challenges.cloudflare.com")).sort())
      .toEqual(["connect-src", "frame-src", "script-src"]);
    expect(login["connect-src"]).toBe("'self' https://challenges.cloudflare.com");
    for (const path of ["/account", "/orders", "/loginx", "/login-help"]) {
      expect(Object.values(await csp(path)).join(" "), path).not.toContain("challenges.cloudflare.com");
    }
  });

  it.each(["/shop", "/shops", "/shops/amina", "/products/test-serum", "/accounts", "/order-access", "/cart"])("leaves the headers of %s as they were", async (path) => {
    set({ NEXT_PUBLIC_SUPABASE_URL: "https://abc.supabase.co", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "public" });
    vi.stubEnv("STAFF_AUTH_PROVIDER", "supabase");
    const response = await proxy(new NextRequest(`https://shop.example${path}`, { headers: { cookie: "session=old" } }));
    expect(response.headers.get("cache-control")).toBeNull();
    expect(response.headers.get("x-robots-tag")).toBeNull();
    expect(response.cookies.get("session")).toBeUndefined();
    const policy = await csp(path);
    expect(policy["connect-src"]).toBe("'self'");
    expect(policy["frame-src"]).toBe("https://www.google.com");
  });

  it("Supabase storage: photos everywhere and staff connections only on the staff side of the shop", async () => {
    set({ MEDIA_STORAGE: "supabase", NEXT_PUBLIC_SUPABASE_URL: "https://abc.supabase.co" });
    const shop = await csp("/");
    expect(shop["img-src"]).toBe("'self' blob: data: https://abc.supabase.co");
    expect(shop["connect-src"]).toBe("'self'");
    const staff = await csp("/staff/catalog/new");
    expect(staff["img-src"]).toBe("'self' blob: data: https://abc.supabase.co");
    expect(staff["connect-src"]).toBe("'self' https://abc.supabase.co");
    expect(staff["style-src"]).toMatch(/^'self' 'nonce-[^']+'$/);
  });

  it("a configured media base (a CDN) replaces the Supabase origin for images", async () => {
    set({ MEDIA_STORAGE: "supabase", NEXT_PUBLIC_SUPABASE_URL: "https://abc.supabase.co", NEXT_PUBLIC_MEDIA_BASE_URL: "https://img.shop.example/photos" });
    const shop = await csp("/shop");
    expect(shop["img-src"]).toBe("'self' blob: data: https://img.shop.example");
    expect(shop["connect-src"]).toBe("'self'");
    expect((await csp("/shop-worker.js"))["connect-src"]).toBe("'self' https://img.shop.example/photos/");
  });

  it("local storage adds no image origin", async () => {
    set({ MEDIA_STORAGE: "local" });
    expect((await csp("/"))["img-src"]).toBe("'self' blob: data:");
  });

  // The service workers are static scripts: no session refresh, no Turnstile, no private no-store.
  async function workerResponse(path: string) {
    set({ NEXT_PUBLIC_SUPABASE_URL: "https://abc.supabase.co", NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "public" });
    vi.stubEnv("STAFF_AUTH_PROVIDER", "supabase");
    const response = await proxy(new NextRequest(`https://shop.example${path}`, { headers: { cookie: "session=old" } }));
    const policy = await csp(path);
    return { response, policy };
  }
  async function staticHeaders(source: string) {
    const config = (await import("../../next.config")).default("phase-test");
    const rules = (await config.headers!()).filter((rule) => rule.source === source);
    expect(rules).toHaveLength(1);
    return Object.fromEntries(rules[0]!.headers.map((header) => [header.key, header.value]));
  }

  it("/vendor/sw.js gets worker headers, not the auth-surface no-store or session refresh", async () => {
    const { response, policy } = await workerResponse("/vendor/sw.js");
    expect(response.cookies.get("session")).toBeUndefined();
    expect(response.headers.get("x-middleware-request-cookie") ?? "").not.toContain("rotated");
    expect(response.headers.get("cache-control")).toBeNull();
    expect(Object.values(policy).join(" ")).not.toContain("challenges.cloudflare.com");
    expect(policy["connect-src"]).toBe("'self'");
    expect(await staticHeaders("/vendor/sw.js")).toEqual({
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "Service-Worker-Allowed": "/vendor",
      "Content-Type": "application/javascript; charset=utf-8",
    });
    // Every other seller path is still an auth surface.
    for (const path of ["/vendor/sw.json", "/vendor/sw.js/x", "/vendor/settings"]) {
      const other = await proxy(new NextRequest(`https://shop.example${path}`));
      expect(other.headers.get("cache-control"), path).toBe("private, no-store");
    }
  });

  it("/shop-worker.js headers are unchanged", async () => {
    const { response, policy } = await workerResponse("/shop-worker.js");
    expect(response.cookies.get("session")).toBeUndefined();
    expect(response.headers.get("cache-control")).toBeNull();
    expect(policy["connect-src"]).toBe("'self'");
    expect(await staticHeaders("/shop-worker.js")).toEqual({
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "Service-Worker-Allowed": "/",
    });
  });

  it("marks non-canonical hosts (such as staging) as noindex while keeping the canonical origin indexable", async () => {
    set({ APP_ORIGIN: "https://beautyboxmarket.com", MEDIA_STORAGE: "local" });
    const main = await proxy(new NextRequest("https://beautyboxmarket.com/shop", { headers: { host: "beautyboxmarket.com" } }));
    expect(main.headers.get("x-robots-tag")).toBeNull();
    const staging = await proxy(new NextRequest("https://staging.beautyboxmarket.com/shop", { headers: { host: "staging.beautyboxmarket.com" } }));
    expect(staging.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });
});
