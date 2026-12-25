import { createECDH, randomBytes } from "node:crypto";
import { expect, test, type Page } from "./fixtures";
import {
  addSimpleToCart,
  adminHeader,
  appOrigin,
  axeViolations,
  checkoutToPayment,
  expectNoHorizontalScroll,
} from "./helpers";
import type { APIRequestContext, Request } from "@playwright/test";

test.use({ viewport: { width: 360, height: 780 } });
const on = {
  pwaInstall: true,
  pwaBrowse: true,
  pwaCart: true,
  pwaRecovery: true,
  pwaPush: true,
};
const off = {
  pwaInstall: false,
  pwaBrowse: false,
  pwaCart: false,
  pwaRecovery: false,
  pwaPush: false,
};
const button = (page: Page, name: string | RegExp) =>
  page
    .getByRole("button", { name, exact: typeof name === "string" })
    .filter({ visible: true });
const heading = (page: Page, name: string) =>
  page.getByRole("heading", { name, exact: true }).filter({ visible: true });

async function configure(request: APIRequestContext, flags: typeof on) {
  const headers = {
    "x-test-staff": await adminHeader(),
    origin: appOrigin(),
    "Idempotency-Key": crypto.randomUUID(),
  };
  const response = await request.get("/api/v1/staff/settings", { headers });
  expect(response.status()).toBe(200);
  const settings = await response.json();
  const result = await request.put("/api/v1/staff/settings", {
    headers,
    data: {
      settings: { ...settings, ...flags },
      expectedVersion: settings.version,
      reason: "Synthetic shopper app browser verification",
    },
  });
  expect(result.status(), await result.text()).toBe(200);
  expect(await result.json()).toMatchObject(flags);
}
test.beforeEach(async ({ request }) => {
  await configure(request, on);
});
test.afterEach(async ({ request }) => {
  await configure(request, off);
});

async function ready(page: Page) {
  await page.waitForFunction(
    () => Boolean(navigator.serviceWorker.controller),
    undefined,
    { timeout: 15000 },
  );
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open("beautybox-shop");
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        try {
          const current = db
            .transaction("basket")
            .objectStore("basket")
            .get("current");
          return await new Promise<boolean>((resolve) => {
            current.onsuccess = () => resolve(!!current.result);
          });
        } finally {
          db.close();
        }
      }),
    )
    .toBe(true);
}

test("install invitation waits 120 minutes, survives reload and stays out of checkout", async ({
  page,
}) => {
  await page.goto("/products/makeup-bag");
  await ready(page);
  await expect(page.locator("link[rel=manifest]").first()).toHaveAttribute(
    "href",
    /shop.webmanifest/,
  );
  const dismiss = button(page, "Dismiss installation invitation");
  await expect(dismiss).toHaveCount(0);
  await button(page, "Add to cart").click();
  await expect(dismiss).toBeVisible();
  await dismiss.click();
  await page.reload();
  await ready(page);
  await expect(dismiss).toHaveCount(0);
  await page.evaluate(() =>
    localStorage.setItem(
      "bb_invite_dismissed",
      String(Date.now() - 119 * 60 * 1000),
    ),
  );
  await page.reload();
  await ready(page);
  await expect(dismiss).toHaveCount(0);
  await page.evaluate(() =>
    localStorage.setItem(
      "bb_invite_dismissed",
      String(Date.now() - 120 * 60 * 1000),
    ),
  );
  await page.reload();
  await expect(dismiss).toBeVisible();
  if (process.env.BB_PWA_EVIDENCE)
    await page.screenshot({ path: ".local/invitation.png" });
  await page.goto("/app-settings");
  await expect(heading(page, "App settings")).toBeVisible();
  await expectNoHorizontalScroll(page);
  expect(await axeViolations(page)).toEqual([]);
  await page
    .getByLabel("App language")
    .filter({ visible: true })
    .selectOption("fr");
  await expect(heading(page, "Réglages de l’application")).toBeVisible();
  if (process.env.BB_PWA_EVIDENCE)
    await page.screenshot({
      path: ".local/app-settings-fr.png",
      fullPage: true,
    });
  await expectNoHorizontalScroll(page);
  await page.goto("/help/privacy#mobile-fr");
  await expect(heading(page, "Achats sur cet appareil")).toBeVisible();
});

