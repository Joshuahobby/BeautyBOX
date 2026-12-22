import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { bundle } from "../../scripts/pwa-build";
import {
  VENDOR_CACHE_PREFIX,
  VENDOR_SCOPE,
  VENDOR_WORKER_PATH,
  inVendorScope,
  vendorOfflineHtml,
  vendorContactMessage,
  vendorRequestKind,
  vendorSupportPhone,
} from "@/pwa/vendor-policy";
import { approvedVendorPush, approvedVendorPushPath, VENDOR_PUSH_COPY, VENDOR_PUSH_GENERIC } from "@/pwa/vendor-push-copy";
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

describe("vendor support-contact messages", () => {
  const set = { type: "BB_VENDOR_CONTACT", phone: "+250 788 000 111" };
  const clear = { type: "BB_VENDOR_CONTACT", phone: null };
  const sender = (path: string, type = "window", from = origin) => ({ url: from + path, type });

  it("accepts updates and removal only from seller windows", () => {
    for (const path of ["/vendor", "/vendor/", "/vendor/settings", "/vendor/sign-in?next=/vendor"]) {
      expect(vendorContactMessage(sender(path), origin, set), path).toEqual({ phone: "+250788000111" });
      expect(vendorContactMessage(sender(path), origin, clear), path).toEqual({ phone: null });
    }
  });

  it("ignores shopper, staff, look-alike, foreign and non-window senders and bad values", () => {
    for (const source of [
      sender("/"),
      sender("/shop"),
      sender("/sell"),
      sender("/staff/settings"),
      sender("/vendorx"),
      sender("/vendor-foo/settings"),
      sender("/vendor", "window", "https://evil.example"),
      sender("/vendor", "worker"),
      sender("/vendor", "sharedworker"),
      { url: "not a url", type: "window" },
      null,
      undefined,
    ])
      expect(vendorContactMessage(source, origin, set), JSON.stringify(source)).toBeNull();
    for (const data of [
      { type: "BB_DISABLE" },
      { type: "BB_VENDOR_CONTACT", phone: "seller@example.test" },
      { type: "BB_VENDOR_CONTACT", phone: "1234" },
      { type: "BB_VENDOR_CONTACT" },
      null,
      "BB_VENDOR_CONTACT",
    ])
      expect(vendorContactMessage(sender("/vendor"), origin, data), JSON.stringify(data)).toBeNull();
  });
});

