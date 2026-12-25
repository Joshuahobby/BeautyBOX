import { randomUUID } from "node:crypto";
import type { Locator, Page, Route } from "@playwright/test";
import {
  accountShop, address, BAG, baseline, button, buy, codeFor, COMB, confirmed, expectSound, field, finishSignIn, guard, heading, headerLink,
  holdRows, link, otherCode, patchSettings, refused, signIn, sql, text,
} from "./account-helpers";
import { expect, test } from "./fixtures";
import { addSimpleToCart, appOrigin, checkoutToPayment, pay } from "./helpers";
import { newOrderReference } from "../../src/modules/orders/reference";

// Phase 2 M4a (DR-199 to DR-201): the edges of the account journeys, on one phone width. Reloads, lost
// answers, other tabs, sign-ins that end or are replaced, and what a shopper leaves behind on a device.
// A lost answer is a real request whose answer never reaches the page: the server did its work.

accountShop();
test.use({ viewport: { width: 390, height: 780 }, contextOptions: { reducedMotion: "reduce" } });

/** One stands right above the other. */
async function expectAbove(upper: Locator, lower: Locator) {
  const [a, b] = [(await upper.boundingBox())!, (await lower.boundingBox())!];
  const gap = b.y - (a.y + a.height);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(32);
}
const customerId = async (email: string) => (await sql<{ id: string }>("SELECT id FROM commerce.customer_profiles WHERE email = $1", [email]))[0]!.id;
const cartQuantities = async (page: Page) =>
  ((await (await page.context().request.get("/api/v1/cart")).json()) as { lines: { quantity: number }[] }).lines.map((line) => line.quantity);
/** Lets the server answer once and drops the answer on its way back. */
async function loseOneAnswer(page: Page, url: string | RegExp, method = "POST") {
  let lost = false;
  await page.route(url, async (route: Route) => {
    if (lost || route.request().method() !== method) return route.fallback();
    lost = true;
    await route.fetch();
    await route.abort("connectionreset");
  });
}
/**
 * The page's own first question about the sign-in is answered: this tab carries the mark of the current sign-in.
 * Before that, a sign-in ended by a test would be noticed by that question, and the page would leave by itself.
 */
const knowsSignIn = (page: Page) =>
  page.waitForFunction(() => {
    const visit = localStorage.getItem("bb_account_visit");
    return visit !== null && sessionStorage.getItem("bb_account_here") === visit;
  });
/** What Chrome does when it restores a page from its memory. */
const comeBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
/**
 * A device with order alerts: the browser's own subscription is imitated. Returns what the page asks of the server.
 * While the browser keeps the entry `slowStop`, turning them off takes as long as the page allows (three seconds).
 */
async function withOrderAlerts(page: Page) {
  await page.addInitScript(() => {
    const kept = { endpoint: "https://push.example.test/first", toJSON: () => ({ endpoint: "https://push.example.test/first", keys: { p256dh: "x", auth: "y" } }), unsubscribe: async () => true };
    ServiceWorkerContainer.prototype.getRegistration = async () => ({ pushManager: { getSubscription: async () => (localStorage.getItem("slowStop") ? new Promise(() => {}) : kept) } }) as never;
  });
  const asked: string[] = [];
  await page.route("**/api/v1/mobile-app/alerts", (route) => {
    asked.push(route.request().method());
    return route.fulfill({ status: 204 });
  });
  return asked;
}
const HINT = "bb_account_hint";
const hint = async (page: Page) => (await page.context().cookies()).some(({ name }) => name === HINT);
/** What the server still holds for the checkout that is open in this browser. */
async function heldDetails(page: Page) {
  const read = async <T,>(path: string) => (await (await page.context().request.get(`/api/v1${path}`)).json()) as T;
  const { checkoutId } = await read<{ checkoutId: string }>("/cart");
  const { recipient, destination, quote } = await read<Record<"recipient" | "destination" | "quote", { name?: string } | null>>(`/checkouts/${checkoutId}`);
  return { recipient: recipient?.name ?? null, destination: destination !== null, quote: quote !== null };
}
const EMPTIED = { recipient: null, destination: false, quote: false };
const endSessions = async (email: string) => sql("UPDATE commerce.customer_sessions SET revoked_at = now() WHERE customer_id = $1", [await customerId(email)]);
const openCheckout = async (page: Page) => {
  await page.goto("/cart");
  await button(page, "Continue to checkout").click();
  await expect(heading(page, "Your details")).toBeVisible();
};
const typeDetails = async (page: Page, name = "Private Person") => {
  await field(page, "Recipient name").fill(name);
  await field(page, "Delivery phone").fill("0788 555 333");
};
/** Copies of one order in the account, so that its history has a second page. */
async function copiesInAccount(orderId: string, customer: string, count: number) {
  const copy = (table: string, patch: string, where: string) =>
    `INSERT INTO commerce.${table} SELECT (jsonb_populate_record(NULL::commerce.${table}, to_jsonb(t) || ${patch})).* FROM commerce.${table} t WHERE ${where}`;
  for (let i = 1; i <= count; i++)
    await sql(
      `WITH c AS (${copy("checkouts", "jsonb_build_object('id', $3::uuid)", "t.id = (SELECT checkout_id FROM commerce.orders WHERE id = $1::uuid)")}),
            o AS (${copy("orders", "jsonb_build_object('id', $2::uuid, 'checkout_id', $3::uuid, 'reference', $4::text, 'created_at', now() - make_interval(hours => $6::int))", "t.id = $1::uuid")}),
            v AS (${copy("vendor_orders", "jsonb_build_object('id', gen_random_uuid(), 'order_id', $2::uuid, 'reference', $4::text || substr(t.reference, 13))", "t.order_id = $1::uuid")}),
            l AS (${copy("order_lines", "jsonb_build_object('id', gen_random_uuid(), 'order_id', $2::uuid)", "t.order_id = $1::uuid")})
       INSERT INTO commerce.order_claims (order_id, customer_id, proof) VALUES ($2::uuid, $5::uuid, 'EMAIL_CODE')`,
      [orderId, randomUUID(), randomUUID(), newOrderReference(), customer, i],
    );
}

test("the privacy text is today's while accounts are off, and says more while they are on", async ({ page }) => {
  await patchSettings({ shopper_accounts_enabled: false });
  await page.goto("/help/privacy");
  await expect(text(page, /Last updated: 13 December 2026/)).toBeVisible();
  await expect(text(page, /bb_account/)).toHaveCount(0);
  await patchSettings({ shopper_accounts_enabled: true });
  await page.goto("/help/privacy");
  await expect(text(page, /Last updated: 24 December 2026/)).toBeVisible();
  await expect(text(page, /bb_account keeps you signed in for 30 days/)).toBeVisible();
  await expect(text(page, /bb_account_hint also lasts 30 days and tells the page that it can ask who is signed in/)).toBeVisible();
  await expect(text(page, /We have not set a date for deleting this record of account actions\./)).toBeVisible();
  await expect(text(page, /You can delete your account from your account page when your saved orders and any refunds are finished\./)).toBeVisible();
  await expectSound(page, "privacy with accounts on");
});

// ---- The code step -------------------------------------------------------------------------------------------