test("warm offline launch, cart persistence and exact-once reconnect keep private data out of caches", async ({
  page,
  context,
}) => {
  await page.goto("/products/makeup-bag");
  await ready(page);
  await context.setOffline(true);
  await page.goto("/");
  await expect(heading(page, "You’re offline")).toBeVisible();
  await expect(button(page, "Add to cart").first()).toBeVisible();
  await expectNoHorizontalScroll(page);
  if (process.env.BB_PWA_EVIDENCE)
    await page.screenshot({ path: ".local/offline.png", fullPage: true });
  await button(page, "Add to cart").first().click();
  await expect(
    page
      .getByText(/Changes waiting to sync: 1/)
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  await page.reload();
  await expect(heading(page, "Your cart")).toBeVisible();
  await expect(button(page, /Add one/).first()).toBeVisible();
  const cached = await page.evaluate(async () => {
    const keys = await caches.keys();
    const urls = await Promise.all(
      keys.map(async (k) =>
        (await (await caches.open(k)).keys()).map(
          (r) => new URL(r.url).pathname,
        ),
      ),
    );
    return urls.flat();
  });
  expect(cached.length).toBeGreaterThan(0);
  expect(cached.every((p) => /^\/(pwa\/|_next\/static\/)/.test(p))).toBe(true);
  // The offline page sends the basket and then loads the shop again by itself: going elsewhere waits for that.
  const shopLoaded = page.waitForEvent("load");
  await context.setOffline(false);
  await expect
    .poll(async () => {
      const response = await context.request.get("/api/v1/cart");
      return (await response.json()).lines.map(
        (l: { quantity: number }) => l.quantity,
      );
    })
    .toEqual([1]);
  await shopLoaded;
  await page.goto("/cart");
  await expect(button(page, "Continue to checkout")).toBeEnabled();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect
    .poll(
      async () =>
        (await (await context.request.get("/api/v1/cart")).json()).lines[0]
          .quantity,
    )
    .toBe(1);
});

test("a lost payment response resumes the verified attempt without another payment POST", async ({
  page,
}) => {
  await addSimpleToCart(page, "makeup-bag");
  await checkoutToPayment(page);
  await expect(button(page, "Dismiss installation invitation")).toHaveCount(0);
  await installWaitingWorker(page);
  expect(await updateBlocked(page, true)).toBe(true);
  let writes = 0;
  let attemptId = "";
  await page.route("**/api/v1/checkouts/*/payments", async (route) => {
    writes++;
    const response = await route.fetch();
    expect(response.status()).toBe(202);
    attemptId = (await response.json()).id;
    await route.abort("connectionreset");
  });
  await page.getByLabel("MTN MoMo").filter({ visible: true }).check();
  await page
    .getByLabel("Paying phone")
    .filter({ visible: true })
    .fill("+250788123001");
  await button(page, /^Pay RWF/).click();
  await expect(page).toHaveURL(/\/payment\//);
  expect(new URL(page.url()).pathname).toBe("/payment/" + attemptId);
  await expect(heading(page, "Payment not completed")).toBeVisible({
    timeout: 90000,
  });
  expect(writes).toBe(1);
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("bb_request_fingerprint")),
    )
    .toBeNull();
});

async function installWaitingWorker(page: Page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/shop-worker.js?candidate", {
      scope: "/",
      updateViaCache: "none",
    });
  });
  await expect
    .poll(() =>
      page.evaluate(async () =>
        Boolean((await navigator.serviceWorker.getRegistration())?.waiting),
      ),
    )
    .toBe(true);
}
async function updateBlocked(page: Page, waiting = false) {
  return page.evaluate(async (waiting) => {
    const target = waiting
      ? (await navigator.serviceWorker.getRegistration())?.waiting
      : navigator.serviceWorker.controller;
    const channel = new MessageChannel();
    return new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("No response from worker")),
        5000,
      );
      channel.port1.onmessage = ({ data }) => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(data.blocked);
      };
      target?.postMessage({ type: "BB_UPDATE" }, [channel.port2]);
    });
  }, waiting);
}

