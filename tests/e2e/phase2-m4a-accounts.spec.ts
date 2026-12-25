import { randomUUID } from "node:crypto";
import type { Page, Request } from "@playwright/test";
import {
  accountCalls, address, BAG, baseline, button, buy, codeFor, COMB, confirmed, expectSoundAt, field, finishSignIn, guard, heading, headerLink,
  link, otherCode, patchSettings, refused, setStock, signIn, sql, text, accountShop,
} from "./account-helpers";
import { expect, test } from "./fixtures";
import { addSimpleToCart, adminHeader, appOrigin, checkoutToPayment, expectNoHorizontalScroll, pay } from "./helpers";

// Phase 2 M4a (DR-199 to DR-201): the shopper account screens, in a real browser against the production
// build. Each journey runs on a phone (390 px) and on a desktop (1280 px), and every screen it stops at is
// checked for layout and accessibility at 320, 390, 768 and 1440 px (expectSound): the phone journey checks
// the first two, the desktop journey the other two and its own. What happens at the edges of these journeys
// (reloads, lost answers, other tabs, sign-ins that end) is in phase2-m4a-account-edges.spec.ts.

accountShop();

for (const [width, checked] of [[390, [320, 390]], [1280, [768, 1280, 1440]]] as const) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: width < 700 ? 780 : 900 }, contextOptions: { reducedMotion: "reduce" } });
    const expectSound = (page: Page, where: string) => expectSoundAt(page, where, checked);

    test("signing in with a code survives a wrong code and a reload", async ({ page, context }) => {
      const errors = guard(context);
      const calls = accountCalls(page);
      const email = address();
      await page.goto("/");
      await expect(headerLink(page, "Sign in")).toBeVisible();
      // A guest causes no account request at all.
      expect(calls).toEqual([]);
      await headerLink(page, "Sign in").click();
      await expect(heading(page, "Sign in or create an account")).toBeVisible();
      // Google stays off until the founder opens it (SHOPPER_GOOGLE_SIGN_IN).
      await expect(page.getByRole("button", { name: /Google/ })).toHaveCount(0);
      await expect(link(page, "Continue as guest")).toBeVisible();
      await expectSound(page, "sign-in");

      await field(page, "E-mail address").fill("not an address");
      await expect(button(page, "E-mail me a code")).toBeEnabled();
      await button(page, "E-mail me a code").click();
      await expect(text(page, "Enter your e-mail address, for example name@example.com.")).toBeVisible();
      await expect(field(page, "E-mail address")).toBeFocused();

      await field(page, "E-mail address").fill(email);
      await button(page, "E-mail me a code").click();
      await expect(heading(page, "Enter your code")).toBeVisible();
      await expect(text(page, `Check the inbox of ${email} for a 6-digit code. It works for 10 minutes.`)).toBeVisible();
      await expect(text(page, "Can't find it? Check Spam or Promotions.")).toBeVisible();
      await expect(button(page, /^New code in \d+ seconds?$/)).toBeDisabled();
      await expect(field(page, "6-digit code")).toHaveAttribute("inputmode", "numeric");
      await expect(field(page, "6-digit code")).toHaveAttribute("autocomplete", "one-time-code");
      await expectSound(page, "code step");

      await page.reload();
      await expect(heading(page, "Enter your code")).toBeVisible();
      await expect(text(page, "Check your inbox for a 6-digit code. It works for 10 minutes.")).toBeVisible();
      const kept = await page.evaluate(() => JSON.stringify({ ...sessionStorage }) + JSON.stringify({ ...localStorage }));
      expect(kept).not.toContain(email);
      const code = await codeFor(email);
      expect(kept).not.toContain(code);

      await button(page, "Sign in").click();
      await expect(text(page, "Enter the 6-digit code from the e-mail.")).toBeVisible();
      await field(page, "6-digit code").fill(otherCode(code));
      await button(page, "Sign in").click();
      await expect(text(page, "This code is not right or has expired. Check the 6 digits, or ask for a new code.")).toBeVisible();
      await field(page, "6-digit code").fill(`${code.slice(0, 3)} ${code.slice(3)}`);
      await button(page, "Sign in").click();

      await expect(page).toHaveURL(`${appOrigin()}/account`);
      await expect(heading(page, "Your account")).toBeVisible();
      await expect(text(page, email)).toBeVisible();
      await expect(headerLink(page, "Your account")).toBeVisible();
      await expectSound(page, "account");
      const cookies = Object.fromEntries((await context.cookies()).map((cookie) => [cookie.name, cookie]));
      expect(cookies.bb_account).toMatchObject({ httpOnly: true, sameSite: "Lax" });
      expect(cookies.bb_account_hint).toMatchObject({ httpOnly: false, value: "1" });
      // Signed in already: the sign-in page goes on, and never to another site.
      await page.goto("/login?next=https%3A%2F%2Fexample.com%2F");
      await expect(page).toHaveURL(`${appOrigin()}/account`);
      errors.expectClean([refused(401, "/account/session")]);
    });

    test("a guest buys from start to finish without an account", async ({ page, context }) => {
      const errors = guard(context);
      const calls = accountCalls(page);
      await addSimpleToCart(page, COMB);
      await page.goto("/cart");
      await button(page, "Continue to checkout").click();
      await expect(heading(page, "Your details")).toBeVisible();
      await expect(text(page, /^No account needed/)).toBeVisible();
      await expect(link(page, "Have an account? Sign in")).toHaveAttribute("href", "/login?next=%2Fcheckout");
      await expectSound(page, "checkout details");
      const order = await (async () => {
        await checkoutToPayment(page);
        await pay(page, "+250788123000");
        return confirmed(page);
      })();
      await expect(link(page, "Sign in to save this order")).toBeVisible();
      await expectSound(page, "order page");
      await page.goto("/orders");
      await expect(heading(page, "Your orders")).toBeVisible();
      await expect(heading(page, "On this device")).toBeVisible();
      await expect(link(page, order.reference)).toBeVisible();
      await expect(text(page, "You can open these orders on this device. Sign in to keep them in an account.")).toBeVisible();
      await expect(link(page, "Find an order")).toHaveAttribute("href", "/order-access");
      await expect(page.locator("main").getByRole("link", { name: "Sign in", exact: true })).toBeVisible();
      await expectSound(page, "orders, signed out");
      expect(calls).toEqual([]);
      errors.expectClean();
    });

    test("an order is saved to the account, and gone after staff issue a new link", async ({ page, context, request }) => {
      const errors = guard(context);
      const order = await buy(page);
      await signIn(page, address(), "/orders");
      await expect(text(page, /^No orders yet\./)).toBeVisible();
      await expectSound(page, "orders before saving");
      await button(page, `Save to my account (order ${order.reference})`).click();
      await expect(text(page, `Order ${order.reference} is saved to your account.`)).toBeVisible();
      await expect(heading(page, "On this device")).toHaveCount(0);
      const saved = page.getByRole("region", { name: "Saved to your account" });
      await expect(saved.getByRole("link", { name: order.reference })).toBeVisible();
      await expectSound(page, "orders after saving");
      await saved.getByRole("link", { name: order.reference }).click();
      await expect(text(page, "Saved to your account")).toBeVisible();
      await expectSound(page, "a saved order");

      const [row] = await sql<{ version: number }>("SELECT version FROM commerce.orders WHERE id = $1", [order.id]);
      const reissued = await request.post(`/api/v1/staff/orders/${order.id}/access-links`, {
        headers: { "x-test-staff": await adminHeader(), origin: appOrigin(), "Idempotency-Key": randomUUID() },
        data: { expectedVersion: row!.version, verificationCaseReference: "CASE-SYNTHETIC-1", reason: "Synthetic reissue" },
      });
      expect(reissued.status(), await reissued.text()).toBe(202);
      await page.reload();
      await expect(text(page, order.reference)).toHaveCount(0);
      await expect(heading(page, "Your order is confirmed")).toHaveCount(0);
      await page.goto("/orders");
      await expect(text(page, /^No orders yet\./)).toBeVisible();
      await expect(link(page, order.reference)).toHaveCount(0);
      errors.expectClean();
    });

    test("ordering again says what was added and what is sold out", async ({ page, context }) => {
      const errors = guard(context);
      const order = await buy(page, [COMB, BAG]);
      await setStock([BAG], 0);
      await page.reload();
      await button(page, "Order again").click();
      await expect(page).toHaveURL(/\/cart$/);
      const banner = page.getByRole("status").filter({ hasText: "We added what we could from your earlier order." }).filter({ visible: true });
      await expect(banner).toBeVisible();
      await expect(banner.getByText(/: sold out$/)).toBeVisible();
      await expect(banner.getByText("Added:", { exact: true })).toBeVisible();
      await expectSound(page, "cart after ordering again");
      const lines = async () => (await (await context.request.get("/api/v1/cart")).json()).lines.map((line: { quantity: number }) => line.quantity);
      expect(await lines()).toEqual([1]);

      // Nothing left to sell: the cart stays as it is and the page says so.
      await setStock([COMB], 0);
      await page.goto(order.path);
      await button(page, "Order again").click();
      await expect(page).toHaveURL(/\/cart$/);
      await expect(text(page, "Nothing was added. Your cart is unchanged.")).toBeVisible();
      expect(await lines()).toEqual([1]);
      await button(page, "Close this message").click();
      await expect(text(page, "Nothing was added. Your cart is unchanged.")).toHaveCount(0);
      errors.expectClean();
    });

    test("a saved address fills in checkout, and the order goes to the account", async ({ page, context }) => {
      const errors = guard(context);
      const email = address();
      await signIn(page, email);
      await button(page, "Add an address").click();
      await field(page, "Name of this address").fill("");
      await button(page, "Save address").click();
      await expect(text(page, "Name this address, for example Home or Work.")).toBeVisible();
      await expect(text(page, "Choose the area, or use your current location.")).toBeVisible();
      await field(page, "Name of this address").fill("Mum");
      // A corrected field loses its error at once.
      await expect(text(page, "Name this address, for example Home or Work.")).toHaveCount(0);
      await field(page, "Recipient name").fill("Demo Mother");
      await field(page, "Delivery phone").fill("0788 555 222");
      await page.getByRole("group", { name: "Kigali delivery areas" }).getByRole("button", { name: /^Remera/ }).click();
      await expect(text(page, "Choose the area, or use your current location.")).toHaveCount(0);
      await expectSound(page, "address form");
      await button(page, "Save address").click();
      await expect(text(page, "Mum is saved.")).toBeVisible();
      await expect(heading(page, /^Mum/)).toBeVisible();
      await expectSound(page, "address list");
      // Each step keeps the focus on the control that replaces the one just pressed.
      await button(page, "Remove Mum").click();
      await expect(button(page, "Yes, remove Mum")).toBeFocused();
      await button(page, "Keep it").click();
      await expect(button(page, "Remove Mum")).toBeFocused();
      await button(page, "Change Mum").click();
      await expect(field(page, "Name of this address")).toBeFocused();
      await button(page, "Cancel").click();
      await expect(button(page, "Change Mum")).toBeFocused();

      await addSimpleToCart(page, COMB);
      await page.goto("/cart");
      await expect(headerLink(page, "Your account")).toBeVisible();
      await expect(page.locator("main").getByText(/No account needed/).filter({ visible: true })).toHaveCount(0);
      await button(page, "Continue to checkout").click();
      await button(page, "Mum").click();
      await expect(text(page, "Mum is filled in. Check the details, then continue.")).toBeVisible();
      await expect(field(page, "Recipient name")).toHaveValue("Demo Mother");
      const masked = `This order will be saved to s•••@example.test.`;
      await expect(text(page, masked)).toBeVisible();
      await expect(page.locator("main").getByText(/No account needed/).filter({ visible: true })).toHaveCount(0);
      await expect(text(page, email)).toHaveCount(0);
      await expectSound(page, "checkout, signed in");
      await button(page, "Continue to delivery").click();
      await expect(button(page, "Continue to payment")).toBeEnabled();
      // It is saved already, so there is nothing to offer.
      await expect(button(page, "Save this address")).toHaveCount(0);
      await expectSound(page, "delivery, signed in");
      await button(page, "Continue to payment").click();
      await expect(heading(page, "Review and pay")).toBeVisible();
      await expect(text(page, masked)).toBeVisible();
      await expect(text(page, "Mum (Remera)")).toBeVisible();
      await expect(page.locator("main").getByText(/No account needed/).filter({ visible: true })).toHaveCount(0);
      await expectSound(page, "payment, signed in");
      await pay(page, "+250788123000");
      const order = await confirmed(page);
      await expect(text(page, "Saved to your account")).toBeVisible();
      const [row] = await sql<{ recipient_name: string }>("SELECT recipient_name FROM commerce.orders WHERE id = $1", [order.id]);
      expect(row!.recipient_name).toBe("Demo Mother");
      await page.goto("/orders");
      await expect(page.getByRole("region", { name: "Saved to your account" }).getByRole("link", { name: order.reference })).toBeVisible();
      errors.expectClean();
    });

    test("an address typed at checkout is saved to the account", async ({ page, context }) => {
      const errors = guard(context);
      await signIn(page, address());
      await addSimpleToCart(page, COMB);
      await checkoutToPayment(page);
      await page.getByRole("button", { name: /Change|Edit|Back/ }).filter({ visible: true }).first().click();
      if ((await button(page, "Continue to delivery").count()) > 0) await button(page, "Continue to delivery").click();
      await button(page, "Save this address").click();
      await field(page, "Name of this address").fill("Work");
      await expectSound(page, "saving an address at checkout");
      await button(page, "Save address").click();
      await expect(text(page, "Work is saved to your account.")).toBeVisible();
      await page.goto("/account");
      await expect(heading(page, /^Work/)).toBeVisible();
      await button(page, "Remove Work").click();
      await button(page, "Yes, remove Work").click();
      await expect(text(page, "Work is removed.")).toBeVisible();
      await expect(text(page, "No saved address yet. Save one to fill in checkout with one tap.")).toBeVisible();
      errors.expectClean();
    });

    test("a favourite chosen by a guest is kept after signing in", async ({ page, context }) => {
      const errors = guard(context);
      await page.goto(`/products/${COMB}`);
      await button(page, "Save to favourites").click();
      await expect(page).toHaveURL(/\/login\?next=/);
      await finishSignIn(page, address(), `${appOrigin()}/products/${COMB}`);
      await expect(button(page, "Remove from favourites")).toBeVisible();
      await expectSound(page, "product page, signed in");
      await page.goto("/account");
      const favourites = page.getByRole("region", { name: "Favourites" });
      await expect(favourites.getByRole("link")).toHaveAttribute("href", `/products/${COMB}`);
      await expectSound(page, "account with a favourite");
      await favourites.getByRole("button", { name: /^Remove/ }).click();
      await expect(text(page, /^No favourites yet\./)).toBeVisible();
      errors.expectClean();
    });

    test("an account is deleted once its orders are finished", async ({ page, context }) => {
      const errors = guard(context);
      const email = address();
      await signIn(page, email);
      const order = await buy(page);
      await page.goto("/account");
      await button(page, "Delete my account").click();
      const dialog = page.getByRole("dialog", { name: "Delete your account?" });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "E-mail me a code to confirm" }).click();
      await expect(dialog.getByLabel("6-digit code", { exact: true })).toBeVisible();
      await expectSound(page, "delete dialog");
      await dialog.getByLabel("6-digit code", { exact: true }).fill(await codeFor(email));
      const remove = dialog.getByRole("button", { name: "Delete my account for good" });
      // The word is typed out, exactly: the button stays active and says what is missing.
      const word = dialog.getByLabel("Type DELETE to confirm", { exact: true });
      await word.fill("delete");
      await remove.click();
      await expect(dialog.getByText("Type DELETE in capital letters to confirm.", { exact: true })).toBeVisible();
      await expect(word).toBeFocused();
      await word.fill("DELETE");
      await remove.click();
      await expect(dialog.getByText(`Order ${order.reference} is not finished yet.`, { exact: false })).toBeVisible();
      await expect(dialog.getByRole("link", { name: "Message us on WhatsApp" })).toBeVisible();
      await sql("UPDATE commerce.orders SET state = 'DELIVERED' WHERE id = $1", [order.id]);
      await remove.click();
      await expect(text(page, "Your account is deleted.")).toBeVisible();
      await expect(headerLink(page, "Sign in")).toBeVisible();
      expect(await sql("SELECT 1 FROM commerce.customer_profiles WHERE email = $1", [email])).toEqual([]);
      const response = await page.goto("/account");
      await expect(page).toHaveURL(/\/login\?next=%2Faccount$/);
      expect(response!.status()).toBe(200);
      errors.expectClean([refused(409, "/account/deletion")]);
    });

    test("after signing out, Back and offline show nothing private", async ({ page, context }) => {
      const errors = guard(context);
      await patchSettings({ pwa_browse: true, pwa_cart: true });
      try {
        const email = address();
        await signIn(page, email);
        await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, { timeout: 15_000 });
        const order = await buy(page);
        await addSimpleToCart(page, BAG);
        await page.goto("/orders");
        await expect(link(page, order.reference)).toBeVisible();
        await page.goto("/account");
        await expect(text(page, email)).toBeVisible();
        await button(page, "Sign out").click();
        await expect(text(page, "You are signed out.")).toBeVisible();
        await expect(headerLink(page, "Sign in")).toBeVisible();
        await expectSound(page, "after signing out");
        const secret = async (where: string) => {
          const body = await page.locator("body").innerText();
          expect(body, where).not.toContain(email);
          expect(body, where).not.toContain(order.reference);
        };
        await secret("after signing out");
        for (let step = 0; step < 3; step++) {
          await page.goBack();
          await page.waitForLoadState();
          await secret(`Back ${step + 1}: ${page.url()}`);
        }
        await page.goto(order.path);
        await secret("the order's own address");
        const cart = await (await context.request.get("/api/v1/cart")).json();
        expect(cart.lines, "the cart stays").toHaveLength(1);

        await context.setOffline(true);
        for (const where of ["/account", "/orders", order.path, "/login"]) {
          await page.goto(where).catch(() => null); // Chrome's own offline page is an error to Playwright.
          await secret(`offline ${where}`);
        }
        // An offline page loads itself again once the network is back: leave it first.
        await page.goto("about:blank");
        await context.setOffline(false);
        await page.goto("/");
        const stored = await page.evaluate(async () => {
          const found: string[] = [];
          for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) found.push(new URL(request.url).pathname);
          return { found, storage: JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) };
        });
        expect(stored.found.filter((url) => /account|orders|login/.test(url.replace(/^\/_next\/static\/.*/, "")))).toEqual([]);
        expect(stored.storage).not.toContain(email);
        expect(stored.storage).not.toContain(order.reference);
      } finally {
        await context.setOffline(false);
        await patchSettings({ pwa_browse: baseline.pwa_browse, pwa_cart: baseline.pwa_cart });
      }
      errors.expectClean([/ERR_INTERNET_DISCONNECTED|ERR_FAILED|Failed to fetch|offline/i]);
    });

    test("a seller and a shopper share one browser without touching each other", async ({ page, context }) => {
      const errors = guard(context);
      const authUserId = randomUUID();
      const tag = authUserId.slice(0, 8);
      const [seller] = await sql<{ id: string }>(
        "INSERT INTO commerce.sellers (name, is_active, type, status, slug) VALUES ($1, true, 'THIRD_PARTY', 'APPROVED', $2) RETURNING id",
        [`Synthetic shared shop ${tag}`, `shared-shop-${tag}`],
      );
      await sql("INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name) VALUES ($1, $2, $3, 'Synthetic Seller')", [seller!.id, authUserId, `seller-${tag}@example.test`]);
      const sellerCookie = { name: "bb_test_vendor", value: `${authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" as const };
      await context.addCookies([sellerCookie]);
      await signIn(page, address());
      await page.goto("/vendor/money");
      await expect(heading(page, "Monthly statements")).toBeVisible();

      // The shopper signs out: the seller stays signed in.
      await page.goto("/account");
      await button(page, "Sign out").click();
      await expect(text(page, "You are signed out.")).toBeVisible();
      await page.goto("/vendor/money");
      await expect(heading(page, "Monthly statements")).toBeVisible();

      // The seller's session ends: the shopper stays signed in. The TEST build has no real seller sign-out
      // (it belongs to Supabase), so its cookie is removed as that sign-out would remove it.
      const email = address();
      await signIn(page, email);
      await context.clearCookies({ name: "bb_test_vendor" });
      await page.goto("/vendor/money");
      await expect(heading(page, "Monthly statements")).toHaveCount(0);
      await page.goto("/account");
      await expect(text(page, email)).toBeVisible();
      errors.expectClean();
    });

    test("signing out with a payment under way says what happened and how to go on", async ({ page, context }) => {
      const errors = guard(context);
      const email = address();
      await signIn(page, email);
      await addSimpleToCart(page, COMB);
      await checkoutToPayment(page);
      await pay(page, "+250788123002"); // the simulated wallet never answers this one
      await page.goto("/account");
      await button(page, "Sign out").click();
      await expect(text(page, "You are signed out.")).toBeVisible();
      await page.goto("/cart");
      await page.locator("main").getByRole("button", { name: /payment/i }).filter({ visible: true }).first().click();
      const closed = page.getByRole("alert").filter({ hasText: "This order no longer opens on this device." }).filter({ visible: true });
      await expect(closed).toHaveCount(1);
      await expect(closed).toContainText("If you approved the payment on your phone, it still counts: do not pay again.");
      await expect(closed.getByRole("link", { name: "Find an order" })).toHaveAttribute("href", "/order-access");
      await expectSound(page, "an order closed at sign-out");
      await closed.getByRole("link", { name: "Sign in" }).click();
      await finishSignIn(page, email, `${appOrigin()}/orders`);
      await expect(text(page, "Waiting for payment")).toBeVisible();
      errors.expectClean([refused(404, "/checkouts/")]);
    });

    test("an order from another device is added with a code sent to its address", async ({ page, context, browser }) => {
      const errors = guard(context);
      const guestContext = await browser.newContext({ baseURL: appOrigin(), viewport: { width, height: 800 } });
      const order = await buy(await guestContext.newPage());
      await guestContext.close();
      const recipient = address("order");
      await sql("UPDATE commerce.orders SET recipient_email = $2 WHERE id = $1", [order.id, recipient]);
      await signIn(page, address(), "/orders");
      await button(page, "E-mail me a code").click();
      await expect(text(page, "Enter your order number (for example BB-P9J2-GX4B).")).toBeVisible();
      await field(page, "Order number").fill(order.reference);
      await field(page, "Phone you paid or ordered with").fill("0788 555 111");
      await button(page, "E-mail me a code").click();
      await expect(text(page, "If these details match an order with an e-mail address, we sent a 6-digit code to that address.")).toBeVisible();
      await expectSound(page, "adding an order");
      // The running server sends this e-mail after its answer: it must still arrive.
      await field(page, "6-digit code").fill(await codeFor(recipient));
      await button(page, "Add this order").click();
      await expect(text(page, "The order is saved to your account.")).toBeVisible();
      await expect(page.getByRole("region", { name: "Saved to your account" }).getByRole("link", { name: order.reference })).toBeVisible();
      errors.expectClean();
    });

    test("with accounts off nothing of this is there, and no request is added with them on", async ({ page, context }) => {
      const errors = guard(context);
      const order = await buy(page);
      const visit = async () => {
        const seen = new Set<string>();
        const note = (request: Request) => {
          const url = new URL(request.url());
          if (url.origin === appOrigin() && url.pathname.startsWith("/api/")) seen.add(`${request.method()} ${url.pathname.replace(/[0-9a-f-]{36}/g, "{id}")}`);
        };
        page.on("request", note);
        for (const where of ["/", `/products/${COMB}`, "/cart", "/checkout", order.path]) {
          await page.goto(where);
          await page.waitForLoadState("networkidle");
        }
        page.off("request", note);
        return [...seen].sort();
      };
      await addSimpleToCart(page, COMB);
      const on = await visit();
      expect(on.filter((call) => call.includes("/account"))).toEqual([]);
      await expect(button(page, "Order again")).toBeVisible();

      await patchSettings({ shopper_accounts_enabled: false });
      expect(await visit()).toEqual(on);
      await expect(button(page, "Order again")).toHaveCount(0);
      await expect(page.getByRole("link", { name: /Sign in|Your account/ })).toHaveCount(0);
      await page.goto(`/products/${COMB}`);
      await expect(page.getByRole("button", { name: /favourites/ })).toHaveCount(0);
      await expect(page.locator("header").getByRole("link", { name: "Sign in", exact: true })).toHaveCount(0);
      await page.goto("/checkout");
      await expect(page.getByRole("link", { name: "Have an account? Sign in" })).toHaveCount(0);
      for (const missing of ["/login", "/account"]) {
        const response = await page.goto(missing);
        expect(response!.status(), missing).toBe(404);
        await expectNoHorizontalScroll(page);
      }
      await page.goto("/orders");
      await expect(page).toHaveURL(`${appOrigin()}/order-access`);
      for (const api of ["session", "orders", "profile", "addresses", "favorites"]) expect((await context.request.get(`/api/v1/account/${api}`)).status(), api).toBe(404);
      errors.expectClean([refused(404, "/login"), refused(404, "/account")]);
    });
  });
}

test("the header keeps one row with the account link, from 320 px and through the tight desktop widths", async ({ page, context }) => {
  const errors = guard(context);
  const boxes = () =>
    page.locator("header").first().evaluate((header) => {
      const shown = [...header.querySelectorAll<HTMLElement>("a, button, input")].filter((el) => el.checkVisibility() && el.getBoundingClientRect().width > 0 && !el.closest("[role=dialog]"));
      const rects = shown.map((el) => ({ name: el.getAttribute("aria-label") || el.textContent!.trim().slice(0, 30), box: el.getBoundingClientRect() }));
      const clash: string[] = [];
      for (const [i, a] of rects.entries())
        for (const b of rects.slice(i + 1)) {
          const nested = shown.some((el) => el.contains(shown[rects.indexOf(b)]!) && el === shown[i]);
          const over = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left) > 1 && Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top) > 1;
          if (over && !nested) clash.push(`${a.name} / ${b.name}`);
        }
      return { height: Math.round(header.getBoundingClientRect().height), clash, outside: rects.filter((r) => r.box.left < 0 || r.box.right > window.innerWidth + 1).map((r) => r.name) };
    });
  const widths = [320, 360, 390, 640, 768, 900, 1024, 1100, 1200, 1280, 1366, 1440];
  const measure = async () => {
    const found: Record<number, Awaited<ReturnType<typeof boxes>>> = {};
    for (const width of widths) {
      await page.setViewportSize({ width, height: 800 });
      await expectNoHorizontalScroll(page);
      found[width] = await boxes();
    }
    return found;
  };
  await patchSettings({ shopper_accounts_enabled: false });
  await page.goto("/shop");
  await page.waitForLoadState("networkidle");
  const before = await measure();
  await patchSettings({ shopper_accounts_enabled: true });
  await page.goto("/shop");
  await expect(headerLink(page, "Sign in")).toBeVisible();
  const after = await measure();
  for (const width of widths) {
    expect(after[width]!.height, `header height at ${width}`).toBe(before[width]!.height);
    expect(after[width]!.outside, `outside the screen at ${width}`).toEqual(before[width]!.outside);
    expect(after[width]!.clash, `overlap at ${width}`).toEqual(before[width]!.clash);
    await page.setViewportSize({ width, height: 800 });
    const box = (await headerLink(page, "Sign in").boundingBox())!;
    expect(Math.min(box.width, box.height), `account link at ${width}`).toBeGreaterThanOrEqual(44);
  }
  errors.expectClean();
});