test("the wait, an expired code and a new code all work after a reload", async ({ page }) => {
  const email = address();
  await page.goto("/login");
  await field(page, "E-mail address").fill(email);
  await button(page, "E-mail me a code").click();
  await expect(heading(page, "Enter your code")).toBeVisible();
  const first = await codeFor(email);
  await page.reload();
  // The minute is still running.
  await expect(button(page, /^New code in \d+ seconds?$/)).toBeDisabled();
  await button(page, "Use another e-mail address").click();
  await expect(field(page, "E-mail address")).toBeFocused();
  await field(page, "E-mail address").fill("somebody@example.test");
  await expect(button(page, /^Try again in \d+ seconds?$/)).toBeDisabled();

  // The wait is over; the page no longer knows the address, and the code it has still works.
  await field(page, "E-mail address").fill(email);
  await page.evaluate(() => sessionStorage.removeItem("bb_code_wait_login"));
  await sql("UPDATE commerce.customer_codes SET created_at = created_at - interval '2 minutes' WHERE email = $1", [email]);
  await page.reload();
  await field(page, "E-mail address").fill(email);
  await button(page, "E-mail me a code").click();
  await expect(heading(page, "Enter your code")).toBeVisible();
  await expect.poll(() => codeFor(email)).not.toBe(first);
  const second = await codeFor(email);
  await page.evaluate(() => sessionStorage.removeItem("bb_code_wait_login"));
  await page.reload();
  await button(page, "Send another code").click();
  await expect(text(page, "Enter your e-mail address again to get a new code.")).toBeVisible();
  await expect(field(page, "E-mail address")).toBeFocused();
  await button(page, "Enter the code you have").click();
  await expect(field(page, "6-digit code")).toBeFocused();

  // Ten minutes later.
  await page.evaluate(() => {
    const kept = JSON.parse(sessionStorage.getItem("bb_code_login")!) as { codeId: string };
    sessionStorage.setItem("bb_code_login", JSON.stringify({ ...kept, expiresAt: new Date(Date.now() - 1000).toISOString() }));
  });
  const old = await page.evaluate(() => sessionStorage.getItem("bb_code_login"));
  await page.reload();
  await expect(text(page, "Your code has expired. Ask for a new one.")).toBeVisible();
  await expect(heading(page, "Sign in or create an account")).toBeVisible();

  // Still in time after all: the same code signs in.
  await page.evaluate((value) => {
    const kept = JSON.parse(value!) as { codeId: string };
    sessionStorage.setItem("bb_code_login", JSON.stringify({ ...kept, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  }, old);
  await page.reload();
  await field(page, "6-digit code").fill(second);
  await button(page, "Sign in").click();
  await expect(page).toHaveURL(`${appOrigin()}/account`);
});

test("asking for another code keeps the focus and names the inbox", async ({ page }) => {
  const email = address();
  await page.clock.install();
  await page.goto("/login");
  await field(page, "E-mail address").fill(email);
  await button(page, "E-mail me a code").click();
  await expect(text(page, `Check the inbox of ${email} for a 6-digit code. It works for 10 minutes.`)).toBeVisible();
  await sql("UPDATE commerce.customer_codes SET created_at = created_at - interval '2 minutes' WHERE email = $1", [email]);
  await page.clock.fastForward("01:01");
  await button(page, "Send another code").click();
  await expect(text(page, `Check the inbox of ${email} for a new 6-digit code. It works for 10 minutes.`)).toBeVisible();
  await expect(field(page, "6-digit code")).toBeFocused();
  // The sentence belongs to the field, together with the field's own help.
  await expect(field(page, "6-digit code")).toHaveAccessibleDescription(new RegExp(`${email} for a new 6-digit code.*Can't find it\\?`));
});

test("every answer Google can come back with has its own words", async ({ page }) => {
  const words: Record<string, string> = {
    "staff-address": "This Google address belongs to a BeautyBOX staff account.",
    "not-allowed": "We could not sign you in with that Google account.",
    restart: "That Google sign-in is no longer valid.",
    cancelled: "You did not finish signing in with Google.",
    unavailable: "Google sign-in is not available at the moment.",
  };
  for (const [error, title] of Object.entries(words)) {
    await page.goto(`/login?error=${error}`);
    await expect(text(page, title), error).toBeVisible();
    // A reload does not repeat it.
    await expect(page).toHaveURL(`${appOrigin()}/login`);
  }
  await page.goto("/login?error=toString");
  await expect(heading(page, "Sign in or create an account")).toBeVisible();
  await expect(page.locator("main").getByRole("status").filter({ hasText: /Google/ }).filter({ visible: true })).toHaveCount(0);
});

test("a guest goes back to the order they came from, when this browser opens it", async ({ page, browser }) => {
  const order = await buy(page);
  await page.goto(`/login?next=${encodeURIComponent(order.path)}`);
  await expect(link(page, "Continue as guest")).toHaveAttribute("href", order.path);
  const other = await browser.newContext({ baseURL: appOrigin() });
  const stranger = await other.newPage();
  await stranger.goto(`/login?next=${encodeURIComponent(order.path)}`);
  await expect(link(stranger, "Continue as guest")).toHaveAttribute("href", "/order-access");
  await other.close();
});

// ---- The account page ----------------------------------------------------------------------------------------

test("deleting asks for the word, survives a reload, and explains a refusal", async ({ page, context }) => {
  const errors = guard(context);
  const email = address();
  await signIn(page, email);
  const order = await buy(page);
  await page.goto("/account");
  await button(page, "Delete my account").click();
  const dialog = page.getByRole("dialog", { name: "Delete your account?" }).filter({ visible: true });
  await expect(dialog).toContainText("Write down the order numbers if you may need help later.");
  await expect(dialog).toContainText("If you also sell on BeautyBOX, your shop stays open.");
  await dialog.getByRole("button", { name: "E-mail me a code to confirm" }).click();
  await expect(dialog.getByLabel("6-digit code", { exact: true })).toBeFocused();
  await expect(dialog.getByLabel("6-digit code", { exact: true })).toHaveAccessibleDescription(new RegExp(`Check the inbox of ${email}`));
  const kept = await page.evaluate(() => JSON.stringify({ ...sessionStorage }));
  expect(kept).not.toContain(email);

  // Reading the e-mail made the phone load the page again: the dialog is where it was.
  await page.reload();
  await expect(dialog).toBeVisible();
  const code = dialog.getByLabel("6-digit code", { exact: true });
  const word = dialog.getByLabel("Type DELETE to confirm", { exact: true });
  const remove = dialog.getByRole("button", { name: "Delete my account for good" });
  await expect(remove).toBeEnabled();
  const right = await codeFor(email);
  await code.fill(otherCode(right));
  await word.fill("DELETE");
  await remove.click();
  await expect(dialog.getByText("This code is not right or has expired. Check the 6 digits, or ask for a new code.")).toBeVisible();
  await expect(code).toBeFocused();
  await code.fill(right);
  await remove.click();
  const refusal = dialog.getByRole("alert").filter({ hasText: order.reference }).filter({ visible: true });
  await expect(refusal).toContainText(`Order ${order.reference} is not finished yet.`);
  // Seen without scrolling, right above the button that was pressed, and with the focus.
  await expect(refusal).toBeInViewport({ ratio: 0.99 });
  await expectAbove(refusal, remove);
  await expect(page.locator(":focus")).toContainText(order.reference);
  await expect(refusal.getByRole("link", { name: "Message us on WhatsApp" })).toHaveAttribute("href", new RegExp(encodeURIComponent(order.reference)));
  await expectSound(page, "a refused deletion");

  // Closed on purpose: a reload leaves it closed.
  await dialog.getByRole("button", { name: "Keep my account" }).click();
  await page.reload();
  await expect(heading(page, "Your account")).toBeVisible();
  await expect(dialog).toHaveCount(0);

  // The answer to a deletion that worked is lost: pressing again finds the account gone.
  await sql("UPDATE commerce.orders SET state = 'DELIVERED' WHERE id = $1", [order.id]);
  await sql("UPDATE commerce.customer_codes SET created_at = created_at - interval '2 minutes' WHERE email = $1", [email]);
  await page.evaluate(() => sessionStorage.removeItem("bb_code_wait_deletion"));
  await page.reload();
  await button(page, "Delete my account").click();
  await dialog.getByRole("button", { name: "E-mail me a code to confirm" }).click();
  await expect(code).toBeVisible();
  await expect.poll(() => codeFor(email)).not.toBe(right);
  await code.fill(await codeFor(email));
  await word.fill("DELETE");
  await loseOneAnswer(page, "**/api/v1/account/deletion");
  await remove.click();
  await expect(dialog.getByRole("alert").filter({ visible: true })).toBeVisible();
  await remove.click();
  await expect(text(page, "Your account is deleted.")).toBeVisible();
  errors.expectClean([refused(401, "/account/deletion"), refused(409, "/account/deletion"), /ERR_CONNECTION_RESET.*deletion/]);
});

test("a code for the deletion that could not be sent says so above its button, and the dialog stays closed on a later visit", async ({ page }) => {
  await signIn(page, address());
  await page.goto("/shop");
  await headerLink(page, "Your account").click();
  await expect(heading(page, "Your account")).toBeVisible();
  await button(page, "Delete my account").click();
  const dialog = page.getByRole("dialog", { name: "Delete your account?" }).filter({ visible: true });
  const ask = dialog.getByRole("button", { name: "E-mail me a code to confirm" });
  await page.route("**/api/v1/account/deletion-code", (route) => route.abort("internetdisconnected"));
  await ask.click();
  const alert = dialog.getByRole("alert").filter({ visible: true });
  await expect(alert).toBeInViewport({ ratio: 0.99 });
  await expectAbove(alert, ask);
  await page.unroute("**/api/v1/account/deletion-code");
  await ask.click();
  await expect(dialog.getByLabel("6-digit code", { exact: true })).toBeFocused();
  await expect(alert).toHaveCount(0);

  // Away inside the shop, and back: it does not open by itself.
  await page.goBack();
  await expect(page).toHaveURL(`${appOrigin()}/shop`);
  await headerLink(page, "Your account").click();
  await expect(heading(page, "Your account")).toBeVisible();
  await expect(button(page, "Delete my account")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expect(dialog).toHaveCount(0);
});

test("a code for the deletion that arrives after the shopper went on does not open the dialog later", async ({ page }) => {
  await signIn(page, address());
  await page.goto("/shop");
  await headerLink(page, "Your account").click();
  await expect(heading(page, "Your account")).toBeVisible();
  await button(page, "Delete my account").click();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/account/deletion-code", async (route) => {
    await held;
    await route.fallback();
  });
  const answered = page.waitForResponse("**/api/v1/account/deletion-code");
  await button(page, "E-mail me a code to confirm").click();
  await page.goBack();
  await expect(page).toHaveURL(`${appOrigin()}/shop`);
  await expect(heading(page, "Your account")).toHaveCount(0);
  release();
  expect((await answered).status()).toBe(202);
  await page.waitForLoadState("networkidle");
  expect(await page.evaluate(() => sessionStorage.getItem("bb_code_deletion"))).toBeNull();
  await headerLink(page, "Your account").click();
  await expect(button(page, "Delete my account")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Delete your account?" })).toHaveCount(0);
});

test("a saved name is no longer called saved while it is being changed", async ({ page }) => {
  await signIn(page, address());
  const name = page.getByLabel(/^Your name/).filter({ visible: true });
  await name.fill("Synthetic Name");
  await button(page, "Save name").click();
  await expect(text(page, "Your name is saved.")).toBeVisible();
  await name.press("End");
  await name.press("x");
  await expect(text(page, "Your name is saved.")).toHaveCount(0);
});

test("signing out is above the favourites, which show ten at first", async ({ page }) => {
  const email = address();
  await signIn(page, email);
  await sql(
    `INSERT INTO commerce.customer_favorites (customer_id, product_id)
     SELECT $1::uuid, id FROM commerce.products WHERE publish_state = 'PUBLISHED' ORDER BY slug LIMIT 12`,
    [await customerId(email)],
  );
  await page.reload();
  const favourites = page.getByRole("region", { name: "Favourites" }).filter({ visible: true });
  const removes = favourites.getByRole("button", { name: /^Remove/ }).filter({ visible: true });
  await expect(removes).toHaveCount(10);
  const top = async (name: string) => (await heading(page, name).boundingBox())!.y;
  expect(await top("Sign out")).toBeLessThan(await top("Favourites"));
  await expectSound(page, "account with many favourites");
  await button(page, /^Show all favourites/).click();
  await expect(removes).toHaveCount(12);
  await expect(page.locator(":focus")).toHaveCount(1);
});

test("a failed sign-out says so, and a sign-in that had ended is not called a sign-out", async ({ page }) => {
  const alertsOff = await withOrderAlerts(page);
  await signIn(page, address());
  const alert = page.locator("main").getByRole("alert").filter({ visible: true });
  // The check before it fails too: the sign-out is sent all the same.
  const sent: string[] = [];
  await page.route("**/api/v1/account/session*", (route) => {
    sent.push(route.request().method());
    return route.abort("internetdisconnected");
  });
  await button(page, "Sign out").click();
  await expect.poll(() => sent).toContain("DELETE");
  await expect(alert).toContainText("You may still be signed in on this device. Try again.");
  // Still signed in, as far as anybody knows: the alerts about their orders go on.
  expect(alertsOff).toEqual([]);
  await page.unroute("**/api/v1/account/session*");
  await page.route("**/api/v1/account/session*", (route) => (route.request().method() === "DELETE" ? route.abort("internetdisconnected") : route.fallback()));
  await button(page, "Sign out").click();
  await expect(button(page, "Sign out")).toBeEnabled();
  await expect(alert).toContainText("You may still be signed in on this device. Try again.");
  await page.unroute("**/api/v1/account/session*");

  await sql("UPDATE commerce.customer_sessions SET revoked_at = now(), created_at = created_at WHERE revoked_at IS NULL AND created_at > now() - interval '5 minutes'");
  await button(page, "Sign out").click();
  await expect(text(page, "You were already signed out on this device.")).toBeVisible();
  await expect(text(page, "You are signed out.")).toHaveCount(0);
});

test("a sign-out that meets a busy order changes nothing, says so and works on the next press", async ({ page }) => {
  const alertsOff = await withOrderAlerts(page);
  await signIn(page, address());
  await addSimpleToCart(page, COMB);
  await checkoutToPayment(page);
  await page.goto("/account");
  await expect(headerLink(page, "Your account")).toBeVisible();
  const { checkoutId } = (await (await page.context().request.get("/api/v1/cart")).json()) as { checkoutId: string };
  for (const press of ["Sign out", "Sign out on all devices"]) {
    const release = await holdRows("SELECT id FROM commerce.checkouts WHERE id = $1 FOR UPDATE", [checkoutId]);
    try {
      await button(page, press).click();
      const alert = page.locator("main").getByRole("alert").filter({ visible: true });
      await expect(alert).toContainText("One of your orders is being updated. Please try again in a moment.");
      await expect(alert).toContainText("You are still signed in on this device.");
      await expect(button(page, press)).toBeEnabled();
    } finally {
      await release();
    }
    await expect(text(page, /were cleared|You are signed out|already signed out/)).toHaveCount(0);
    expect(await hint(page)).toBe(true);
    expect((await heldDetails(page)).recipient).toBe("Demo Recipient");
    // They are still signed in, so the alerts about their orders go on.
    expect(alertsOff).toEqual([]);
  }
  await button(page, "Sign out").click();
  await expect(text(page, "You are signed out.")).toBeVisible();
  await expect(text(page, /Delivery details at checkout were cleared\./)).toBeVisible();
  expect(alertsOff).toContain("DELETE");
  expect(await heldDetails(page)).toEqual(EMPTIED);
});

test("a sign-out does not wait for a check that never answers", async ({ page }) => {
  const alertsOff = await withOrderAlerts(page);
  const email = address();
  await signIn(page, email);
  await page.route("**/api/v1/account/session*", (route) => (route.request().method() === "GET" ? new Promise(() => {}) : route.fallback()));
  await button(page, "Sign out").click();
  await expect(text(page, "You are signed out.")).toBeVisible();
  expect(alertsOff).toContain("DELETE");
  expect(await sql("SELECT id FROM commerce.customer_sessions WHERE customer_id = $1 AND revoked_at IS NULL", [await customerId(email)])).toHaveLength(0);
});

test("a sign-out says that checkout was cleared only when that is known", async ({ page, context }) => {
  const CLEARED_TOO = /Delivery details at checkout were cleared/;
  // The cookies ran out while the page stayed open: nobody told the server, and it still holds the details.
  await signIn(page, address());
  await addSimpleToCart(page, COMB);
  await checkoutToPayment(page);
  await page.goto("/account");
  await expect(headerLink(page, "Your account")).toBeVisible();
  await context.clearCookies({ name: /^bb_account/ });
  await button(page, "Sign out").click();
  await expect(text(page, "You were already signed out on this device.")).toBeVisible();
  await expect(text(page, CLEARED_TOO)).toHaveCount(0);
  expect((await heldDetails(page)).recipient).toBe("Demo Recipient");

  // Ended elsewhere: the check that comes first told the server, which emptied the checkout.
  const email = address();
  await signIn(page, email);
  await expect(headerLink(page, "Your account")).toBeVisible();
  await knowsSignIn(page);
  await endSessions(email);
  await button(page, "Sign out").click();
  await expect(text(page, "You were already signed out on this device.")).toBeVisible();
  await expect(text(page, CLEARED_TOO)).toBeVisible();
  expect(await heldDetails(page)).toEqual(EMPTIED);
});

test("signing out on all devices ends the other device too", async ({ page, browser }) => {
  const email = address();
  await signIn(page, email);
  const otherDevice = await browser.newContext({ baseURL: appOrigin() });
  const phone = await otherDevice.newPage();
  // The second code for one address: its minute is over.
  await sql("UPDATE commerce.customer_codes SET created_at = created_at - interval '2 minutes' WHERE email = $1", [email]);
  const before = await codeFor(email);
  await phone.goto("/login");
  await field(phone, "E-mail address").fill(email);
  await button(phone, "E-mail me a code").click();
  await expect.poll(() => codeFor(email)).not.toBe(before);
  await field(phone, "6-digit code").fill(await codeFor(email));
  await button(phone, "Sign in").click();
  await expect(text(phone, email)).toBeVisible();

  await button(page, "Sign out on all devices").click();
  await expect(text(page, "You are signed out on all devices.")).toBeVisible();
  await phone.reload();
  await expect(phone).toHaveURL(/\/login\?next=%2Faccount$/);
  await expect(text(phone, email)).toHaveCount(0);
  await otherDevice.close();
});

// ---- Orders ---------------------------------------------------------------------------------------------------

test("the order list loads more, counts the products it leaves out and uses the order page's words", async ({ page, context }) => {
  const errors = guard(context);
  const email = address();
  await signIn(page, email);
  const order = await buy(page, [COMB, BAG, "pure-zen-cleanser", "unscented-hand-cream"]);
  await copiesInAccount(order.id, await customerId(email), 21);
  await page.goto("/orders");
  const saved = page.getByRole("region", { name: "Saved to your account" }).filter({ visible: true });
  await expect(saved.getByRole("listitem")).toHaveCount(20);
  await expect(saved.getByRole("listitem").first()).toContainText(/ and 1 more/);
  await button(page, "Load more").click();
  await expect(saved.getByRole("listitem")).toHaveCount(22);
  await expect(text(page, "2 more orders loaded.")).toBeVisible();
  await expect(saved.getByRole("listitem").nth(20).getByRole("link")).toBeFocused();
  await expect(button(page, "Load more")).toHaveCount(0);

  await sql("UPDATE commerce.orders SET state = 'AWAITING_PAYMENT', payment_state = 'PENDING' WHERE id IN (SELECT order_id FROM commerce.order_claims WHERE customer_id = $1)", [
    await customerId(email),
  ]);
  await page.goto("/orders");
  await expect(saved.getByRole("listitem").first().getByText("Waiting for payment", { exact: true })).toBeVisible();
  await page.goto(order.path);
  await expect(text(page, "Waiting for payment").first()).toBeVisible();
  await expect(text(page, "Pending")).toHaveCount(0);
  await expect(text(page, "Waiting for payment confirmation")).toBeVisible();

  // Paid once and refunded since: not confirmed, and nobody is asked for money again.
  await sql("UPDATE commerce.orders SET state = 'PAID', payment_state = 'REFUNDED' WHERE id IN (SELECT order_id FROM commerce.order_claims WHERE customer_id = $1)", [
    await customerId(email),
  ]);
  await page.goto("/orders");
  await expect(saved.getByRole("listitem").first().getByText("Pending", { exact: true })).toBeVisible();
  await page.goto(order.path);
  await expect(text(page, "Pending")).toBeVisible();
  for (const wrong of ["Order confirmed", "Waiting for payment"]) await expect(text(page, wrong)).toHaveCount(0);
  errors.expectClean();
});

test("saving an order shows where the outcome is, also when somebody else saved it first", async ({ page, context }) => {
  const errors = guard(context);
  const mine = await buy(page);
  await signIn(page, address(), "/orders");
  await expect(text(page, "You can open these orders on this device. Save them to your account to find them on any device.")).toBeVisible();
  // Busy until the list has been read again.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/account/orders", async (route) => {
    await held;
    await route.fallback();
  });
  const save = page.getByRole("region", { name: "On this device" }).getByRole("button");
  await save.click();
  await expect(text(page, `Order ${mine.reference} is saved to your account.`)).toBeVisible();
  await expect(save).toHaveAttribute("aria-busy", "true");
  release();
  await expect(save).toHaveCount(0);
  await page.unroute("**/api/v1/account/orders");
  const notice = page.getByRole("status").filter({ hasText: `Order ${mine.reference} is saved to your account.` }).filter({ visible: true });
  await expect(notice).toBeVisible();
  await expect(page.locator(":focus")).toContainText(`Order ${mine.reference} is saved to your account.`);

  // Another account saves the next order while this page is open.
  await sql("UPDATE commerce.order_claims SET revoked_at = now(), revoked_reason = 'SYNTHETIC_TEST' WHERE order_id = $1", [mine.id]);
  await page.reload();
  await expect(button(page, `Save to my account (order ${mine.reference})`)).toBeVisible();
  const [other] = await sql<{ id: string }>("INSERT INTO commerce.customer_profiles (email) VALUES ($1) RETURNING id", [address("other")]);
  await sql("INSERT INTO commerce.order_claims (order_id, customer_id, proof) VALUES ($1, $2, 'EMAIL_CODE')", [mine.id, other!.id]);
  await button(page, `Save to my account (order ${mine.reference})`).click();
  const refusal = page.getByRole("alert").filter({ hasText: "This order is already saved to another account." }).filter({ visible: true });
  await expect(refusal).toBeVisible();
  await expect(refusal.getByRole("link", { name: "Message us on WhatsApp" })).toHaveAttribute("href", new RegExp(encodeURIComponent(mine.reference)));
  await expect(button(page, `Save to my account (order ${mine.reference})`)).toBeEnabled();
  await expectSound(page, "an order saved to another account");
  errors.expectClean([refused(409, "/claim")]);
});

test("adding an order survives a reload and a lost answer", async ({ page, browser }) => {
  const guestContext = await browser.newContext({ baseURL: appOrigin() });
  const order = await buy(await guestContext.newPage());
  await guestContext.close();
  const recipient = address("order");
  await sql("UPDATE commerce.orders SET recipient_email = $2 WHERE id = $1", [order.id, recipient]);
  await signIn(page, address(), "/orders");
  await field(page, "Order number").fill(order.reference);
  await field(page, "Phone you paid or ordered with").fill("0788 555 111");
  await button(page, "E-mail me a code").click();
  await expect(field(page, "6-digit code")).toBeFocused();
  const code = await codeFor(recipient);
  await page.reload();
  await expect(field(page, "6-digit code")).toBeVisible();
  const afterReload = "If your details matched an order with an e-mail address, we sent a 6-digit code to that address. It works for 10 minutes.";
  await expect(text(page, afterReload)).toBeVisible();
  await expect(field(page, "6-digit code")).toHaveAccessibleDescription(/we sent a 6-digit code to that address/);
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toMatch(new RegExp(`${order.reference}|${recipient}|${code}`));
  await expect(button(page, /^New code in \d+ seconds?$/)).toBeDisabled();

  await loseOneAnswer(page, "**/api/v1/account/claim-codes/*/verify");
  await field(page, "6-digit code").fill(code);
  await button(page, "Add this order").click();
  await expect(page.locator("main").getByRole("alert").filter({ visible: true })).toBeVisible();
  // It had worked: the used code is not called wrong.
  await button(page, "Add this order").click();
  await expect(text(page, "The order is saved to your account.")).toBeVisible();
  await expect(page.locator(":focus")).toContainText("The order is saved to your account.");
  await expect(page.getByRole("region", { name: "Saved to your account" }).getByRole("link", { name: order.reference })).toBeVisible();
  // The form is back, and says how long to wait.
  await expect(button(page, /^Try again in \d+ seconds?$/)).toBeDisabled();
  await expect(page.getByRole("region", { name: "Add an order from another device" }).getByRole("link", { name: "Message us on WhatsApp" })).toBeVisible();
});

test("a claim whose answer was lost is not called wrong, however the number was typed", async ({ page, browser }) => {
  const elsewhere = async () => {
    const context = await browser.newContext({ baseURL: appOrigin() });
    const order = await buy(await context.newPage());
    await context.close();
    return order;
  };
  const [first, next] = [await elsewhere(), await elsewhere()];
  const recipient = address("order");
  await sql("UPDATE commerce.orders SET recipient_email = $2 WHERE id = ANY($1)", [[first.id, next.id], recipient]);
  await signIn(page, address(), "/orders");
  const ask = async (reference: string) => {
    await field(page, "Order number").fill(reference);
    await field(page, "Phone you paid or ordered with").fill("0788 555 111");
    await button(page, "E-mail me a code").click();
    await expect(field(page, "6-digit code")).toBeFocused();
  };
  // Without the dashes, as the server also takes it.
  await ask(first.reference.replaceAll("-", "").toLowerCase());
  const code = await codeFor(recipient);
  await loseOneAnswer(page, "**/api/v1/account/claim-codes/*/verify");
  await field(page, "6-digit code").fill(code);
  await button(page, "Add this order").click();
  await expect(page.locator("main").getByRole("alert").filter({ visible: true })).toBeVisible();
  await button(page, "Add this order").click();
  await expect(text(page, "The order is saved to your account.")).toBeVisible();
  await page.unroute("**/api/v1/account/claim-codes/*/verify");

  // The wait is over. A second code says that it is new.
  const waited = async () => {
    await sql("UPDATE commerce.customer_codes SET created_at = created_at - interval '2 minutes' WHERE email = $1", [recipient]);
    await page.evaluate(() => sessionStorage.removeItem("bb_code_wait_claim"));
    await page.reload();
  };
  await waited();
  await ask(next.reference);
  await expect.poll(() => codeFor(recipient)).not.toBe(code);
  const before = await codeFor(recipient);
  await waited();
  await button(page, "Send another code").click();
  await expect(text(page, "Enter the order number and phone again to get a new code.")).toBeVisible();
  await ask(next.reference);
  await expect(text(page, "If these details match an order with an e-mail address, we sent a new 6-digit code to that address.")).toBeVisible();
  await expect.poll(() => codeFor(recipient)).not.toBe(before);

  // After a reload a mistyped code is only wrong.
  await page.reload();
  const last = await codeFor(recipient);
  await field(page, "6-digit code").fill(otherCode(last));
  await button(page, "Add this order").click();
  await expect(text(page, "This code is not right or has expired. Check the 6 digits, or ask for a new code.")).toBeVisible();
  // The answer is lost and the page loads again: the number is not known any more.
  await loseOneAnswer(page, "**/api/v1/account/claim-codes/*/verify");
  await field(page, "6-digit code").fill(last);
  await button(page, "Add this order").click();
  await expect(page.locator("main").getByRole("alert").filter({ visible: true })).toBeVisible();
  await page.reload();
  await field(page, "6-digit code").fill(last);
  await button(page, "Add this order").click();
  await expect(text(page, "This order may already be saved. Check your orders before you ask for another code.")).toBeVisible();
  await expect(field(page, "6-digit code")).toBeFocused();
});

test("ordering again after a lost answer adds nothing twice, and tells of a bundle that has ended", async ({ page, context }) => {
  const errors = guard(context);
  const [bundle] = await sql<{ id: string }>(
    `INSERT INTO commerce.bundles (name, percent_off, starts_at, data_origin)
     SELECT $1, 10, now() - interval '1 hour', data_origin FROM commerce.products WHERE slug = $2 RETURNING id`,
    [`Synthetic bundle ${randomUUID().slice(0, 6)}`, COMB],
  );
  try {
    await sql(
      `INSERT INTO commerce.bundle_items (bundle_id, product_id, position)
       SELECT $1::uuid, id, row_number() OVER (ORDER BY slug) - 1 FROM commerce.products WHERE slug = ANY($2)`,
      [bundle!.id, [COMB, BAG]],
    );
    const order = await buy(page, [COMB, BAG]);
    await sql("UPDATE commerce.bundles SET ended_at = now() WHERE id = $1", [bundle!.id]);
    await page.goto(order.path);
    await loseOneAnswer(page, "**/api/v1/orders/*/reorder");
    await button(page, "Order again").click();
    await expect(text(page, "We could not confirm whether that worked. Choose “Order again” once more: nothing is added twice.")).toBeVisible();
    expect(await cartQuantities(page)).toEqual([1, 1]);
    await button(page, "Order again").click();
    await expect(page).toHaveURL(/\/cart$/);
    expect(await cartQuantities(page)).toEqual([1, 1]);
    const banner = page.getByRole("status").filter({ hasText: "We added what we could from your earlier order." }).filter({ visible: true });
    await expect(banner.getByText(/the bundle saving of RWF [\d,]+ has ended/).first()).toBeVisible();
    await expectSound(page, "cart after a bundle ended");
    await button(page, "Close this message").click();
    await expect(page.locator("#cart-heading")).toBeFocused();
    errors.expectClean([/ERR_CONNECTION_RESET.*reorder/]);
  } finally {
    await sql("UPDATE commerce.bundles SET ended_at = COALESCE(ended_at, now()) WHERE id = $1", [bundle!.id]);
  }
});

// ---- Checkout -------------------------------------------------------------------------------------------------

test("a checkout that cannot tell who is signed in says so, asks again, and never stops a guest", async ({ page, context }) => {
  // A guest with a leftover hint and no connection to the session: the worst case for a wrong account.
  await context.addCookies([{ name: "bb_account_hint", value: "1", url: appOrigin() }]);
  const session = "**/api/v1/account/session";
  await page.route(session, (route) => route.abort("internetdisconnected"));
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  const unknown = "We could not check whether you are signed in. This order may be saved to the account open on this device.";
  await expect(text(page, unknown)).toBeVisible();
  await expect(button(page, "Sign out")).toBeVisible();
  await expectSound(page, "checkout, session unknown");
  await expect(text(page, "We still could not check. You can continue and pay.")).toHaveCount(0);
  await button(page, "Try again").click();
  await expect(text(page, "We still could not check. You can continue and pay.")).toBeVisible();
  await expect(text(page, unknown)).toBeVisible();
  await button(page, "Sign out").click();
  await expect(page.locator("main").getByRole("alert").filter({ visible: true })).toBeVisible();
  await expect(text(page, "You are still signed in on this device.")).toHaveCount(0);

  await checkoutToPayment(page);
  await expect(text(page, unknown)).toBeVisible();
  await pay(page, "+250788123000");
  await confirmed(page);

  // The connection is back: the page asks again by itself.
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  await expect(text(page, unknown)).toBeVisible();
  await page.unroute(session);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(text(page, unknown)).toHaveCount(0);
  await expect(link(page, "Have an account? Sign in")).toBeVisible();
});

test("asking again finds the account, and says it", async ({ page }) => {
  await signIn(page, address());
  await addSimpleToCart(page, COMB);
  const session = "**/api/v1/account/session";
  await page.route(session, (route) => route.abort("internetdisconnected"));
  await openCheckout(page);
  await expect(button(page, "Try again")).toBeVisible();
  await page.unroute(session);
  await button(page, "Try again").click();
  await expect(text(page, "This order will be saved to s•••@example.test.")).toBeVisible();
  await expect(page.locator(":focus")).toContainText("This order will be saved to");
});

test("a payment whose order no longer opens here sends a guest on without a wrong reason", async ({ page }) => {
  await addSimpleToCart(page, COMB);
  await checkoutToPayment(page);
  await pay(page, "+250788123002");
  const [order] = await sql<{ id: string }>("SELECT id FROM commerce.orders ORDER BY created_at DESC LIMIT 1");
  // Staff give out a new link only for a paid order, so its effect on this browser is written directly.
  await sql("UPDATE commerce.orders SET guest_access_revoked_at = now() WHERE id = $1", [order!.id]);
  await page.goto("/cart");
  await page.locator("main").getByRole("button", { name: /payment/i }).filter({ visible: true }).first().click();
  const closed = page.getByRole("alert").filter({ hasText: "This order no longer opens on this device." }).filter({ visible: true });
  await expect(closed).toContainText("If you saved the order to an account, sign in to see it. If not, find it with your order number and phone.");
  await expect(closed).not.toContainText("signed out");
  await expect(closed.getByRole("link", { name: "Find an order" })).toHaveAttribute("href", "/order-access");

  // Somebody signs in: no order is named or guessed.
  await signIn(page, address(), "/checkout");
  await expect(closed).toHaveCount(1);
  await expect(closed).toContainText(
    "If the order is saved to your account, you will find it in your orders. If it is saved to another account, sign out, then sign in to that account.",
  );
  await expect(closed.getByRole("link", { name: "See your orders" })).toHaveAttribute("href", "/orders");
  await expect(closed.getByRole("link", { name: "Find an order" })).toHaveCount(0);
  // The bag waits for that payment. It says so, and nothing about the order.
  const PAYING = "A payment for this bag is still being checked. Please try again in a few minutes.";
  await expect(closed).toContainText(PAYING);
  await expect(closed).not.toContainText(/BB-|RWF/);
  await expectSound(page, "a closed order, signed in");

  // Asking again shows that something happens, and says when nothing has changed.
  const STILL = "Still being checked.";
  let answer = () => {};
  const waiting = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/v1/checkouts/*", async (route) => {
    await waiting;
    await route.fallback();
  });
  await expect(closed.getByRole("status").filter({ hasText: STILL })).toHaveCount(0);
  await closed.getByRole("button", { name: "Try again" }).click();
  await expect(closed.getByRole("button", { name: "Checking" })).toBeDisabled();
  answer();
  await expect(closed.getByRole("status").filter({ visible: true })).toHaveText(STILL);
  await expect(closed.getByRole("button", { name: "Try again" })).toBeFocused();
  await page.unroute("**/api/v1/checkouts/*");

  // While the page still asks who is signed in, it says that it is loading.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/account/session", async (route) => {
    await held;
    await route.fallback();
  });
  const answered = page.waitForResponse(/\/api\/v1\/checkouts\//);
  await page.goto("/checkout");
  expect((await answered).status()).toBe(404);
  // On the screen for a checkout that did not open (stack-4), not the line while the checkout loads (stack-3).
  await expect(page.locator("main .stack-4 > [role=status]", { hasText: /^Loading$/ }).filter({ visible: true })).toBeVisible();
  await expect(closed).toHaveCount(0);
  release();
  await expect(closed).toBeVisible();

  // With accounts off the page has only its plain notice, which says the same.
  await patchSettings({ shopper_accounts_enabled: false });
  await page.goto("/checkout");
  await expect(text(page, PAYING)).toBeVisible();
  await expect(button(page, "Try again")).toBeVisible();
});

test("a checkout that is closed for another reason says nothing about a payment", async ({ page }) => {
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  await page.route("**/api/v1/checkouts/*", (route) =>
    route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ code: "NOT_FOUND", message: "Not found.", fieldErrors: [], requestId: "test" }) }),
  );
  await page.reload();
  await expect(text(page, "This order no longer opens on this device.")).toBeVisible();
  await expect(text(page, /A payment for this bag/)).toHaveCount(0);
});

test("saved addresses at checkout: one place kept, no double, a way back, and five at most", async ({ page }) => {
  const email = address();
  await signIn(page, email);
  const customer = await customerId(email);
  const add = (label: string, phone: string) =>
    sql("INSERT INTO commerce.customer_addresses (customer_id, label, recipient_name, recipient_phone, lat, lng) VALUES ($1, $2, 'Synthetic Person', $3, -1.95, 30.09)", [customer, label, phone]);
  await add("Home", "+250788555001");
  await addSimpleToCart(page, COMB);

  // Slow addresses: the form opens without them, and does not move when they arrive.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const list = "**/api/v1/account/addresses";
  await page.route(list, async (route) => {
    if (route.request().method() === "GET") await held;
    await route.fallback();
  });
  await openCheckout(page);
  await expect(text(page, "Loading your saved addresses")).toBeVisible();
  const at = async () => (await field(page, "Recipient name").boundingBox())!.y;
  await field(page, "Recipient name").click();
  const before = await at();
  release();
  await expect(button(page, "Home")).toBeVisible();
  expect(Math.abs((await at()) - before)).toBeLessThanOrEqual(1);
  await expect(field(page, "Recipient name")).toBeFocused();
  await page.unroute(list);

  await typeDetails(page, "New Person");
  await button(page, "Continue to delivery").click();
  await page.getByRole("button", { name: /^Remera/ }).filter({ visible: true }).first().click();
  await button(page, "Save this address").click();
  await expect(field(page, "Name of this address")).toBeFocused();
  await button(page, "Cancel").click();
  await expect(button(page, "Save this address")).toBeFocused();
  await button(page, "Save this address").click();
  await field(page, "Name of this address").fill("Work");
  await loseOneAnswer(page, list);
  await button(page, "Save address").click();
  await expect(page.locator("main").getByRole("alert").filter({ visible: true })).toBeVisible();
  await button(page, "Save address").click();
  await expect(text(page, "Work is saved to your account.")).toBeVisible();
  await expect(page.locator(":focus")).toContainText("Work is saved to your account.");
  expect(await sql("SELECT label FROM commerce.customer_addresses WHERE customer_id = $1 AND label = 'Work'", [customer])).toHaveLength(1);

  // Other details are another address: it is offered again.
  await page.getByText("Add landmark or delivery instructions (optional)").filter({ visible: true }).click();
  await page.getByLabel(/landmark/i).filter({ visible: true }).first().fill("Blue gate");
  await expect(text(page, "Work is saved to your account.")).toHaveCount(0);
  await expect(button(page, "Save this address")).toBeVisible();

  // The review step names the saved address and its area, also after a reload.
  await page.reload();
  await button(page, "Work").click();
  await button(page, "Continue to delivery").click();
  await button(page, "Continue to payment").click();
  await expect(heading(page, "Review and pay")).toBeVisible();
  await expect(text(page, "Work (Remera)")).toBeVisible();
  await page.reload();
  await expect(heading(page, "Review and pay")).toBeVisible();
  await expect(text(page, "Work (Remera)")).toBeVisible();

  // Five are saved: there is no room for a sixth, so nothing is offered.
  await add("Three", "+250788555003");
  await add("Four", "+250788555004");
  await add("Five", "+250788555005");
  await page.reload();
  await button(page, "Change location").click();
  await button(page, "Back to details").click();
  await typeDetails(page, "Sixth Person");
  await button(page, "Continue to delivery").click();
  await expect(button(page, "Continue to payment")).toBeVisible();
  await expect(button(page, "Save this address")).toHaveCount(0);
});

test("addresses that are found late do not push the field, and ones that cannot be loaded are said", async ({ page }) => {
  const email = address();
  await signIn(page, email);
  await sql("INSERT INTO commerce.customer_addresses (customer_id, label, recipient_name, recipient_phone, lat, lng) VALUES ($1, 'Home', 'Synthetic Person', '+250788555001', -1.95, 30.09)", [
    await customerId(email),
  ]);
  await addSimpleToCart(page, COMB);
  // The sign-in is found only after the form has opened.
  const session = "**/api/v1/account/session";
  await page.route(session, (route) => route.abort("internetdisconnected"));
  await openCheckout(page);
  await expect(button(page, "Try again")).toBeVisible();
  const found = page.getByRole("status").filter({ hasText: "You can now use a saved address." });
  await expect(found).toHaveCount(0);
  const y = async (what: string) => (await field(page, what).boundingBox())!.y;
  await field(page, "Delivery phone").click();
  const before = [await y("Recipient name"), await y("Delivery phone")];
  await page.unroute(session);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(button(page, "Home")).toBeVisible();
  expect([await y("Recipient name"), await y("Delivery phone")]).toEqual(before);
  await expect(field(page, "Delivery phone")).toBeFocused();
  // Said to a screen reader, and shown after the note that names the account.
  await expect(found).toHaveCount(1);
  await expect(found).toHaveClass(/visually-hidden/);
  const saved = page.getByRole("group", { name: "Your saved addresses" }).filter({ visible: true });
  const note = text(page, "This order will be saved to s•••@example.test.");
  expect((await saved.boundingBox())!.y).toBeGreaterThan((await note.boundingBox())!.y);
  await expectSound(page, "addresses found late");
  await button(page, "Home").click();
  await expect(saved.getByRole("status")).toHaveText("Home is filled in. Check the details above, then continue.");
  await expect(field(page, "Recipient name")).toHaveValue("Synthetic Person");

  await page.route("**/api/v1/account/addresses", (route) => route.abort("internetdisconnected"));
  await page.reload();
  await expect(text(page, "We could not load your saved addresses. Fill in the details below.")).toBeVisible();
});

test("a checkout that could not be opened opens on the next try", async ({ page }) => {
  await addSimpleToCart(page, COMB);
  await page.goto("/cart");
  await page.route("**/api/v1/checkouts/*", (route) => (route.request().method() === "GET" ? route.abort("internetdisconnected") : route.fallback()));
  await button(page, "Continue to checkout").click();
  await expect(page).toHaveURL(/\/checkout$/);
  const again = button(page, "Try again");
  await expect(again).toBeVisible();
  await page.unroute("**/api/v1/checkouts/*");
  await again.click();
  await expect(heading(page, "Your details")).toBeFocused();
});

test("the checkout's Try again works again after a later failure", async ({ page }) => {
  await addSimpleToCart(page, COMB);
  await page.goto("/cart");
  const again = button(page, "Try again");
  const cut = () => page.route("**/api/v1/checkouts/*", (route) => (route.request().method() === "GET" ? route.abort("internetdisconnected") : route.fallback()));
  await cut();
  await button(page, "Continue to checkout").click();
  await expect(again).toBeEnabled();
  await page.unroute("**/api/v1/checkouts/*");
  await again.click();
  await expect(heading(page, "Your details")).toBeFocused();

  // Later the checkout changed elsewhere, and this time it cannot be read again.
  await typeDetails(page, "Demo Recipient");
  await button(page, "Continue to delivery").click();
  await page.getByLabel(/Search for a place/).filter({ visible: true }).fill("Kimironko");
  await button(page, /Kimironko/).first().click();
  await cut();
  await page.route("**/api/v1/checkouts/*", (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 409, contentType: "application/problem+json", body: JSON.stringify({ code: "VERSION_CONFLICT", message: "This checkout changed." }) })
      : route.fallback());
  await button(page, "Continue to payment").click();
  await expect(again).toBeEnabled();
  // Nobody has pressed it since: it says nothing about a try.
  await expect(button(page, "Checking")).toHaveCount(0);
  await again.click();
  await expect(again).toBeFocused();
  await page.unroute("**/api/v1/checkouts/*");
  await again.click();
  await expect(heading(page, "Your details")).toBeFocused();
});