test("a second visit enables the invitation, installation hides it and another tab blocks updates", async ({
  page,
  context,
}) => {
  await page.goto("/products/makeup-bag");
  await ready(page);
  const other = await context.newPage();
  await other.goto("/");
  await ready(other);
  const dismiss = button(other, "Dismiss installation invitation");
  await expect(dismiss).toBeVisible();
  expect(await updateBlocked(other)).toBe(true);
  await other.evaluate(() => window.dispatchEvent(new Event("appinstalled")));
  await expect(dismiss).toHaveCount(0);
  await other.reload();
  await ready(other);
  await expect(dismiss).toHaveCount(0);
  await other.close();
});

test("only previously fetched public JSON can fall back offline", async ({
  page,
  context,
}) => {
  await page.goto("/products/makeup-bag");
  await ready(page);
  const fetchProduct = () =>
    page.evaluate(async () => {
      const result = await fetch("/api/v1/catalog/products/makeup-bag", {
        cache: "no-store",
      });
      return {
        slug: (await result.json()).slug,
        at: result.headers.get("X-BeautyBOX-Offline"),
      };
    });
  expect(await fetchProduct()).toEqual({ slug: "makeup-bag", at: null });
  await context.setOffline(true);
  const cached = await fetchProduct();
  expect(cached.slug).toBe("makeup-bag");
  expect(Number(cached.at)).toBeGreaterThan(0);
  const served = await page.evaluate(async () => {
    const paths = [
      "/api/v1/cart",
      "/api/v1/session",
      "/api/v1/catalog/products/never-seen",
      "/checkout",
      "/payment/synthetic",
      "/order-access",
      "/api/v1/staff/settings",
      "/api/v1/mobile-app",
    ];
    return Promise.all(
      paths.map(async (path) =>
        fetch(path, { cache: "no-store" }).then(
          () => path,
          () => null,
        ),
      ),
    );
  });
  expect(served.filter(Boolean)).toEqual([]);
  await context.setOffline(false);
  await page.goto("/app-settings");
  const clear = button(page, "Clear downloads");
  await expect(clear).toBeEnabled();
  await clear.click();
  await expect(
    page.getByText("Downloads cleared.").filter({ visible: true }),
  ).toBeVisible();
  await expect(clear).toBeDisabled();
});

async function offlineAdd(page: Page) {
  await page.goto("/products/makeup-bag");
  await ready(page);
  await page.context().setOffline(true);
  await page.goto("/products/makeup-bag");
  await button(page, "Add to cart").first().click();
  await expect(
    page
      .getByText(/Changes waiting to sync: 1/)
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  expect(await updateBlocked(page)).toBe(true);
}

test("the worker reconciles a queued cart from a background sync event without an open shop", async ({
  page, context,
}) => {
  const cdp = await context.newCDPSession(page);
  let registrationId = "";
  cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
    for (const item of registrations) {
      if (item.scopeURL === appOrigin() + "/" && !item.isDeleted)
        registrationId = item.registrationId;
    }
  });
  await cdp.send("ServiceWorker.enable");
  await offlineAdd(page);
  await expect.poll(() => registrationId).not.toBe("");
  // Unload both the offline page and its reconnect listener. Only the worker can write.
  await page.goto("about:blank");
  const liveCart = async () => {
    const reply = await context.request.get("/api/v1/cart");
    expect(reply.ok()).toBe(true);
    const cart = await reply.json();
    return { version: cart.version, quantities: cart.lines.map((l: {quantity:number}) => l.quantity) };
  };
  const initial = await liveCart();
  expect(initial.quantities).toEqual([]);
  const dispatch = async () => cdp.send("ServiceWorker.dispatchSyncEvent", {
    origin: appOrigin(), registrationId, tag:"bb-cart", lastChance:false,
  });
  await context.setOffline(false);
  await dispatch();
  const applied = { version: initial.version + 1, quantities: [1] };
  await expect.poll(liveCart).toEqual(applied);
  await dispatch();
  await page.goto("/cart");
  await expect(button(page, "Continue to checkout")).toBeEnabled();
  expect(await liveCart()).toEqual(applied);
});