describe("vendor push", () => {
  const leaks = ["seller@example.test", "123456", "+250788000111", "RWF 25,000", "BB-20261216-0042"];
  const recorder = () => {
    const showNotification = vi.fn();
    const worker = {
      registration: { showNotification },
      clients: { openWindow: vi.fn(), matchAll: vi.fn(async () => []) },
      location: { origin },
    } as unknown as ServiceWorkerGlobalScope;
    const push = (payload: unknown) => handleVendorPush({ data: { json: () => payload } } as unknown as PushEvent, worker);
    return { showNotification, push, worker };
  };
  const generic = {
    body: VENDOR_PUSH_GENERIC.body,
    icon: "/pwa/icon-192.png",
    lang: "en",
    data: { path: "/vendor" },
  };

  it("lists only approved seller events with fixed copy and fixed /vendor paths", () => {
    expect(Object.keys(VENDOR_PUSH_COPY).sort()).toEqual(
      [
        "VENDOR_APPROVED", "VENDOR_ONBOARDING_SUBMITTED", "VENDOR_ORDER_PAID", "VENDOR_ORDER_SLA_REMINDER",
        "VENDOR_PRODUCT_APPROVED", "VENDOR_PRODUCT_CHANGES_NEEDED",
        "VENDOR_PRODUCT_SUSPENDED", "VENDOR_REJECTED", "VENDOR_RESUMED", "VENDOR_SUSPENDED",
      ],
    );
    expect(Object.keys(VENDOR_PUSH_COPY)).not.toContain("VENDOR_STEP_UP_OTP");
    expect(Object.keys(VENDOR_PUSH_COPY)).not.toContain("VENDOR_MFA_RESET");
    // The copy reuses the seller e-mail's subject and first sentence for the same event.
    const source = readFileSync("src/modules/vendors/notifications.ts", "utf8");
    for (const [event, copy] of Object.entries(VENDOR_PUSH_COPY)) {
      const template = new RegExp(`${event}: \\["([^"]+)", "([^"]+)"\\]`).exec(source);
      expect(template, event).not.toBeNull();
      expect(copy.title, event).toBe(template![1]);
      expect(template![2]!.startsWith(copy.body), event).toBe(true);
      expect(copy.body, event).toMatch(/^[^.]+\.$/);
      expect(copy.path, event).toBe("/vendor");
      expect(inVendorScope(copy.path)).toBe(true);
    }
  });

  it("shows an approved entry exactly and nothing from the payload itself", async () => {
    const { showNotification, push } = recorder();
    const approved = VENDOR_PUSH_COPY.VENDOR_APPROVED;
    await push({ ...approved, email: "seller@example.test", orderId: "BB-1" });
    expect(showNotification).toHaveBeenCalledExactlyOnceWith(approved.title, {
      body: approved.body,
      icon: "/pwa/icon-192.png",
      lang: "en",
      data: { path: "/vendor" },
    });
  });

  it("personal data in the title, body or path never reaches the notification", async () => {
    const { showNotification, push } = recorder();
    const base = VENDOR_PUSH_COPY.VENDOR_APPROVED;
    const payloads: unknown[] = [];
    for (const leak of leaks) {
      payloads.push(
        { ...base, title: leak },
        { ...base, title: `${base.title} ${leak}` },
        { ...base, body: leak },
        { ...base, body: `${base.body} ${leak}` },
        { ...base, path: `/vendor/${encodeURIComponent(leak)}` },
        { ...base, path: `/vendor?ref=${encodeURIComponent(leak)}` },
        { title: leak, body: leak, path: `/vendor?code=${encodeURIComponent(leak)}` },
      );
    }
    payloads.push({ ...base, path: "/vendor/" }, { ...base, path: "/vendorx" }, { ...base, path: "https://evil.example/vendor" }, "text", null, 42);
    for (const payload of payloads) await push(payload);
    expect(showNotification).toHaveBeenCalledTimes(payloads.length);
    for (const call of showNotification.mock.calls) expect(call).toEqual([VENDOR_PUSH_GENERIC.title, generic]);
    const shown = JSON.stringify(showNotification.mock.calls);
    for (const leak of leaks) {
      expect(shown).not.toContain(leak);
      expect(shown).not.toContain(encodeURIComponent(leak));
    }
  });

  it("an empty or unreadable push shows the generic notice", async () => {
    const { showNotification, worker } = recorder();
    await handleVendorPush({ data: null } as unknown as PushEvent, worker);
    await handleVendorPush({ data: { json: () => { throw new Error("bad"); } } } as unknown as PushEvent, worker);
    expect(showNotification.mock.calls).toEqual([
      [VENDOR_PUSH_GENERIC.title, generic],
      [VENDOR_PUSH_GENERIC.title, generic],
    ]);
  });

  const tapWith = (windows: unknown[], openResult: unknown = {}) => {
    const openWindow = vi.fn(async () => openResult);
    const worker = {
      clients: { openWindow, matchAll: vi.fn(async () => windows) },
      location: { origin },
    } as unknown as ServiceWorkerGlobalScope;
    const close = vi.fn();
    const tap = (path: unknown) =>
      openVendorPush({ notification: { close, data: { path } } } as unknown as NotificationEvent, worker);
    return { openWindow, close, tap };
  };
  const windowAt = (url: string) => ({ url, navigate: vi.fn(async () => null), focus: vi.fn(async () => undefined) });

  it("never navigates an open window: other or stale pages stay as they are and a new window opens", async () => {
    const form = windowAt(origin + "/vendor/mfa");
    const sell = windowAt(origin + "/sell");
    const stale = windowAt(origin + "/vendor?step=2");
    const lookalike = windowAt(origin + "/vendorx");
    const foreign = windowAt("https://evil.example/vendor");
    const { openWindow, close, tap } = tapWith([form, sell, lookalike, foreign]);
    await tap("/vendor");
    expect(openWindow).toHaveBeenLastCalledWith(origin + "/vendor");
    for (const client of [form, sell, lookalike, foreign]) {
      expect(client.navigate).not.toHaveBeenCalled();
      expect(client.focus).not.toHaveBeenCalled();
    }
    // Untrusted click data falls back to /vendor; a window already there is focused, not reloaded.
    const again = tapWith([form, stale]);
    await again.tap("https://evil.example/vendor");
    expect(stale.focus).toHaveBeenCalledTimes(1);
    expect(stale.navigate).not.toHaveBeenCalled();
    expect(form.navigate).not.toHaveBeenCalled();
    expect(again.openWindow).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("focuses a window exactly at the target path without reloading it", async () => {
    const home = windowAt(origin + "/vendor");
    const { openWindow, tap } = tapWith([windowAt(origin + "/vendor/settings"), home]);
    await tap("/vendor");
    expect(home.focus).toHaveBeenCalledTimes(1);
    expect(home.navigate).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it("opens a window when focus fails, and a null or failed openWindow does not throw", async () => {
    const home = { ...windowAt(origin + "/vendor"), focus: vi.fn(async () => { throw new Error("not allowed"); }) };
    const first = tapWith([home], null);
    await expect(first.tap("/vendor")).resolves.toBeUndefined();
    expect(first.openWindow).toHaveBeenCalledWith(origin + "/vendor");
    const failing = {
      clients: { openWindow: vi.fn(async () => { throw new Error("blocked"); }), matchAll: vi.fn(async () => []) },
      location: { origin },
    } as unknown as ServiceWorkerGlobalScope;
    await expect(
      openVendorPush({ notification: { close: vi.fn(), data: { path: "/vendor" } } } as unknown as NotificationEvent, failing),
    ).resolves.toBeUndefined();
  });

  it("opens only approved paths", () => {
    expect(approvedVendorPushPath("/vendor")).toBe("/vendor");
    for (const value of ["/vendorx", "/vendor/../staff", "//evil.example/vendor", "https://evil.example/vendor", "/vendor?ref=BB-1", "/vendor/orders", null, 42])
      expect(approvedVendorPushPath(value), String(value)).toBe("/vendor");
    expect(approvedVendorPush({ ...VENDOR_PUSH_COPY.VENDOR_SUSPENDED })).toEqual(VENDOR_PUSH_COPY.VENDOR_SUSPENDED);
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