test("a new checkout in the same page keeps what the shopper typed", async ({ page, context }) => {
  await addSimpleToCart(page, COMB);
  await checkoutToPayment(page);
  await button(page, "Change location").click();
  await text(page, "Add landmark or delivery instructions (optional)").click();
  await page.getByLabel(/^Landmark/).filter({ visible: true }).fill("Synthetic blue gate");
  // The order is paid in another tab, which then starts a new one.
  const second = await context.newPage();
  await second.goto("/checkout");
  await pay(second, "+250788123000");
  await confirmed(second);
  await addSimpleToCart(second, BAG);
  await openCheckout(second);
  await page.route("**/api/v1/checkouts/*", (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ code: "VERSION_CONFLICT", message: "Changed.", fieldErrors: [], requestId: "test" }) })
      : route.fallback(),
  );
  await button(page, "Continue to payment").click();
  await expect(heading(page, "Your details")).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("Demo Recipient");
});

// ---- Leaving, in every way ------------------------------------------------------------------------------------

const ENDED = "Your sign-in on this device ended. Your cart is still here.";
const CLEARED = "Your sign-in on this device ended. Delivery details typed at checkout were cleared. Your cart is still here.";

test("a sign-in that ran out leaves nothing typed for the next person", async ({ page, context }) => {
  await signIn(page, address());
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  await typeDetails(page);
  await expect(text(page, "This order will be saved to s•••@example.test.")).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("bb-neza-chat-v1", JSON.stringify([{ role: "user", text: "Private question" }])));
  // After 30 days both cookies are gone, and nothing asks for the session any more.
  await context.clearCookies({ name: /^bb_account/ });
  await page.reload();
  await expect(text(page, ENDED)).toBeVisible();
  await expect(text(page, "You are signed out.")).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("");
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toMatch(/Private Person|Private question/);
  // From now on it is a guest's own typing.
  await typeDetails(page, "Guest Person");
  await page.reload();
  await expect(field(page, "Recipient name")).toHaveValue("Guest Person");
  await expect(text(page, ENDED)).toHaveCount(0);
});