test("rollback removes the worker and downloads but retains pending edits for explicit discard", async ({
  page,
  context,
  request,
}) => {
  await offlineAdd(page);
  await configure(request, off);
  await context.setOffline(false);
  await expect(
    page
      .getByRole("link", { name: "Review pending cart changes" })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async () =>
        Boolean(await navigator.serviceWorker.getRegistration()),
      ),
    )
    .toBe(false);
  await expect
    .poll(() =>
      page.evaluate(async () =>
        (await caches.keys()).filter((k) => k.startsWith("bb-public-")),
      ),
    )
    .toEqual([]);
  await page.goto("/app-settings");
  await expect(
    page.getByText(/Synchronization is paused/).filter({ visible: true }),
  ).toBeVisible();
  await expect(button(page, "Sync now")).toBeDisabled();
  await expect(button(page, "Clear downloads")).toBeDisabled();
  await button(page, "Discard all changes").click();
  await button(page, "Keep changes").click();
  await expect(button(page, "Discard all changes")).toBeEnabled();
  await button(page, "Discard all changes").click();
  await button(page, "Yes, discard").click();
  await expect(
    page.getByText(/No changes waiting/).filter({ visible: true }),
  ).toBeVisible();
  expect(
    (await (await context.request.get("/api/v1/cart")).json()).lines,
  ).toEqual([]);
});

test("a new guest must consent before a saved addition can be restored", async ({
  page,
  context,
}) => {
  await offlineAdd(page);
  await context.clearCookies();
  await context.setOffline(false);
  await expect(
    page
      .getByRole("link", { name: "Review pending cart changes" })
      .filter({ visible: true }),
  ).toBeVisible();
  await page.goto("/app-settings");
  await expect(button(page, "Review and restore")).toBeEnabled();
  expect(
    (await (await context.request.get("/api/v1/cart")).json()).lines,
  ).toEqual([]);
  await button(page, "Clear downloads").click();
  await expect(button(page, "Review and restore")).toBeEnabled();
  await button(page, "Review and restore").click();
  await expect(
    page.getByText(/No changes waiting/).filter({ visible: true }),
  ).toBeVisible();
  expect(
    (await (await context.request.get("/api/v1/cart")).json()).lines,
  ).toMatchObject([{ quantity: 1 }]);
});

