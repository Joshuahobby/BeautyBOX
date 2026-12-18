import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import type { APIRequestContext, BrowserContext } from "@playwright/test";
import { expect, test, type Page } from "./fixtures";
import { adminHeader, appOrigin, expectNoHorizontalScroll } from "./helpers";

// Phase 2 M2b: the seller app has its own service worker (/vendor/sw.js, scope /vendor), its own
// cache prefix (bb-vendor-) and its own offline screen. It never stores a seller page, an API answer,
// an RSC payload or a photo, and a shopper rollback (BB_DISABLE) never removes it. Synthetic data on
// the local TEST database only. The signed-in e-mail shows on the Shop tab (/vendor/shop).

test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 360, height: 780 } });

const env: Record<string, string> = {};
for (const line of fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", ".env.test"), "utf8").split(/\r?\n/)) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#")) env[line.slice(0, i)] = line.slice(i + 1);
}

const OFFLINE_SENTENCE = "No internet connection. Check mobile data and tap Try again.";
const SHELL_KEY = /^\/pwa\/vendor-offline-[0-9a-f]{16}\.(?:js|css|contact)$/;
const SUPPORT_PHONE = "+250788000111";

async function sql<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  if (env.APP_ENV !== "test" || !new URL(env.MIGRATION_DATABASE_URL!).pathname.endsWith("beautybox_test")) {
    throw new Error("TEST target only");
  }
  const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<T>(text, values as never)).rows;
  } finally {
    await client.end();
  }
}