test("details sent to the server are called cleared only when the server cleared them", async ({ page, context }) => {
  const email = address();
  await signIn(page, email);
  await addSimpleToCart(page, COMB);
  await checkoutToPayment(page);
  expect(await heldDetails(page)).toEqual({ recipient: "Demo Recipient", destination: true, quote: true });

  // Ended elsewhere, and this browser still has its cookie: the server empties the checkout.
  await endSessions(email);
  await page.reload();
  await expect(text(page, CLEARED)).toBeVisible();
  await expect(heading(page, "Your details")).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("");
  expect(await heldDetails(page)).toEqual(EMPTIED);
  expect(await hint(page)).toBe(false);

  // The cookies ran out: the server was never asked, so nobody says that it cleared anything.
  await signIn(page, address());
  await checkoutToPayment(page);
  await context.clearCookies({ name: /^bb_account/ });
  await page.evaluate(() => sessionStorage.setItem("bb-neza-chat-v1", "[]"));
  await page.reload();
  await expect(text(page, ENDED)).toBeVisible();
  await expect(text(page, /were cleared|we cleared/)).toHaveCount(0);
  expect((await heldDetails(page)).recipient).toBe("Demo Recipient");
});

test("a server too busy to close an ended sign-in keeps the cookies, and the next page finishes it", async ({ page }) => {
  const email = address();
  await signIn(page, email);
  await addSimpleToCart(page, COMB);
  await checkoutToPayment(page);
  await page.goto("/shop");
  await expect(headerLink(page, "Your account")).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("bb-neza-chat-v1", "[]"));
  const { checkoutId } = (await (await page.context().request.get("/api/v1/cart")).json()) as { checkoutId: string };
  await endSessions(email);
  const release = await holdRows("SELECT id FROM commerce.checkouts WHERE id = $1 FOR UPDATE", [checkoutId]);
  let asked = 0;
  page.on("request", (request) => void (asked += request.url().endsWith("/account/session") ? 1 : 0));
  try {
    await page.reload();
    await expect(text(page, ENDED)).toBeVisible();
    await expect(headerLink(page, "Sign in")).toBeVisible();
    await page.waitForLoadState("networkidle");
    // The hint stays with the other cookie, and the page does not load again and again.
    expect(await hint(page)).toBe(true);
    expect(asked).toBeLessThanOrEqual(2);
  } finally {
    await release();
  }
  expect((await heldDetails(page)).recipient).toBe("Demo Recipient");
  await page.goto("/checkout");
  await expect(text(page, CLEARED)).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("");
  expect(await heldDetails(page)).toEqual(EMPTIED);
  expect(await hint(page)).toBe(false);
});

