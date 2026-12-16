import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { bundle } from "../../scripts/pwa-build";
import {
  VENDOR_CACHE_PREFIX,
  VENDOR_SCOPE,
  VENDOR_WORKER_PATH,
  inVendorScope,
  vendorOfflineHtml,
  vendorPath,
  vendorPushMessage,
  vendorRequestKind,
  vendorSupportPhone,
} from "@/pwa/vendor-policy";
import { handleVendorPush, openVendorPush } from "@/pwa/vendor-worker-push";

// The seller app's worker (/vendor/sw.js, scope /vendor) is isolated from the shopper app: it
// keeps only its own hashed offline screen, never a seller page, API answer, RSC payload or photo.

const origin = "https://shop.example";
const kind = (path: string, mode: RequestMode = "navigate", headers: Record<string, string> = {}) =>
  vendorRequestKind(new URL(path, origin), new Headers(headers), mode);
const HASH = "0123456789abcdef";

describe("vendor worker request policy", () => {
  it("never caches vendor pages, API, RSC or media", () => {
    const cases: [string, RequestMode, Record<string, string>][] = [
      ["/vendor", "navigate", {}],
      ["/vendor/settings", "navigate", {}],
      ["/vendor/sign-in", "navigate", {}],
      ["/vendor/mfa", "navigate", {}],
      ["/vendor/reset-password", "navigate", {}],
      ["/api/v1/vendor/onboarding", "cors", {}],
      ["/api/v1/vendor/onboarding", "navigate", {}],
      ["/vendor?_rsc=1", "cors", {}],
      ["/vendor?_rsc=1", "navigate", {}],
      ["/vendor/settings", "cors", { RSC: "1" }],
      ["/vendor/settings", "navigate", { RSC: "1" }],
      ["/media/products/x.webp", "no-cors", {}],
      ["/media/products/x.webp", "navigate", {}],
      ["/vendor/settings", "cors", {}],
      ["/vendor/sw.js", "same-origin", {}],
    ];
    for (const [path, mode, headers] of cases) {
      const result = kind(path, mode, headers);
      expect(["NEVER_CACHE", "NAVIGATION"], `${path} (${mode})`).toContain(result);
      expect(result, `${path} (${mode})`).not.toBe("SHELL_ASSET");
    }
    // Only plain document loads inside the scope fall back to the offline screen.
    expect(kind("/vendor")).toBe("NAVIGATION");
    expect(kind("/vendor/settings")).toBe("NAVIGATION");
    expect(kind("/vendor/settings", "cors")).toBe("NEVER_CACHE");
    expect(kind("/vendor?_rsc=1")).toBe("NEVER_CACHE");
    expect(kind("/vendor/settings", "navigate", { RSC: "1" })).toBe("NEVER_CACHE");
    expect(kind("/api/v1/vendor/onboarding")).toBe("NEVER_CACHE");
    expect(kind("/media/products/x.webp")).toBe("NEVER_CACHE");
  });

  it("only hashed vendor shell files are shell assets", () => {
    expect(kind(`/pwa/vendor-offline-${HASH}.js`, "no-cors")).toBe("SHELL_ASSET");
    expect(kind(`/pwa/vendor-offline-${HASH}.css`, "no-cors")).toBe("SHELL_ASSET");
    for (const path of [
      `/pwa/vendor-offline-${HASH}.js?v=1`,
      `/pwa/vendor-offline-${HASH}.html`,
      `/pwa/vendor-offline-${HASH.toUpperCase()}.js`,
      "/pwa/vendor-offline-123.js",
      `/pwa/offline-${HASH}.js`,
      "/pwa/icon-192.png",
      "/pwa/vendor.webmanifest",
      "/shop-worker.js",
      "/_next/static/chunks/app.js",
      `/vendor/pwa/vendor-offline-${HASH}.js`,
    ])
      expect(kind(path, "no-cors"), path).toBe("NEVER_CACHE");
  });

  it("accepts only /vendor and paths under /vendor/, never a look-alike prefix", () => {
    expect(VENDOR_SCOPE).toBe("/vendor");
    expect(VENDOR_WORKER_PATH).toBe("/vendor/sw.js");
    expect(VENDOR_CACHE_PREFIX).toBe("bb-vendor-");
    for (const path of ["/vendor", "/vendor/", "/vendor/settings", "/vendor/kyc"]) {
      expect(inVendorScope(path), path).toBe(true);
      expect(kind(path), path).toBe("NAVIGATION");
    }
    for (const path of ["/vendorx", "/vendor-foo", "/vendor.json", "/vendors", "/", "/sell", "/staff", "/VENDOR"]) {
      expect(inVendorScope(path), path).toBe(false);
      expect(kind(path), path).toBe("NEVER_CACHE");
    }
  });

  it("keeps only the public business phone number for the offline screen", () => {
    expect(vendorSupportPhone("+250 788 000 111")).toBe("+250788000111");
    expect(vendorSupportPhone("0788-000-111")).toBe("0788000111");
    expect(vendorSupportPhone("(+250) 788 000 111")).toBe("+250788000111");
    for (const value of [
      null,
      undefined,
      "",
      "1234",
      "+250 788 000 111 ext 5",
      "seller@example.test",
      "https://wa.me/250788000111",
      "+250788000111\"><script>",
      "1".repeat(16),
      250788000111,
      { phone: "+250788000111" },
    ])
      expect(vendorSupportPhone(value), String(value)).toBeNull();
  });

  it("renders a static offline screen with no inline code or styles", () => {
    const shell = `/pwa/vendor-offline-${HASH}`;
    const withContact = vendorOfflineHtml(shell, "+250788000111");
    const text = withContact.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toContain("No internet connection. Check mobile data and tap Try again.");
    expect(withContact).toMatch(/<button[^>]*type="button"[^>]*>Try again<\/button>/);
    expect(withContact).toContain('href="https://wa.me/250788000111"');
    expect(withContact).toContain('href="tel:+250788000111"');
    expect(withContact).toContain(`<link rel="stylesheet" href="${shell}.css">`);
    expect(withContact).toContain(`<script defer src="${shell}.js"></script>`);
    for (const html of [withContact, vendorOfflineHtml(shell, null)]) {
      expect(html).not.toMatch(/\sstyle=/i);
      expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/i);
      expect(html).not.toMatch(/\son[a-z]+=/i);
      expect(html).not.toMatch(/@/);
    }
    const without = vendorOfflineHtml(shell, null);
    expect(without).not.toContain("wa.me");
    expect(without).not.toContain("tel:");
    expect(vendorOfflineHtml(shell, "not a phone")).not.toContain("tel:");
  });
});

