import { createECDH, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import type { APIRequestContext, BrowserContext, Locator } from "@playwright/test";
import { expect, test, type Page } from "./fixtures";
import { adminHeader, appOrigin, axeViolations, expectNoHorizontalScroll } from "./helpers";

// Phase 2 M2b Task 4: the phone-first seller workspace. Five tabs at the bottom (Home, Orders,
// Products, Money, Shop); focused screens (Documents, Shop settings) swap the tab bar for a back
// bar. Synthetic sellers on the local TEST database only, signed in through the TEST-only cookie.

test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 360, height: 780 } });

const env: Record<string, string> = {};
for (const line of fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", ".env.test"), "utf8").split(/\r?\n/)) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#")) env[line.slice(0, i)] = line.slice(i + 1);
}

const TABS = ["Home", "Orders", "Products", "Money", "Shop"];
const FRENCH = ["Accueil", "Commandes", "Produits", "Revenus", "Boutique"];
const TAB_PAGES = [
  { path: "/vendor/orders", tab: "Orders", empty: "No orders yet" },
  { path: "/vendor/products", tab: "Products", empty: "No products yet" },
  // The Money tab is the balance screen since M3b-2, not an empty-state page: a new shop sees its (zero) balance.
  { path: "/vendor/money", tab: "Money", empty: "Your balance" },
];
const FAILED = "Shop updates could not be changed. Check your connection and try again.";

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

/** An approved synthetic seller signed in through the TEST-only vendor cookie. */
async function signInSeller(context: BrowserContext) {
  const authUserId = randomUUID();
  const tag = authUserId.slice(0, 8);
  const email = `seller-shell-${tag}@example.test`;
  const shopName = `Synthetic shell shop ${tag}`;
  const [seller] = await sql<{ id: string }>(
    "INSERT INTO commerce.sellers (name, is_active, type, status, slug) VALUES ($1, true, 'THIRD_PARTY', 'APPROVED', $2) RETURNING id",
    [shopName, `shell-shop-${tag}`],
  );
  await sql(
    "INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name) VALUES ($1, $2, $3, 'Synthetic Seller')",
    [seller!.id, authUserId, email],
  );
  await context.addCookies([{ name: "bb_test_vendor", value: `${authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
  return { email, shopName };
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

type NezaSwitch = { neza_enabled: boolean; neza_profile: string | null; neza_currency: string | null; neza_allowance_micros: string | number | null };

/** Settings are append-only (as neza.spec.ts does): copy the latest version with only the Neza fields changed. */
async function setNeza(next: NezaSwitch, reason: string) {
  const columns = await sql<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'commerce' AND table_name = 'settings_versions'
        AND column_name NOT IN ('id','version','created_at','reason','created_by_staff_id','neza_enabled','neza_profile','neza_currency','neza_allowance_micros')`,
  );
  const cols = columns.map((r) => `"${r.column_name}"`).join(", ");
  await sql(
    `INSERT INTO commerce.settings_versions (version, reason, neza_enabled, neza_profile, neza_currency, neza_allowance_micros, ${cols})
     SELECT version + 1, $1, $2, $3, $4, $5, ${cols}
       FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`,
    [reason, next.neza_enabled, next.neza_profile, next.neza_currency, next.neza_allowance_micros],
  );
}

const sellerNav = (page: Page) => page.getByRole("navigation", { name: "Seller" }).filter({ visible: true });
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true }).filter({ visible: true });
const link = (scope: Page | Locator, name: string) => scope.getByRole("link", { name, exact: true }).filter({ visible: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true });

/** Every tab link's text and label boxes: nothing may be cut off or spill out of its link. */
async function labelFit(page: Page) {
  return sellerNav(page).evaluate((nav) =>
    Array.from(nav.querySelectorAll("a")).map((a) => {
      // Icon (with any badge), then the visible label, then any hidden name text.
      const label = a.querySelector(":scope > span:nth-child(2)") as HTMLElement;
      const box = a.getBoundingClientRect();
      const text = label.getBoundingClientRect();
      return {
        text: label.textContent,
        // Which box overflows, if any: the label's text, or anything (the badge too) out of its tab.
        clipped:
          label.scrollWidth > label.clientWidth ? `label ${label.scrollWidth} > ${label.clientWidth}`
          : a.scrollWidth > a.clientWidth ? `tab width ${a.scrollWidth} > ${a.clientWidth}`
          : a.scrollHeight > a.clientHeight ? `tab height ${a.scrollHeight} > ${a.clientHeight}`
          : false,
        outside: text.left < box.left - 0.5 || text.right > box.right + 0.5 || text.bottom > box.bottom + 0.5,
        height: box.height,
      };
    }),
  );
}