test("a sign-in that ended says nothing about delivery details when no checkout was emptied", async ({ page }) => {
  // No checkout at all.
  const email = address();
  await signIn(page, email);
  await page.goto("/shop");
  await expect(headerLink(page, "Your account")).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("bb-neza-chat-v1", "[]"));
  await endSessions(email);
  await page.reload();
  await expect(text(page, ENDED)).toBeVisible();
  await expect(text(page, /were cleared/)).toHaveCount(0);
  expect(await hint(page)).toBe(false);

  // A payment that is still being checked: the server changes nothing about it.
  const other = address();
  await signIn(page, other);
  await addSimpleToCart(page, COMB);
  await checkoutToPayment(page);
  await pay(page, "+250788123002");
  await expect(page).toHaveURL(/\/payment\//);
  await page.goto("/shop");
  await expect(headerLink(page, "Your account")).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("bb-neza-chat-v1", "[]"));
  await endSessions(other);
  await page.reload();
  await expect(text(page, ENDED)).toBeVisible();
  await expect(text(page, /were cleared/)).toHaveCount(0);
  expect(await hint(page)).toBe(false);
});

test("the page is hidden while the alerts of the one who left are turned off", async ({ page, context, browser }) => {
  await withOrderAlerts(page);
  const slowly = (on: boolean) => page.evaluate((slow) => (slow ? localStorage.setItem("slowStop", "yes") : localStorage.removeItem("slowStop")), on);
  const hidden = async () => {
    await expect(text(page, CHECKING)).toBeVisible({ timeout: 2_500 });
    await expect(page.locator("main").filter({ visible: true })).toHaveCount(0);
  };

  // The cookies ran out while the page stayed open.
  const first = address("first");
  await signIn(page, first);
  await expect(headerLink(page, "Your account")).toBeVisible();
  await slowly(true);
  await context.clearCookies({ name: /^bb_account/ });
  await page.evaluate(() => void document.dispatchEvent(new Event("visibilitychange")));
  await hidden();
  await expect(text(page, ENDED)).toBeVisible();
  await expect(text(page, first)).toHaveCount(0);

  // The sign-in ended elsewhere, and the tab keeps what was typed.
  await slowly(false);
  const second = address("second");
  await signIn(page, second);
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  await typeDetails(page);
  await expect(text(page, "This order will be saved to s•••@example.test.")).toBeVisible();
  await slowly(true);
  await endSessions(second);
  let answered = page.waitForResponse("**/api/v1/account/session");
  await page.reload({ waitUntil: "commit" });
  await answered;
  await hidden();
  await expect(text(page, CLEARED)).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("");

  // Another customer signed in while the tab slept.
  await slowly(false);
  await signIn(page, address("third"));
  await openCheckout(page);
  await typeDetails(page);
  await expect(text(page, "This order will be saved to t•••@example.test.")).toBeVisible();
  const elsewhere = await browser.newContext({ baseURL: appOrigin() });
  await signIn(await elsewhere.newPage(), address("next"));
  await context.addCookies((await elsewhere.cookies()).filter(({ name }) => /^bb_account/.test(name)));
  await elsewhere.close();
  await page.evaluate(() => localStorage.setItem("bb_account_visit", crypto.randomUUID()));
  await slowly(true);
  answered = page.waitForResponse("**/api/v1/account/session");
  await page.reload({ waitUntil: "commit" });
  await answered;
  await hidden();
  await expect(text(page, "This order will be saved to n•••@example.test.")).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("");
  await expect(text(page, "You are signed out.")).toHaveCount(0);
});