describe("vendor push", () => {
  it("opens only paths inside the seller app", () => {
    expect(vendorPath("/vendor")).toBe("/vendor");
    expect(vendorPath("/vendor/orders")).toBe("/vendor/orders");
    expect(vendorPath("/vendor/orders?tab=new")).toBe("/vendor/orders?tab=new");
    for (const value of [
      "/vendorx",
      "/vendor-foo/orders",
      "/vendor/../staff",
      "/vendor/%2e%2e/staff",
      "//evil.example/vendor",
      "/\\evil.example/vendor",
      "https://evil.example/vendor",
      "javascript:alert(1)",
      "vendor/orders",
      "/staff/orders",
      "",
      null,
      42,
    ])
      expect(vendorPath(value), String(value)).toBeNull();
  });

  it("shows only a title, a body and a /vendor path, and falls back to /vendor", () => {
    expect(vendorPushMessage({ title: "New order", body: "Open your orders.", path: "/vendor/orders", email: "x@example.test" })).toEqual({
      title: "New order",
      body: "Open your orders.",
      path: "/vendor/orders",
    });
    expect(vendorPushMessage({ title: "Shop approved", body: "You can start selling.", path: "https://evil.example/" })).toEqual({
      title: "Shop approved",
      body: "You can start selling.",
      path: "/vendor",
    });
    for (const value of [null, "text", {}, { title: "", body: "x", path: "/vendor" }, { title: "x", body: 3 }, { title: "x".repeat(121), body: "x" }, { title: "x", body: "x".repeat(501) }])
      expect(vendorPushMessage(value), JSON.stringify(value)).toBeNull();
  });

  it("the worker shows the notification and opens the seller app on a tap", async () => {
    const showNotification = vi.fn();
    const openWindow = vi.fn();
    const worker = {
      registration: { showNotification },
      clients: { openWindow, matchAll: vi.fn(async () => []) },
      location: { origin },
    } as unknown as ServiceWorkerGlobalScope;
    const push = (payload: unknown) =>
      handleVendorPush({ data: { json: () => payload } } as unknown as PushEvent, worker);
    await push({ kind: "PAYMENT", orderId: "x" });
    await push("not json shape");
    await handleVendorPush({ data: { json: () => { throw new Error("bad"); } } } as unknown as PushEvent, worker);
    await handleVendorPush({ data: null } as unknown as PushEvent, worker);
    expect(showNotification).not.toHaveBeenCalled();
    await push({ title: "Shop approved", body: "You can start selling.", path: "/vendor/orders", phone: "+250788000111" });
    expect(showNotification).toHaveBeenCalledExactlyOnceWith("Shop approved", {
      body: "You can start selling.",
      icon: "/pwa/icon-192.png",
      lang: "en",
      data: { path: "/vendor/orders" },
    });
    const close = vi.fn();
    const tap = (path: unknown) =>
      openVendorPush({ notification: { close, data: { path } } } as unknown as NotificationEvent, worker);
    await tap("/vendor/orders");
    expect(openWindow).toHaveBeenLastCalledWith(origin + "/vendor/orders");
    await tap("/vendorx");
    expect(openWindow).toHaveBeenLastCalledWith(origin + "/vendor");
    await tap("https://evil.example/vendor");
    expect(openWindow).toHaveBeenLastCalledWith(origin + "/vendor");
    expect(close).toHaveBeenCalledTimes(3);
  });

  it("focuses an open seller window instead of opening another", async () => {
    const navigate = vi.fn(async () => undefined);
    const focus = vi.fn(async () => undefined);
    const openWindow = vi.fn();
    const client = { url: origin + "/vendor/settings", navigate, focus };
    const shop = { url: origin + "/vendorx", navigate: vi.fn(), focus: vi.fn() };
    const worker = {
      clients: { openWindow, matchAll: vi.fn(async () => [shop, client]) },
      location: { origin },
    } as unknown as ServiceWorkerGlobalScope;
    await openVendorPush({ notification: { close: vi.fn(), data: { path: "/vendor/orders" } } } as unknown as NotificationEvent, worker);
    expect(navigate).toHaveBeenCalledWith(origin + "/vendor/orders");
    expect(focus).toHaveBeenCalled();
    expect(shop.navigate).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });
});