/** A synthetic draft seller signed in through the TEST-only vendor cookie. Returns the seller's e-mail. */
async function signInSeller(context: BrowserContext): Promise<string> {
  const authUserId = randomUUID();
  const tag = authUserId.slice(0, 8);
  const email = `seller-pwa-${tag}@example.test`;
  const [seller] = await sql<{ id: string }>(
    "INSERT INTO commerce.sellers (name, is_active, type, status, slug) VALUES ($1, true, 'THIRD_PARTY', 'DRAFT', $2) RETURNING id",
    [`Synthetic PWA shop ${tag}`, `pwa-shop-${tag}`],
  );
  await sql(
    "INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name) VALUES ($1, $2, $3, 'Synthetic Seller')",
    [seller!.id, authUserId, email],
  );
  await context.addCookies([{ name: "bb_test_vendor", value: `${authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
  return email;
}

async function settings(request: APIRequestContext, change: Record<string, unknown>, reason: string) {
  const headers = { "x-test-staff": await adminHeader(), origin: appOrigin(), "Idempotency-Key": randomUUID() };
  const current = await request.get("/api/v1/staff/settings", { headers });
  expect(current.status()).toBe(200);
  const before = await current.json();
  const result = await request.put("/api/v1/staff/settings", {
    headers,
    data: { settings: { ...before, ...change }, expectedVersion: before.version, reason },
  });
  expect(result.status(), await result.text()).toBe(200);
  return before as Record<string, unknown>;
}

/** Waits until /vendor/sw.js is active for scope /vendor and controls this page. */
async function vendorWorkerReady(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const reg = await navigator.serviceWorker.getRegistration("/vendor");
          return reg?.active ? `${new URL(reg.scope).pathname} ${new URL(reg.active.scriptURL).pathname}` : null;
        }),
      { timeout: 15_000 },
    )
    .toBe("/vendor /vendor/sw.js");
  await page.waitForFunction(
    () => navigator.serviceWorker.controller?.scriptURL.endsWith("/vendor/sw.js") === true,
    undefined,
    { timeout: 15_000 },
  );
}

async function cacheEntries(page: Page) {
  return page.evaluate(async () => {
    const out: Record<string, string[]> = {};
    for (const name of await caches.keys()) out[name] = (await (await caches.open(name)).keys()).map((request) => request.url);
    return out;
  });
}

const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true }).filter({ visible: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true });

test("registers /vendor/sw.js with scope /vendor", async ({ page, request }) => {
  const script = await request.get("/vendor/sw.js");
  expect(script.status()).toBe(200);
  expect(script.headers()["service-worker-allowed"]).toBe("/vendor");
  expect(script.headers()["cache-control"]).toContain("no-cache");
  expect(script.headers()["cache-control"]).not.toContain("private");
  expect(script.headers()["content-type"]).toBe("application/javascript; charset=utf-8");
  const body = await script.text();
  expect(body).toContain("bb-vendor-");
  expect(body).not.toContain("bb-public-");

  // /sell is not part of the seller app: it never registers the seller worker.
  await page.goto("/sell");
  await page.waitForLoadState("load");
  await page.waitForTimeout(1_500);
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);

  await page.goto("/vendor/sign-in");
  await expect(page.locator("link[rel=manifest]").first()).toHaveAttribute("href", "/pwa/vendor.webmanifest");
  await vendorWorkerReady(page);
  const manifest = await (await request.get("/pwa/vendor.webmanifest")).json();
  expect(manifest).toMatchObject({ id: "/vendor", start_url: "/vendor", scope: "/vendor", display: "standalone" });
  // One registration only, owned by the seller app.
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => new URL(r.scope).pathname))).toEqual(["/vendor"]);
});

test("shopper rollback leaves the vendor worker registered", async ({ page, request }) => {
  const before = await settings(request, { pwaInstall: true }, "Synthetic seller app isolation check");
  try {
    await page.goto("/");
    await page.waitForFunction(
      () => navigator.serviceWorker.controller?.scriptURL.endsWith("/shop-worker.js") === true,
      undefined,
      { timeout: 15_000 },
    );
    await page.goto("/vendor/sign-in");
    await vendorWorkerReady(page);

    // The seller worker ignores the shopper's switch-off message.
    await page.evaluate(() => navigator.serviceWorker.controller!.postMessage({ type: "BB_DISABLE" }));

    await page.goto("/");
    await page.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith("/shop-worker.js") === true);
    await page.evaluate(() => navigator.serviceWorker.controller!.postMessage({ type: "BB_DISABLE" }));
    await expect.poll(() => page.evaluate(async () => Boolean(await navigator.serviceWorker.getRegistration("/")))).toBe(false);
    const vendor = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration("/vendor");
      return reg ? { scope: reg.scope, script: reg.active?.scriptURL ?? null } : null;
    });
    expect(vendor?.scope).toMatch(/\/vendor$/);
    expect(vendor?.script).toMatch(/\/vendor\/sw\.js$/);
    // The shopper caches are gone; the seller cache stays.
    const names = Object.keys(await cacheEntries(page));
    expect(names.filter((name) => name.startsWith("bb-public-"))).toEqual([]);
    expect(names.filter((name) => name.startsWith("bb-vendor-"))).toHaveLength(1);

    await page.goto("/vendor/sign-in");
    await vendorWorkerReady(page);
  } finally {
    await settings(request, { pwaInstall: before.pwaInstall ?? false }, "Restore the shopper install switch after the seller app isolation check");
  }
});

test("caches hold only the offline shell after browsing", async ({ page, context }) => {
  const email = await signInSeller(context);
  await page.goto("/vendor/shop");
  await expect(page.getByText(email).filter({ visible: true }).first()).toBeVisible();
  await vendorWorkerReady(page);
  // Browse while controlled: seller pages, a client-side (RSC) load and a private API answer.
  await page.reload();
  await vendorWorkerReady(page);
  await page.goto("/vendor/settings");
  await expect(heading(page, "Shop settings")).toBeVisible();
  const status = await page.evaluate(async () => {
    const api = await fetch("/api/v1/vendor/onboarding", { headers: { accept: "application/json" } });
    await fetch("/vendor/settings", { headers: { RSC: "1" } });
    await fetch("/vendor?_rsc=abc");
    return api.status;
  });
  expect(status).toBe(200);
  await page.goto("/vendor");

  const entries = await cacheEntries(page);
  const vendorCaches = Object.keys(entries).filter((name) => name.startsWith("bb-vendor-"));
  expect(vendorCaches).toHaveLength(1);
  expect(vendorCaches[0]).toMatch(/^bb-vendor-[0-9a-f]{16}$/);
  for (const name of vendorCaches) {
    const keys = entries[name]!.map((url) => new URL(url));
    expect(keys.length).toBeGreaterThanOrEqual(2);
    for (const key of keys) {
      expect(key.pathname, key.href).toMatch(SHELL_KEY);
      expect(key.search, key.href).toBe("");
      expect(key.pathname.startsWith("/vendor"), key.href).toBe(false);
      expect(key.pathname.startsWith("/api/"), key.href).toBe(false);
      expect(key.pathname.startsWith("/media/"), key.href).toBe(false);
      expect(key.href, key.href).not.toContain("_rsc");
    }
  }
  // Nothing from the shopper app is created by the seller app.
  expect(Object.keys(entries).filter((name) => name.startsWith("bb-public-"))).toEqual([]);
  expect((await page.evaluate(() => indexedDB.databases())).map((db) => db.name)).not.toContain("beautybox-shop");
});

test("offline navigation shows the offline screen", async ({ page, context, request }) => {
  const email = await signInSeller(context);
  const before = await settings(request, { supportPhone: SUPPORT_PHONE }, "Synthetic support phone for the seller offline screen");
  try {
    await page.goto("/vendor/shop");
    await expect(page.getByText(email).filter({ visible: true }).first()).toBeVisible();
    await vendorWorkerReady(page);
    // The online layout hands the worker the public business phone; nothing else is kept.
    await expect
      .poll(async () => Object.values(await cacheEntries(page)).flat().filter((url) => url.endsWith(".contact")).length)
      .toBe(1);

    await page.setViewportSize({ width: 320, height: 640 });
    await context.setOffline(true);
    await page.reload();
    await expect(heading(page, "No internet connection.")).toBeVisible();
    // No pull-to-refresh on the offline screen: the root scroller contains overscroll.
    expect(await page.evaluate(() => getComputedStyle(document.scrollingElement!).overscrollBehaviorY)).toBe("contain");
    const text = await page.evaluate(() => document.body.innerText);
    expect(text.replace(/\s+/g, " ")).toContain(OFFLINE_SENTENCE);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(text).not.toContain(email);
    expect(text).not.toContain("Synthetic");
    await expect(page.getByRole("link", { name: /WhatsApp/ }).filter({ visible: true })).toHaveAttribute("href", "https://wa.me/250788000111");
    await expect(page.getByRole("link", { name: /Call/ }).filter({ visible: true })).toHaveAttribute("href", `tel:${SUPPORT_PHONE}`);
    const retry = button(page, "Try again");
    const box = await retry.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    await expectNoHorizontalScroll(page);
    await retry.click();
    await expect(page.getByRole("status").filter({ visible: true })).toHaveText("Still no connection. Check mobile data and try again.");
    await page.setViewportSize({ width: 1920, height: 900 });
    await expectNoHorizontalScroll(page);

    // Back online: the screen reloads itself on the online event, or on Try again.
    await context.setOffline(false);
    await retry.click({ timeout: 2_000 }).catch(() => {});
    await expect(page.getByText(email).filter({ visible: true }).first()).toBeVisible();

    // With no phone in settings, the worker forgets it and the offline screen shows no contact links.
    await settings(request, { supportPhone: null }, "Remove the synthetic support phone for the seller offline check");
    await page.goto("/vendor/shop");
    await expect(page.getByText(email).filter({ visible: true }).first()).toBeVisible();
    await vendorWorkerReady(page);
    await expect
      .poll(async () => Object.values(await cacheEntries(page)).flat().filter((url) => url.endsWith(".contact")).length)
      .toBe(0);
    await context.setOffline(true);
    await page.reload();
    await expect(heading(page, "No internet connection.")).toBeVisible();
    await expect(button(page, "Try again")).toBeVisible();
    await expect(page.getByRole("link").filter({ visible: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.body.innerHTML)).not.toMatch(/wa\.me|tel:/);
    await context.setOffline(false);
  } finally {
    await context.setOffline(false);
    await settings(request, { supportPhone: before.supportPhone ?? null }, "Restore the support phone after the seller offline check");
  }
});

test("the seller app never asks for alerts on page load and never stores its config", async ({ page, context }) => {
  // Count every permission request and push subscription the page makes by itself.
  await page.addInitScript(() => {
    const counts = { permission: 0, subscribe: 0 };
    (window as unknown as { __alertAsks: typeof counts }).__alertAsks = counts;
    if ("Notification" in window) {
      const ask = Notification.requestPermission.bind(Notification);
      Notification.requestPermission = ((...args: Parameters<typeof Notification.requestPermission>) => {
        counts.permission++;
        return ask(...args);
      }) as typeof Notification.requestPermission;
    }
    if ("PushManager" in window) {
      const subscribe = PushManager.prototype.subscribe;
      PushManager.prototype.subscribe = function (...args: Parameters<PushManager["subscribe"]>) {
        counts.subscribe++;
        return subscribe.apply(this, args);
      };
    }
  });
  const email = await signInSeller(context);
  await page.goto("/vendor/shop");
  await expect(page.getByText(email).filter({ visible: true }).first()).toBeVisible();
  await vendorWorkerReady(page);
  const config = await page.evaluate(async () => {
    const response = await fetch("/api/v1/vendor/app", { headers: { accept: "application/json" } });
    return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() };
  });
  expect(config.status).toBe(200);
  expect(config.cache).toContain("no-store");
  // Zero personal data: the push key (off by default) and the public business contact only.
  expect(Object.keys(config.body).sort()).toEqual(["pushKey", "support"]);
  expect(Object.keys(config.body.support).sort()).toEqual(["phone", "whatsapp"]);
  expect(config.body.pushKey).toBeNull();
  expect(JSON.stringify(config.body)).not.toContain(email);
  await page.reload();
  await vendorWorkerReady(page);
  expect(await page.evaluate(() => (window as unknown as { __alertAsks: unknown }).__alertAsks)).toEqual({ permission: 0, subscribe: 0 });
  for (const [name, urls] of Object.entries(await cacheEntries(page))) {
    if (name.startsWith("bb-vendor-")) for (const url of urls) expect(new URL(url).pathname.startsWith("/api/"), url).toBe(false);
  }
});