test("a sign-out and a deletion hide the page as soon as the server has answered, however long the alerts take", async ({ page }) => {
  test.setTimeout(120_000);
  await withOrderAlerts(page);
  const slowly = (on: boolean) => page.evaluate((slow) => (slow ? localStorage.setItem("slowStop", "yes") : localStorage.removeItem("slowStop")), on);
  /** Hidden within a second of the server's answer; the alerts take three. */
  const hiddenAfter = async (press: () => Promise<void>, answer: (url: string, method: string) => boolean) => {
    const answered = page.waitForResponse((response) => answer(new URL(response.url()).pathname, response.request().method()));
    await press();
    await answered;
    await expect(text(page, LEAVING)).toBeVisible({ timeout: 1_500 });
    await expect(page.locator(":focus")).toContainText(LEAVING);
    await expect(page.locator("main").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByRole("dialog").filter({ visible: true })).toHaveCount(0);
    // A tab that is looked at again meanwhile changes nothing about it.
    await page.evaluate(() => void document.dispatchEvent(new Event("visibilitychange")));
  };
  const session = "/api/v1/account/session";
  const shownAgain = async (title: string) => {
    await expect(text(page, title)).toBeVisible();
    await expect(page.locator("main").filter({ visible: true })).toHaveCount(1);
    await expect(text(page, LEAVING)).toHaveCount(0);
  };

  await signIn(page, address());
  await slowly(true);
  // Refused first: the page stays as it is.
  await page.route("**/api/v1/account/session", (route) => (route.request().method() === "DELETE" ? route.abort("internetdisconnected") : route.fallback()));
  await button(page, "Sign out").click();
  await expect(text(page, "You may still be signed in on this device. Try again.")).toBeVisible();
  await expect(text(page, LEAVING)).toHaveCount(0);
  await page.unroute("**/api/v1/account/session");
  await hiddenAfter(() => button(page, "Sign out").click(), (path, method) => path === session && method === "DELETE");
  await shownAgain("You are signed out.");

  // The sign-in had ended already: the question before the sign-out says so.
  for (const [press, title] of [["Sign out", "You were already signed out on this device."], ["Sign out on all devices", "You were already signed out on this device."]] as const) {
    await slowly(false);
    const email = address();
    await signIn(page, email);
    await expect(button(page, press)).toBeVisible();
    await knowsSignIn(page);
    await endSessions(email);
    await slowly(true);
    await hiddenAfter(() => button(page, press).click(), (path, method) => path === session && method === "GET");
    await shownAgain(title);
  }

  await slowly(false);
  const email = address();
  await signIn(page, email);
  await button(page, "Delete my account").click();
  const dialog = page.getByRole("dialog", { name: "Delete your account?" }).filter({ visible: true });
  await dialog.getByRole("button", { name: "E-mail me a code to confirm" }).click();
  // Sent by now: before that, the newest code is still the one of the sign-in.
  await expect(dialog.getByLabel("6-digit code", { exact: true })).toBeFocused();
  await dialog.getByLabel("6-digit code", { exact: true }).fill(await codeFor(email));
  await dialog.getByLabel("Type DELETE to confirm", { exact: true }).fill("DELETE");
  await slowly(true);
  await hiddenAfter(() => dialog.getByRole("button", { name: "Delete my account for good" }).click(), (path) => path === "/api/v1/account/deletion");
  await shownAgain("Your account is deleted.");
});

