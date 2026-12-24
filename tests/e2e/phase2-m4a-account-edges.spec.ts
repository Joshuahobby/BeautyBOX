import { randomUUID } from "node:crypto";
import type { Page, Route } from "@playwright/test";
import {
  accountShop, address, BAG, baseline, button, buy, codeFor, COMB, confirmed, expectSound, field, finishSignIn, guard, heading, headerLink,
  link, otherCode, patchSettings, refused, signIn, sql, text,
} from "./account-helpers";
import { expect, test } from "./fixtures";
import { addSimpleToCart, appOrigin, checkoutToPayment, pay } from "./helpers";
import { newOrderReference } from "../../src/modules/orders/reference";

// Phase 2 M4a (DR-199 to DR-201): the edges of the account journeys, on one phone width. Reloads, lost
// answers, other tabs, sign-ins that end or are replaced, and what a shopper leaves behind on a device.
// A lost answer is a real request whose answer never reaches the page: the server did its work.

accountShop();
test.use({ viewport: { width: 390, height: 780 }, contextOptions: { reducedMotion: "reduce" } });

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
  await expect(button(page, /^Send another code in \d+ seconds?$/)).toBeDisabled();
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
  await signIn(page, address());
  await page.route("**/api/v1/account/session*", (route) => (route.request().method() === "DELETE" ? route.abort("internetdisconnected") : route.fallback()));
  await button(page, "Sign out").click();
  const alert = page.locator("main").getByRole("alert").filter({ visible: true });
  await expect(alert).toContainText("You may still be signed in on this device. Try again.");
  await page.unroute("**/api/v1/account/session*");
  await page.route("**/api/v1/account/session*", (route) => route.abort("internetdisconnected"));
  await button(page, "Sign out").click();
  await expect(alert).toContainText("You are still signed in on this device.");
  await page.unroute("**/api/v1/account/session*");

  await sql("UPDATE commerce.customer_sessions SET revoked_at = now(), created_at = created_at WHERE revoked_at IS NULL AND created_at > now() - interval '5 minutes'");
  await button(page, "Sign out").click();
  await expect(text(page, "You were already signed out on this device.")).toBeVisible();
  await expect(text(page, "You are signed out.")).toHaveCount(0);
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
  errors.expectClean();
});

test("saving an order shows where the outcome is, also when somebody else saved it first", async ({ page, context }) => {
  const errors = guard(context);
  const mine = await buy(page);
  await signIn(page, address(), "/orders");
  await button(page, `Save to my account (order ${mine.reference})`).click();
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
  expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toMatch(new RegExp(`${order.reference}|${recipient}|${code}`));
  await expect(button(page, /^Send another code in \d+ seconds?$/)).toBeDisabled();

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
  await button(page, "Try again").click();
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
  await expect(closed).toContainText("If another account placed it, sign in with that one.");
  await expect(closed.getByRole("link", { name: "See your orders" })).toHaveAttribute("href", "/orders");
  await expect(closed.getByRole("link", { name: "Find an order" })).toHaveCount(0);
  await expectSound(page, "a closed order, signed in");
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

// ---- Leaving, in every way ------------------------------------------------------------------------------------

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
  // The first tab was not touched: it loads again by itself.
  await expect(headerLink(page, "Sign in")).toBeVisible();
  await expect(heading(page, "Your details")).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("");
  await expect(field(page, "Delivery phone")).toHaveValue("");
  const kept = await page.evaluate(() => JSON.stringify({ ...sessionStorage }));
  expect(kept).not.toMatch(/Private Person|0788 555 333|Private question/);
});

test("a sign-in that ended by itself leaves nothing typed on the page", async ({ page }) => {
  const email = address();
  await signIn(page, email);
  await addSimpleToCart(page, COMB);
  await openCheckout(page);
  await typeDetails(page);
  await sql("UPDATE commerce.customer_sessions SET revoked_at = now() WHERE customer_id = $1", [await customerId(email)]);
  await page.reload();
  await expect(link(page, "Have an account? Sign in")).toBeVisible();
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
  expect(await second.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain("Private Person");
  await expect(text(page, "This order will be saved to n•••@example.test.")).toBeVisible();
  await expect(field(page, "Recipient name")).toHaveValue("");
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

test("a page the Back button brings back stays hidden until the sign-in is confirmed", async ({ page }) => {
  await signIn(page, address());
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await expect(headerLink(page, "Your account")).toBeVisible();
  await page.route("**/api/v1/account/session", async (route) => {
    await held;
    await route.fallback();
  });
  // What Chrome does when it restores a page from memory.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect(page.locator("body")).toBeHidden();
  release();
  await expect(heading(page, "Your account")).toBeVisible();
});

test("an order saved on its own page says so, with the focus on the outcome", async ({ page }) => {
  const order = await buy(page);
  await page.goto(`/login?next=${encodeURIComponent(order.path)}`);
  await finishSignIn(page, address(), `${appOrigin()}${order.path}`);
  await button(page, /^Save to my account/).click();
  await expect(text(page, "Saved to your account")).toBeVisible();
  await expect(page.locator(":focus")).toContainText("Saved to your account");
});