test("a disconnect before submission disables payment and a lost unsent intent requires an explicit check", async ({
  page,
  context,
}) => {
  await addSimpleToCart(page, "makeup-bag");
  await checkoutToPayment(page);
  await page.getByLabel("MTN MoMo").filter({ visible: true }).check();
  await page
    .getByLabel("Paying phone")
    .filter({ visible: true })
    .fill("+250788123001");
  const pay = button(page, /^Pay RWF/);
  let writes = 0;
  await page.route("**/api/v1/checkouts/*/payments", async (route) => {
    writes++;
    await route.abort("connectionreset");
  });
  await context.setOffline(true);
  await expect(pay).toBeDisabled();
  await expect(
    page
      .getByText("You’re offline. Reconnect to complete payment.")
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  expect(writes).toBe(0);
  await context.setOffline(false);
  await expect(pay).toBeEnabled();
  await pay.click();
  const close = button(page, "Check payment and close any unsent request");
  await expect(close).toBeVisible();
  await expect(pay).toBeDisabled();
  const stored = await page.evaluate(() =>
    localStorage.getItem("bb_request_fingerprint"),
  );
  expect(stored).toMatch(/^[a-f0-9]{64}\.[a-f0-9]{64}$/);
  await page.reload();
  await expect(close).toBeVisible();
  await close.click();
  await expect(page).toHaveURL(/\/cart$/);
  await expect(
    page
      .getByText(/The payment request never started/)
      .filter({ visible: true }),
  ).toBeVisible();
  expect(writes).toBe(1);
  expect(
    await page.evaluate(() => localStorage.getItem("bb_request_fingerprint")),
  ).toBeNull();
});

test("permission requires a deliberate tap and offline withdrawal finishes on reconnect", async ({
  page,
  context,
}) => {
  const synthetic = {
    endpoint: "https://web.push.apple.com/" + crypto.randomUUID(),
    keys: {
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    },
  };
  await page.addInitScript((data) => {
    const record = {
      toJSON: () => data,
      unsubscribe: async () => {
        sessionStorage.removeItem("test-subscribed");
        return true;
      },
    };
    Object.defineProperty(Notification, "permission", {
      get: () =>
        sessionStorage.getItem("test-subscribed") ? "granted" : "default",
    });
    Object.defineProperty(Notification, "requestPermission", {
      value: async () => {
        const count = Number(sessionStorage.getItem("test-prompts") || 0);
        sessionStorage.setItem("test-prompts", String(count + 1));
        return count === 0 ? "default" : "granted";
      },
    });
    Object.defineProperty(PushManager.prototype, "getSubscription", {
      value: async () =>
        sessionStorage.getItem("test-subscribed") ? record : null,
    });
    Object.defineProperty(PushManager.prototype, "subscribe", {
      value: async () => {
        sessionStorage.setItem("test-subscribed", "1");
        return record;
      },
    });
  }, synthetic);
  await addSimpleToCart(page, "makeup-bag");
  await checkoutToPayment(page);
  await page.getByLabel("MTN MoMo").filter({ visible: true }).check();
  await page
    .getByLabel("Paying phone")
    .filter({ visible: true })
    .fill("+250788123000");
  await button(page, /^Pay RWF/).click();
  await expect(page).toHaveURL(/\/payment\//);
  await expect(button(page, "Enable order alerts")).toBeVisible();
  await expect(page).toHaveURL(/\/orders\//, { timeout: 90000 });
  const enable = button(page, "Enable order alerts");
  await expect(enable).toBeEnabled();
  const prompts = () =>
    page.evaluate(() => Number(sessionStorage.getItem("test-prompts") || 0));
  expect(await prompts()).toBe(0);
  await enable.click();
  await expect(enable).toBeEnabled();
  expect(await prompts()).toBe(1);
  await enable.click();
  const manage = page
    .getByRole("link", { name: /Alerts on for this order/ })
    .filter({ visible: true });
  await expect(manage).toBeVisible();
  expect(await prompts()).toBe(2);
  await page.reload();
  await expect(manage).toBeVisible();
  await manage.click();
  const stop = button(page, "Turn off alerts on this device");
  await expect(stop).toBeVisible();
  await context.setOffline(true);
  await stop.click();
  await expect(
    page.getByText(/Waiting for confirmation/).filter({ visible: true }),
  ).toBeVisible();
  await context.setOffline(false);
  await expect(stop).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("bb_push_withdraw")))
    .toBeNull();
  expect(await prompts()).toBe(2);
});

test("saved content opens offline in French at a narrow viewport and remains keyboard accessible", async ({
  page,
  context,
}) => {
  await page.addInitScript(() => localStorage.setItem("bb_pwa_language", "fr"));
  await page.goto("/products/makeup-bag");
  await ready(page);
  await context.setOffline(true);
  const runs: number[] = [];
  for (let i = 0; i < 3; i++) {
    await page.goto("/");
    await expect(heading(page, "Vous êtes hors ligne")).toBeVisible();
    await expect(button(page, "Ajouter au panier").first()).toBeEnabled();
    runs.push(Math.round(await page.evaluate(() => performance.now())));
  }
  console.log(
    "Warm offline launch to usable saved content, Chromium 360x780 (ms)",
    runs.join(", "),
  );
  await expectNoHorizontalScroll(page);
  expect(await axeViolations(page)).toEqual([]);
  await page.keyboard.press("Tab");
  await expect(button(page, "English")).toBeFocused();
  await page.setViewportSize({ width: 320, height: 640 });
  await expectNoHorizontalScroll(page);
  await button(page, "English").click();
  await expect(heading(page, "You’re offline")).toBeVisible();
  await expect(
    page.getByText(/This selection isn’t saved/).filter({ visible: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 780, height: 360 });
  await expectNoHorizontalScroll(page);
});

test("edits from the open storefront preserve a conflicting live quantity until the shopper decides", async ({
  page,
  context,
}) => {
  await page.goto("/products/makeup-bag");
  await ready(page);
  const remote = async () => (await context.request.get("/api/v1/cart")).json();
  const product = await (
    await context.request.get("/api/v1/catalog/products/makeup-bag")
  ).json();
  const cart = await remote();
  await context.setOffline(true);
  await button(page, "Add to cart").click();
  await expect(
    page
      .getByRole("link", { name: "Review pending cart changes" })
      .filter({ visible: true }),
  ).toBeVisible();
  const update = await context.request.post("/api/v1/cart/lines", {
    headers: {
      origin: appOrigin(),
      "Idempotency-Key": crypto.randomUUID(),
    },
    data: {
      expectedVersion: cart.version,
      quantity: 2,
      variantId: product.variants[0].id,
    },
  });
  expect(update.status()).toBe(200);
  await context.setOffline(false);
  await page.goto("/app-settings");
  await expect(
    page.getByText("Online quantity · 2").filter({ visible: true }),
  ).toBeVisible();
  await expect(button(page, "Check for updates")).toBeDisabled();
  expect((await remote()).lines).toMatchObject([{ quantity: 2 }]);
  await button(page, "Discard this change").click();
  await expect(button(page, "Keep changes")).toBeFocused();
  await expect(
    page
      .getByText(/Discard the saved change to Makeup Bag/)
      .filter({ visible: true }),
  ).toBeVisible();
  await button(page, "Keep changes").click();
  expect((await remote()).lines).toMatchObject([{ quantity: 2 }]);
  await button(page, "Use my change").click();
  await expect(
    page.getByText(/No changes waiting/).filter({ visible: true }),
  ).toBeVisible();
  expect((await remote()).lines).toMatchObject([{ quantity: 1 }]);
});

test("clearing downloads and cancelling discard keep a queued cart while offline", async ({
  page,
}) => {
  await offlineAdd(page);
  await button(page, "Clear downloaded products").click();
  await expect(button(page, /Add one/).first()).toBeEnabled();
  await button(page, "Discard all changes").click();
  await expect(button(page, "Keep changes")).toBeFocused();
  await button(page, "Keep changes").click();
  await expect(button(page, /Add one/).first()).toBeEnabled();
  await button(page, "Discard all changes").click();
  await button(page, "Yes, discard").click();
  await expect(
    page.getByText("Your cart is empty.").filter({ visible: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByText("Your cart is empty.").filter({ visible: true }),
  ).toBeVisible();
});

// Whether the page has fetched `path` and then had no request in flight for 250 ms.
function quietAfter(page: Page, path: string) {
  const open = new Set<Request>();
  let seen = false;
  let last = Date.now();
  page.on("request", (r) => {
    open.add(r);
    last = Date.now();
  });
  const done = (r: Request) => {
    open.delete(r);
    last = Date.now();
    if (new URL(r.url()).pathname === path) seen = true;
  };
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  return () => seen && open.size === 0 && Date.now() - last >= 250;
}

test("a waiting update is opt-in and an open tab respects rollback without reloading", async ({
  page,
  request,
}) => {
  const quiet = quietAfter(page, "/help/privacy");
  await page.goto("/app-settings");
  await ready(page);
  await installWaitingWorker(page);
  const apply = button(page, "Install update");
  await expect(apply).toBeEnabled();
  // At 360 px, clicking the button scrolls the Privacy link below it into view, and Next.js
  // prefetches that page. Chromium stops the current worker before it activates the update. A
  // prefetch that reaches the worker while it stops restarts it, and the update then waits until
  // the tab closes (issue #96). The app still tells the shopper to reopen BeautyBOX, which is
  // correct, but this test needs the open tab to switch now. So scroll first and let the
  // prefetch finish: then the update is the only work in flight.
  await page
    .getByRole("link", { name: "How BeautyBOX uses this device" })
    .filter({ visible: true })
    .scrollIntoViewIfNeeded();
  await apply.scrollIntoViewIfNeeded();
  await expect.poll(quiet).toBe(true);
  const first = await page.evaluate(() => performance.timeOrigin);
  await apply.click();
  await expect(
    page.getByText(/Update installed/).filter({ visible: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller?.scriptURL),
    )
    .toContain("?candidate");
  await configure(request, off);
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect
    .poll(() =>
      page.evaluate(async () =>
        Boolean(await navigator.serviceWorker.getRegistration()),
      ),
    )
    .toBe(false);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(first);
  await expect(heading(page, "App updates")).toHaveCount(0);
});

test("online cart remains usable when device storage is unavailable", async ({
  page,
  context,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, "indexedDB", {
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    }),
  );
  await page.goto("/products/makeup-bag");
  await button(page, "Add to cart").click();
  await expect(
    page.getByText("Added to cart", { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  expect(
    (await (await context.request.get("/api/v1/cart")).json()).lines,
  ).toMatchObject([{ quantity: 1 }]);
  await page.goto("/app-settings");
  await expect(
    page.getByText("Device storage unavailable").filter({ visible: true }),
  ).toBeVisible();
});