test("a late answer about an ended sign-in does not undo a new one", async ({ page }) => {
  await withOrderAlerts(page);
  const [first, next] = [address("first"), address("next")];
  await signIn(page, first);
  await knowsSignIn(page);
  await endSessions(first);
  // The question goes out with the old cookie. Its answer takes the cookies away, and comes after the new sign-in.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = () => {};
  const asking = new Promise<void>((resolve) => (asked = resolve));
  await page.route("**/api/v1/account/session", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    asked();
    await held;
    const gone = "Max-Age=0; Path=/; SameSite=Lax";
    await route
      .fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "Set-Cookie": [`bb_account=; HttpOnly; ${gone}`, `bb_account_hint=; ${gone}`].join("\n") },
        body: JSON.stringify({ customer: null }),
      })
      .catch(() => {});
  });
  // The minute between two codes is over.
  await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("bb_code_")).forEach((key) => sessionStorage.removeItem(key)));
  await page.goto("/login?next=/account");
  await asking;
  await page.evaluate(() => localStorage.setItem("slowStop", "yes"));
  await field(page, "E-mail address").fill(next);
  await button(page, "E-mail me a code").click();
  await field(page, "6-digit code").fill(await codeFor(next));
  const signedIn = page.waitForResponse((response) => response.url().endsWith("/account/session") && response.request().method() === "POST");
  await button(page, "Sign in").click();
  expect((await signedIn).status()).toBe(200);
  await page.unroute("**/api/v1/account/session", undefined).catch(() => {});
  release();
  await expect(page).toHaveURL(`${appOrigin()}/account`);
  await expect(text(page, next)).toBeVisible();
  await expect(headerLink(page, "Your account")).toBeVisible();
  expect(await hint(page)).toBe(true);
});

test("a tab that slept through another customer's sign-in holds nothing of the first one", async ({ page, context }) => {
  const [first, next] = [address("first"), address("next")];
  const alertsOff = await withOrderAlerts(page);
  await signIn(page, first);
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  await typeDetails(page);
  await expect(text(page, "This order will be saved to f•••@example.test.")).toBeVisible();
  const slept = await page.evaluate(() => JSON.stringify({ ...sessionStorage }));
  const second = await context.newPage();
  await second.goto("/account");
  await button(second, "Sign out").click();
  await expect(text(second, "You are signed out.")).toBeVisible();
  await signIn(second, next);
  // What a phone does with a tab that it had put away: the tab comes back with its own storage.
  await page.evaluate((entries) => {
    sessionStorage.clear();
    for (const [key, value] of Object.entries(JSON.parse(entries) as Record<string, string>)) sessionStorage.setItem(key, value);
  }, slept);
  alertsOff.length = 0;
  await page.goto("/shop");
  await expect(headerLink(page, "Your account")).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain("Private Person");
  // The alerts were about the first one's orders.
  expect(alertsOff).toContain("DELETE");
  await expect(text(page, ENDED)).toHaveCount(0);
});

test("a restored page of one customer is never shown to the next one", async ({ page, context, browser }) => {
  const [first, next] = [address("first"), address("next")];
  const alertsOff = await withOrderAlerts(page);
  await signIn(page, first);
  await expect(headerLink(page, "Your account")).toBeVisible();
  // The next one signed in while this page was in the browser's memory, where no message reaches it.
  const elsewhere = await browser.newContext({ baseURL: appOrigin() });
  await signIn(await elsewhere.newPage(), next);
  await context.addCookies((await elsewhere.cookies()).filter(({ name }) => /^bb_account/.test(name)));
  await elsewhere.close();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/account/session", async (route) => {
    await held;
    await route.fallback();
  });
  await comeBack(page);
  await expect(text(page, CHECKING)).toBeVisible();
  await expect(text(page, first)).toHaveCount(0);
  release();
  await expect(text(page, next)).toBeVisible();
  await expect(text(page, first)).toHaveCount(0);
  await expect(text(page, "You are signed out.")).toHaveCount(0);
  expect(alertsOff).toContain("DELETE");
});