describe("vendor worker bundle", () => {
  const texts = () => {
    const built = new TextDecoder().decode(bundle("src/pwa/vendor-worker.ts", { __VENDOR_SHELL__: JSON.stringify(HASH) }));
    const onDisk = existsSync("public/vendor/sw.js") ? [readFileSync("public/vendor/sw.js", "utf8")] : [];
    return [built, ...onDisk];
  };

  it("uses no shopper cache or database names", () => {
    for (const text of texts()) {
      expect(text).not.toContain("bb-public-");
      expect(text).not.toContain("beautybox-shop");
      expect(text).not.toContain("/api/v1/mobile-app");
      expect(text).not.toContain("shop-worker");
      expect(text).not.toContain("indexedDB");
      // A shopper rollback message must never remove the seller app.
      expect(text).not.toContain("unregister");
      expect(text).toContain("bb-vendor-");
    }
  });

  it("the manifest installs the seller app at /vendor only", () => {
    const manifest = JSON.parse(readFileSync("public/pwa/vendor.webmanifest", "utf8"));
    expect(manifest).toMatchObject({
      id: "/vendor",
      start_url: "/vendor",
      scope: "/vendor",
      display: "standalone",
      name: "BeautyBOX Seller",
    });
    expect(manifest.icons.map((icon: { src: string }) => icon.src)).toEqual(["/pwa/icon-192.png", "/pwa/icon-512.png", "/pwa/maskable.png"]);
  });
});