async function expectSeriousFree(page: Page, where: string) {
  const serious = (await axeViolations(page)).filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), where).toEqual([]);
}

/** The server's HTML (as csp.spec.ts reads it): no style attribute and no <style> without the nonce. */
async function noInlineStyles(page: Page, where: string) {
  const response = await page.request.get(where);
  expect(response.status(), where).toBe(200);
  const html = await response.text();
  expect(html.match(/<[a-z][^>]*\sstyle="[^"]*"/gi) ?? [], `inline style attributes in ${where}`).toEqual([]);
  expect(html.match(/<style(?![^>]*\snonce=)[^>]*>/gi) ?? [], `<style> elements without a nonce in ${where}`).toEqual([]);
}

test("shows five tabs with the current one marked", async ({ page, context }) => {
  const { email, shopName } = await signInSeller(context);
  await page.goto("/vendor");
  await expect(heading(page, shopName)).toBeVisible();
  const nav = sellerNav(page);
  await expect(nav.getByRole("link").filter({ visible: true })).toHaveText(TABS);
  await expect(link(nav, "Home")).toHaveAttribute("aria-current", "page");
  await expect(nav.locator("[aria-current]")).toHaveCount(1);
  for (const fit of await labelFit(page)) expect(fit.height, fit.text!).toBeGreaterThanOrEqual(56);
  // The e-mail moved off the top bar: it is shown on the Shop tab only.
  await expect(page.getByText(email).filter({ visible: true })).toHaveCount(0);
  await expect(button(page, "Sign out")).toBeVisible();

  for (const { path: target, tab, empty } of TAB_PAGES) {
    await link(sellerNav(page), tab).click();
    await expect(page).toHaveURL(target);
    await expect(heading(page, tab)).toBeVisible();
    await expect(heading(page, empty)).toBeVisible();
    await expect(link(sellerNav(page), tab)).toHaveAttribute("aria-current", "page");
    await expect(sellerNav(page).locator("[aria-current]")).toHaveCount(1);
  }

  await link(sellerNav(page), "Shop").click();
  await expect(page).toHaveURL("/vendor/shop");
  await expect(heading(page, "Shop")).toBeVisible();
  await expect(link(sellerNav(page), "Shop")).toHaveAttribute("aria-current", "page");
  await expect(page.getByText(`Signed in as ${email}`, { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(link(page, "Documents")).toHaveAttribute("href", "/vendor/kyc");
  await expect(link(page, "Shop settings")).toHaveAttribute("href", "/vendor/settings");

  // No orders wait on this seller: the Orders tab has no badge and its plain name.
  await expect(link(sellerNav(page), "Orders")).toBeVisible();
  // Seller push is off by default: Home offers no alerts.
  await link(sellerNav(page), "Home").click();
  await expect(heading(page, shopName)).toBeVisible();
  await expect(heading(page, "Shop updates")).toHaveCount(0);
});

test("fits at 320px and at 200% zoom with no horizontal overflow", async ({ page, context }) => {
  await signInSeller(context);
  // 320 CSS px is a small phone (and 1280 px at 400% zoom); 640 CSS px is a 1280 px window at 200% zoom.
  for (const width of [320, 360, 640, 1920]) {
    await page.setViewportSize({ width, height: width === 1920 ? 1000 : 640 });
    for (const target of ["/vendor", "/vendor/orders", "/vendor/products", "/vendor/money", "/vendor/shop", "/vendor/kyc", "/vendor/settings"]) {
      await page.goto(target);
      await expect(page.locator("main#main").filter({ visible: true })).toBeVisible();
      await expectNoHorizontalScroll(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${target} at ${width}px`).toBe(true);
    }
    await page.goto("/vendor");
    for (const fit of await labelFit(page)) {
      expect(fit.clipped, `${fit.text} clipped at ${width}px`).toBe(false);
      expect(fit.outside, `${fit.text} outside its tab at ${width}px`).toBe(false);
    }
    // The fixed tab bar never covers the end of the page.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const bar = await sellerNav(page).boundingBox();
    const last = await page.locator("main#main > * > :last-child").filter({ visible: true }).last().boundingBox();
    expect(last!.y + last!.height, `last content above the tab bar at ${width}px`).toBeLessThanOrEqual(bar!.y + 0.5);
  }
  // Pull-to-refresh and scroll chaining stay inside the seller shell. The page scrolls on the root
  // (html and body), so those must contain it; the shell declares it too.
  await page.goto("/vendor");
  const overscroll = await page.evaluate(() =>
    [document.documentElement, document.body, document.getElementById("main")!.parentElement!].map((el) => getComputedStyle(el).overscrollBehaviorY),
  );
  expect(overscroll, "html, body and the seller shell").toEqual(["contain", "contain", "contain"]);
  // In landscape on a notched phone the bar keeps its tabs clear of the side insets; the bottom
  // inset stays as it was. Read from the bar's own style rule (desktop Chromium has no insets).
  const padding = await sellerNav(page).evaluate((nav) => {
    const selectors = Array.from(nav.classList).map((name) => `.${CSS.escape(name)}`);
    const rules = Array.from(document.styleSheets).flatMap((sheet) => {
      try {
        return Array.from(sheet.cssRules);
      } catch {
        return [];
      }
    });
    const rule = rules.find((r): r is CSSStyleRule => r instanceof CSSStyleRule && selectors.includes(r.selectorText));
    // The production build drops the space after the comma.
    const value = (text: string) => text.replace(/\s+/g, "");
    return rule ? { left: value(rule.style.paddingLeft), right: value(rule.style.paddingRight), bottom: value(rule.style.paddingBottom) } : null;
  });
  expect(padding).toEqual({
    left: "env(safe-area-inset-left,0px)",
    right: "env(safe-area-inset-right,0px)",
    bottom: "env(safe-area-inset-bottom,0px)",
  });
});

test("French tab labels fit without clipping", async ({ page }) => {
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 640 });
    await page.goto("/dev/vendor-tabs?lang=fr&waiting=120");
    await expect(heading(page, "Seller tab bar check")).toBeVisible();
    await expect(sellerNav(page).getByRole("link").filter({ visible: true })).toHaveCount(5);
    const fits = await labelFit(page);
    expect(fits.map((fit) => fit.text)).toEqual(FRENCH);
    for (const fit of fits) {
      expect(fit.clipped, `${fit.text} clipped at ${width}px`).toBe(false);
      expect(fit.outside, `${fit.text} outside its tab at ${width}px`).toBe(false);
    }
    await expectNoHorizontalScroll(page);
  }
  await expectSeriousFree(page, "/dev/vendor-tabs French");
});

test("badge reads 99+ and announces the waiting count", async ({ page }) => {
  await page.goto("/dev/vendor-tabs?waiting=120");
  const nav = sellerNav(page);
  const orders = link(nav, "Orders, 120 waiting");
  await expect(orders).toBeVisible();
  await expect(orders.locator("[aria-hidden=true]").filter({ hasText: "99+" })).toBeVisible();
  await expect(orders).toContainText("99+");
  // At 320 px the badge stays inside its own tab and inside the bar.
  await page.setViewportSize({ width: 320, height: 640 });
  const badge = await orders.getByText("99+", { exact: true }).boundingBox();
  const tab = await orders.boundingBox();
  expect(badge!.x).toBeGreaterThanOrEqual(tab!.x - 0.5);
  expect(badge!.x + badge!.width).toBeLessThanOrEqual(tab!.x + tab!.width + 0.5);
  expect(badge!.y).toBeGreaterThanOrEqual(tab!.y - 0.5);

  await page.goto("/dev/vendor-tabs?waiting=7");
  await expect(link(sellerNav(page), "Orders, 7 waiting")).toBeVisible();
  await expect(link(sellerNav(page), "Orders, 7 waiting")).toContainText("7");

  await page.goto("/dev/vendor-tabs?waiting=99");
  await expect(link(sellerNav(page), "Orders, 99 waiting")).toContainText("99");
  await expect(link(sellerNav(page), "Orders, 99 waiting")).not.toContainText("99+");

  await page.goto("/dev/vendor-tabs?waiting=0");
  await expect(link(sellerNav(page), "Orders")).toBeVisible();
  await expect(link(sellerNav(page), "Orders")).toHaveText("Orders");
  await expectSeriousFree(page, "/dev/vendor-tabs");
});

test("sub-screen hides the tab bar and shows a back bar", async ({ page, context }) => {
  await signInSeller(context);
  for (const { name, path: target, title } of [
    { name: "Documents", path: "/vendor/kyc", title: "Your documents" },
    { name: "Shop settings", path: "/vendor/settings", title: "Shop settings" },
  ]) {
    await page.goto("/vendor/shop");
    await link(page, name).click();
    await expect(page).toHaveURL(target);
    await expect(heading(page, title)).toBeVisible();
    const nav = sellerNav(page);
    await expect(nav).toHaveCount(1);
    await expect(nav.getByRole("link").filter({ visible: true })).toHaveText(["Back to shop"]);
    for (const tab of TABS) await expect(link(page, tab)).toHaveCount(0);
    const back = await link(nav, "Back to shop").boundingBox();
    expect(back!.height).toBeGreaterThanOrEqual(44);
    // The back bar is the first thing in the content, above the page heading.
    const top = await heading(page, title).boundingBox();
    expect(back!.y).toBeLessThan(top!.y);
    await link(nav, "Back to shop").click();
    await expect(page).toHaveURL("/vendor/shop");
    await expect(link(sellerNav(page), "Shop")).toHaveAttribute("aria-current", "page");
  }
});

test("a tab checks the seller on every visit, even when the shell is reused", async ({ page, context }) => {
  await signInSeller(context);
  await page.goto("/vendor/orders");
  await expect(heading(page, "Orders")).toBeVisible();
  // Signed out (the session ended elsewhere): a client move to another tab skips the shared layouts,
  // so the tab's own page must send the seller to sign in.
  await context.clearCookies({ name: "bb_test_vendor" });
  await link(sellerNav(page), "Products").click();
  await expect(page).toHaveURL(/\/vendor\/sign-in$/);
  await expect(heading(page, "No products yet")).toHaveCount(0);
});

test("no Neza launcher on /vendor, while Neza is on for the shop", async ({ page, context }) => {
  await signInSeller(context);
  const [before] = await sql<NezaSwitch>(
    "SELECT neza_enabled, neza_profile, neza_currency, neza_allowance_micros FROM commerce.settings_versions ORDER BY version DESC LIMIT 1",
  );
  await setNeza(
    { neza_enabled: true, neza_profile: "synthetic-v1", neza_currency: "USD", neza_allowance_micros: 1_000_000 },
    "Browser test: Neza on for the seller workspace check (synthetic)",
  );
  try {
    // The launcher is really on: the shop shows it.
    await page.goto("/shop");
    await expect(page.getByRole("button", { name: "Chat with Neza", exact: true }).filter({ visible: true })).toBeVisible();
    for (const target of ["/vendor", "/vendor/orders", "/vendor/shop", "/vendor/kyc"]) {
      await page.goto(target);
      await expect(page.locator("main#main").filter({ visible: true })).toBeVisible();
      await expect(page.getByRole("button", { name: /Neza/ })).toHaveCount(0);
    }
  } finally {
    await setNeza(before!, "Browser test: restore Neza after the seller workspace check");
  }
});

test("every seller screen has no critical or serious accessibility issue and no inline style", async ({ page, context }) => {
  await signInSeller(context);
  for (const target of ["/vendor", "/vendor/orders", "/vendor/products", "/vendor/money", "/vendor/shop", "/vendor/kyc", "/vendor/settings"]) {
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(target);
      await expect(page.locator("main#main").filter({ visible: true })).toBeVisible();
      await expectSeriousFree(page, `${target} at ${width}px`);
      await noInlineStyles(page, target);
    }
  }
});

test("Home offers shop updates when seller push is on, and a failed change never claims a state", async ({ page, context, request }) => {
  const synthetic = {
    endpoint: "https://web.push.apple.com/" + randomUUID(),
    keys: { p256dh: createECDH("prime256v1").generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
  // A synthetic PushManager and permission, kept in sessionStorage across reloads.
  await page.addInitScript((data) => {
    const stored = () => sessionStorage.getItem("test-key");
    const record = () => ({
      endpoint: data.endpoint,
      options: { applicationServerKey: Uint8Array.from(JSON.parse(stored()!) as number[]).buffer },
      toJSON: () => data,
      unsubscribe: async () => {
        if (sessionStorage.getItem("test-unsubscribe-fails")) throw new Error("Synthetic unsubscribe failure");
        sessionStorage.removeItem("test-key");
        return true;
      },
    });
    Object.defineProperty(Notification, "permission", { get: () => sessionStorage.getItem("test-permission") ?? "default" });
    Object.defineProperty(Notification, "requestPermission", {
      value: async () => {
        sessionStorage.setItem("test-prompts", String(Number(sessionStorage.getItem("test-prompts") ?? 0) + 1));
        sessionStorage.setItem("test-permission", "granted");
        return "granted";
      },
    });
    Object.defineProperty(PushManager.prototype, "getSubscription", { value: async () => (stored() ? record() : null) });
    Object.defineProperty(PushManager.prototype, "subscribe", {
      value: async ({ applicationServerKey }: { applicationServerKey: Uint8Array }) => {
        sessionStorage.setItem("test-key", JSON.stringify(Array.from(new Uint8Array(applicationServerKey))));
        return record();
      },
    });
  }, synthetic);

  const { shopName } = await signInSeller(context);
  const before = await settings(request, { vendorPushEnabled: true }, "Synthetic seller push check for the Home alerts button");
  try {
    await page.goto("/vendor");
    await expect(heading(page, shopName)).toBeVisible();
    await expect(heading(page, "Shop updates")).toBeVisible({ timeout: 3000 });
    await expect(page.getByText("Get an alert when your application or shop status changes.").filter({ visible: true })).toBeVisible();
    const turnOn = button(page, "Turn on shop updates");
    await expect(turnOn).toBeVisible();
    // Permission is asked only after the tap.
    expect(await page.evaluate(() => sessionStorage.getItem("test-prompts"))).toBeNull();
    await expect
      .poll(() => page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration("/vendor"))?.active)), { timeout: 15_000 })
      .toBe(true);
    await expectSeriousFree(page, "/vendor with shop updates");

    await turnOn.click();
    const onText = page.getByText("Shop updates are on for this phone.", { exact: true }).filter({ visible: true });
    await expect(onText).toBeVisible();
    const turnOff = button(page, "Turn off shop updates");
    await expect(turnOff).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem("test-prompts"))).toBe("1");

    // The server and the browser both refuse to stop: the alerts really are still on. The screen
    // shows the error and the button for the true state, and no sentence claiming a state.
    await page.evaluate(() => sessionStorage.setItem("test-unsubscribe-fails", "1"));
    await page.route("**/api/v1/vendor/push", (route) =>
      route.request().method() === "DELETE"
        ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "INTERNAL_ERROR", message: "Synthetic outage." }) })
        : route.continue(),
    );
    await turnOff.click();
    await expect(page.getByText(FAILED, { exact: true }).filter({ visible: true })).toBeVisible();
    await expect(turnOff).toBeVisible();
    await expect(onText).toHaveCount(0);
    await expect(page.getByText(/Shop updates are (on|off)/).filter({ visible: true })).toHaveCount(0);

    // Once it works, the error goes and the screen says what is true again.
    await page.unroute("**/api/v1/vendor/push");
    await page.evaluate(() => sessionStorage.removeItem("test-unsubscribe-fails"));
    await turnOff.click();
    await expect(turnOn).toBeVisible();
    await expect(page.getByText(FAILED, { exact: true }).filter({ visible: true })).toHaveCount(0);
    await turnOn.click();
    await expect(onText).toBeVisible();
    await button(page, "Sign out").click();
    await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration("/vendor"))?.pushManager.getSubscription())).toBeNull();
  } finally {
    await settings(request, { vendorPushEnabled: before.vendorPushEnabled ?? false }, "Restore seller push after the Home alerts check");
  }
});

test("Home shows no Shop updates section on a browser that cannot receive alerts", async ({ page, context, request }) => {
  // A browser with no Push API (for example an older phone browser): nothing to offer, so no section.
  await page.addInitScript(() => {
    delete (window as { PushManager?: unknown }).PushManager;
  });
  const { shopName } = await signInSeller(context);
  const before = await settings(request, { vendorPushEnabled: true }, "Synthetic seller push check for a browser without alerts");
  try {
    await page.goto("/vendor");
    await expect(heading(page, shopName)).toBeVisible();
    expect(await page.evaluate(() => "PushManager" in window)).toBe(false);
    await page.waitForLoadState("networkidle");
    await expect(heading(page, "Shop updates")).toHaveCount(0);
    await expect(page.getByText("Get an alert when your application or shop status changes.").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /shop updates/i }).filter({ visible: true })).toHaveCount(0);
  } finally {
    await settings(request, { vendorPushEnabled: before.vendorPushEnabled ?? false }, "Restore seller push after the no-alerts browser check");
  }
});