test("the same customer signing in again in another tab takes nothing from this one", async ({ page }) => {
  await signIn(page, address());
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  await typeDetails(page);
  await expect(text(page, "This order will be saved to s•••@example.test.")).toBeVisible();
  // What a new sign-in in another tab leaves in this browser.
  await page.evaluate(() => {
    localStorage.setItem("bb_account_visit", crypto.randomUUID());
    document.body.dataset.same = "yes";
  });
  const answered = page.waitForResponse("**/api/v1/account/session");
  await comeBack(page);
  await answered;
  await expect(heading(page, "Your details")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expect(page.locator("body")).toHaveAttribute("data-same", "yes");
  await expect(field(page, "Recipient name")).toHaveValue("Private Person");
  // It is this sign-in's page now, also after the next load.
  await page.reload();
  await expect(field(page, "Recipient name")).toHaveValue("Private Person");
});

test("signing out in one tab clears the other tab's page and typed details", async ({ page, context }) => {
  const email = address();
  await signIn(page, email);
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  await typeDetails(page);
  await page.evaluate(() => sessionStorage.setItem("bb-neza-chat-v1", JSON.stringify([{ role: "user", text: "Private question" }])));
  const second = await context.newPage();
  await second.goto("/account");
  await button(second, "Sign out").click();
  await expect(text(second, "You are signed out.")).toBeVisible();
  await expect(
    text(second, "Your cart stays on this device. Orders in your account no longer open here until you sign in again. Delivery details at checkout were cleared."),
  ).toBeVisible();
  // The first tab was not touched: it loads again by itself.
  await expect(headerLink(page, "Sign in")).toBeVisible();
  await expect(heading(page, "Your details")).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("");
  await expect(field(page, "Delivery phone")).toHaveValue("");
  await expect(text(page, CLEARED)).toBeVisible();
  // The random mark of the sign-in is gone with it.
  expect(await page.evaluate(() => localStorage.getItem("bb_account_visit"))).toBeNull();
  const kept = await page.evaluate(() => JSON.stringify({ ...sessionStorage }));
  expect(kept).not.toMatch(/Private Person|0788 555 333|Private question/);
});

test("a sign-in that ended by itself leaves nothing typed on the page", async ({ page }) => {
  const email = address();
  await signIn(page, email);
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  await typeDetails(page);
  await endSessions(email);
  await page.reload();
  await expect(link(page, "Have an account? Sign in")).toBeVisible();
  await expect(text(page, "You are signed out.")).toBeVisible();
  await expect(text(page, CLEARED)).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("");
  // A guest's own typing is kept from now on.
  await typeDetails(page, "Guest Person");
  await page.reload();
  await expect(field(page, "Recipient name")).toHaveValue("Guest Person");
});

test("another customer who signs in does not find the first one's details", async ({ page, context }) => {
  const [first, next] = [address("first"), address("next")];
  // The second tab shows the sign-in page already when the first person signs in.
  const second = await context.newPage();
  const alertsOff = await withOrderAlerts(second);
  await second.goto("/login");
  await signIn(page, first);
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  await typeDetails(page);
  await field(second, "E-mail address").fill(next);
  await button(second, "E-mail me a code").click();
  await expect(heading(second, "Enter your code")).toBeVisible();
  await second.evaluate(() => sessionStorage.setItem("bb_checkout_draft_v1:synthetic", JSON.stringify({ name: "Private Person" })));
  await field(second, "6-digit code").fill(await codeFor(next));
  await button(second, "Sign in").click();
  await expect(second).toHaveURL(`${appOrigin()}/account`);
  await expect(text(second, next)).toBeVisible();
  expect(alertsOff).toContain("DELETE");
  expect(await second.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain("Private Person");
  expect(await second.evaluate(() => localStorage.getItem("bb_account_visit"))).toBeTruthy();
  await expect(text(page, "This order will be saved to n•••@example.test.")).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("");
  // Somebody is signed in, so nobody is told that they are signed out.
  await expect(text(page, "You are signed out.")).toHaveCount(0);
});

test("the next person's checkout is empty after a sign-out", async ({ page }) => {
  const email = address();
  await signIn(page, email);
  await addSimpleToCart(page, COMB);
  await checkoutToPayment(page);
  const second = await page.context().newPage();
  await second.goto("/checkout");
  await expect(heading(second, "Review and pay")).toBeVisible();
  await page.goto("/account");
  await button(page, "Sign out").click();
  await expect(text(page, "You are signed out.")).toBeVisible();
  for (const tab of [page, second]) {
    if (tab === page) await tab.goto("/checkout");
    await expect(heading(tab, "Your details")).toBeVisible();
    await expect(field(tab, "Recipient name")).toHaveValue("");
    await expect(field(tab, "Delivery phone")).toHaveValue("");
    await expect(tab.locator("main").getByRole("alert").filter({ visible: true })).toHaveCount(0);
    await expect(text(tab, /Demo Recipient|0788 555 111|buyer@example\.com/)).toHaveCount(0);
  }
  expect(await cartQuantities(page)).toEqual([1]);
  await checkoutToPayment(page);
  await pay(page, "+250788123000");
  await confirmed(page);
});

test("payment recovery does not follow the next person", async ({ page, context }) => {
  await patchSettings({ pwa_recovery: true });
  try {
    await signIn(page, address());
    await addSimpleToCart(page, COMB);
    await checkoutToPayment(page);
    await pay(page, "+250788123002"); // the simulated wallet never answers this one
    const marker = () => page.evaluate(() => localStorage.getItem("bb_request_fingerprint"));
    expect(await marker()).toBeTruthy();
    // The unfinished payment brings a shopper back, except from the pages where they can leave.
    await page.goto("/shop");
    await expect(page).toHaveURL(/\/payment\//);
    await page.goto("/account");
    await expect(heading(page, "Your account")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expect(page).toHaveURL(`${appOrigin()}/account`);
    await button(page, "Sign out").click();
    await expect(text(page, "You are signed out.")).toBeVisible();
    expect(await marker()).toBeNull();
    await page.goto("/shop");
    await page.waitForLoadState("networkidle");
    await expect(page).toHaveURL(`${appOrigin()}/shop`);
    // The next guest on this device, with a cart of their own, can pay.
    await context.clearCookies({ name: /guest|cart/ });
    await buy(page, [BAG]);
  } finally {
    await patchSettings({ pwa_recovery: baseline.pwa_recovery });
  }
});

const CHECKING = "Checking that you are still signed in";
const LEAVING = "Signing you out";
const SLOW = "This takes longer than usual. Check your connection.";
const FAILED = "We could not check whether you are signed in.";
const FAILED_HELP = "Check your connection, then try again. Your page is still here.";

test("a page the Back button brings back stays hidden until the sign-in is confirmed", async ({ page }) => {
  await signIn(page, address());
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await expect(headerLink(page, "Your account")).toBeVisible();
  await page.route("**/api/v1/account/session", async (route) => {
    await held;
    await route.fallback();
  });
  await button(page, "Sign out").focus();
  await page.evaluate(() => window.scrollTo(0, 300));
  const place = () => page.evaluate(() => [Math.round(window.scrollY), document.documentElement.scrollHeight]);
  const before = await place();
  expect(before[0]).toBeGreaterThan(0);
  await comeBack(page);
  // Not a blank page: one line says why, and the page keeps its place under it.
  const line = page.getByRole("status").filter({ hasText: CHECKING }).filter({ visible: true });
  await expect(line).toBeInViewport();
  // A screen reader hears a line only when the focus goes to it: it was not there before.
  await expect(page.locator(":focus")).toContainText(CHECKING);
  await expect(heading(page, "Your account")).toHaveCount(0);
  await expect(button(page, "Sign out")).toHaveCount(0);
  expect(await place()).toEqual(before);
  await expect(text(page, SLOW)).toHaveCount(0);
  await expect(text(page, SLOW)).toBeVisible({ timeout: 6_000 });
  await expectSound(page, "back, checking");
  release();
  await expect(heading(page, "Your account")).toBeVisible();
  await expect(text(page, CHECKING)).toHaveCount(0);
  await expect(button(page, "Sign out")).toBeFocused();
  expect(await place()).toEqual(before);
});

test("a restored page is not shown when the check fails, also when it never knew who was signed in", async ({ page, context }) => {
  const email = address();
  await signIn(page, email);
  await expect(headerLink(page, "Your account")).toBeVisible();
  const session = "**/api/v1/account/session";
  await page.route(session, (route) => route.abort("internetdisconnected"));
  await comeBack(page);
  await expect(text(page, FAILED)).toBeVisible();
  await expect(text(page, FAILED_HELP)).toBeVisible();
  await expect(page.locator(":focus")).toContainText(FAILED);
  await expect(text(page, email)).toHaveCount(0);
  await expectSound(page, "back, not checked");
  // On a very low screen it starts at the top and scrolls, and the button can be reached.
  await page.setViewportSize({ width: 320, height: 130 });
  expect((await text(page, FAILED).boundingBox())!.y).toBeGreaterThanOrEqual(0);
  await button(page, "Try again").scrollIntoViewIfNeeded();
  await expect(button(page, "Try again")).toBeInViewport({ ratio: 0.99 });
  await page.setViewportSize({ width: 390, height: 780 });
  await button(page, "Try again").click();
  await expect(text(page, FAILED)).toBeVisible();
  await expect(text(page, email)).toHaveCount(0);
  await page.unroute(session);
  await button(page, "Try again").click();
  await expect(text(page, email)).toBeVisible();
  await expect(text(page, FAILED)).toHaveCount(0);

  // The page never learned who was signed in, and shows an address that the server put there.
  await page.route(session, (route) => route.abort("internetdisconnected"));
  const asked = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/account/session"));
  await page.reload();
  await asked;
  await expect(text(page, email)).toBeVisible();
  await comeBack(page);
  await expect(text(page, FAILED)).toBeVisible();
  await expect(text(page, email)).toHaveCount(0);
  await context.clearCookies({ name: /^bb_account/ });
  await page.unroute(session);
  await button(page, "Try again").click();
  await expect(page).toHaveURL(/\/login/);
});

test("a restored page that is not sure whose it is loads again once somebody is signed in", async ({ page }) => {
  const email = address();
  await signIn(page, email);
  // Its own question is answered, so the failed one below is the next page's.
  await expect(headerLink(page, "Your account")).toBeVisible();
  const session = "**/api/v1/account/session";
  await page.route(session, (route) => route.abort("internetdisconnected"));
  const asked = page.waitForEvent("requestfailed", (request) => request.url().endsWith("/account/session"));
  await page.reload();
  await asked;
  await page.evaluate(() => void (document.body.dataset.old = "yes"));
  await page.unroute(session);
  await comeBack(page);
  await expect(page.locator("body[data-old]")).toHaveCount(0);
  await expect(text(page, email)).toBeVisible();
  await expect(headerLink(page, "Your account")).toBeVisible();
  await expect(text(page, CHECKING)).toHaveCount(0);
});

test("a restored page is shown again when accounts were switched off meanwhile", async ({ page }) => {
  await signIn(page, address());
  await page.goto("/shop");
  await expect(headerLink(page, "Your account")).toBeVisible();
  await patchSettings({ shopper_accounts_enabled: false });
  await comeBack(page);
  await expect(headerLink(page, "Your account")).toHaveCount(0);
  await expect(page.locator("main").getByRole("heading").filter({ visible: true }).first()).toBeVisible();
  await expect(text(page, FAILED)).toHaveCount(0);
  await expect(text(page, CHECKING)).toHaveCount(0);
});

test("an order saved on its own page says so, with the focus on the outcome", async ({ page }) => {
  const order = await buy(page);
  await page.goto(`/login?next=${encodeURIComponent(order.path)}`);
  await finishSignIn(page, address(), `${appOrigin()}${order.path}`);
  await button(page, /^Save to my account/).click();
  await expect(text(page, "Saved to your account")).toBeVisible();
  await expect(page.locator(":focus")).toContainText("Saved to your account");
});
