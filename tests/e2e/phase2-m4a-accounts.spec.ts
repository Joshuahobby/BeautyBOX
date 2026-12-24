import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page, Request } from "@playwright/test";
import pg from "pg";
import { expect, test } from "./fixtures";
import { addSimpleToCart, adminHeader, appOrigin, axeViolations, checkoutToPayment, expectNoHorizontalScroll, pay } from "./helpers";

// Phase 2 M4a (DR-199 to DR-201): the shopper account screens, in a real browser against the production
// build, each at 320, 390, 768 and 1440 px. Synthetic data on the local TEST database only; the e-mailed
// codes are read from the simulated mailbox (devsim.email_messages).

const env: Record<string, string> = {};
for (const line of fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", ".env.test"), "utf8").split(/\r?\n/)) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#")) env[line.slice(0, i)] = line.slice(i + 1);
}

async function sql<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  if (env.APP_ENV !== "test" || !new URL(env.MIGRATION_DATABASE_URL!).pathname.endsWith("beautybox_test")) throw new Error("TEST target only");
  const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<T>(text, values as never)).rows;
  } finally {
    await client.end();
  }
}

// ---- Settings and stock, put back as they were -----------------------------------------------------------

const SETTINGS = ["shopper_accounts_enabled", "notifications_enabled", "pwa_browse", "pwa_cart"];
let baseline: Record<string, unknown> = {};

/** Writes a new settings version that copies the latest one and changes only the given columns. */
const patchSettings = (patch: Record<string, unknown>) =>
  sql(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'M4a browser test') || $1::jsonb)).*
     FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
    [JSON.stringify(patch)],
  );

const COMB = "detangling-comb";
const BAG = "makeup-bag";
type Lot = { id: string; on_hand: number; held: number };
const lotsOf = (slugs: string[]) =>
  sql<Lot>(
    `SELECT l.id, l.quantity_on_hand AS on_hand, l.reserved_qty + l.committed_qty AS held FROM commerce.inventory_lots l
       JOIN commerce.variants v ON v.id = l.variant_id JOIN commerce.products p ON p.id = v.product_id WHERE p.slug = ANY($1)`,
    [slugs],
  );
/** Leaves this many to sell in each lot. */
const setStock = (slugs: string[], available: number) =>
  sql(
    `UPDATE commerce.inventory_lots l SET quantity_on_hand = l.reserved_qty + l.committed_qty + $2::int, version = l.version + 1
       FROM commerce.variants v JOIN commerce.products p ON p.id = v.product_id WHERE v.id = l.variant_id AND p.slug = ANY($1)`,
    [slugs, available],
  );
let stockBefore: Lot[] = [];

test.beforeAll(async () => {
  [baseline] = (await sql(`SELECT ${SETTINGS.join(", ")} FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`)) as [Record<string, unknown>];
  stockBefore = await lotsOf([COMB, BAG]);
});
test.beforeEach(async () => {
  await patchSettings({ shopper_accounts_enabled: true, notifications_enabled: true });
  await setStock([COMB, BAG], 20);
});
test.afterAll(async () => {
  await patchSettings(baseline);
  // What later specs can buy is again what this file found.
  for (const lot of stockBefore)
    await sql(`UPDATE commerce.inventory_lots SET quantity_on_hand = reserved_qty + committed_qty + $2::int, version = version + 1 WHERE id = $1`, [lot.id, lot.on_hand - lot.held]);
});

// ---- The browser -------------------------------------------------------------------------------------------

/** Collects every console error and page error. A refused request the test expects is named by its status. */
function guard(context: BrowserContext) {
  const problems: string[] = [];
  context.on("console", (message) => {
    if (message.type() === "error") problems.push(`${message.text()} (${message.location().url})`);
  });
  context.on("weberror", (error) => problems.push(String(error.error())));
  return {
    expectClean(allowed: RegExp[] = []) {
      expect(problems.filter((text) => !allowed.some((pattern) => pattern.test(text))), "console and page errors").toEqual([]);
    },
  };
}
/** Chrome's own line for a refused request to one address. */
const refused = (status: number, where: string) => new RegExp(`status of ${status} .*${where}`);

const accountCalls = (page: Page) => {
  const seen: string[] = [];
  page.on("request", (request: Request) => {
    if (new URL(request.url()).pathname.startsWith("/api/v1/account")) seen.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  return seen;
};

const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" }).filter({ visible: true });
const link = (page: Page, name: string | RegExp) => page.getByRole("link", { name, exact: typeof name === "string" }).filter({ visible: true });
const heading = (page: Page, name: string | RegExp) => page.getByRole("heading", { name, exact: typeof name === "string" }).filter({ visible: true });
const text = (page: Page, value: string | RegExp) => page.getByText(value, { exact: typeof value === "string" }).filter({ visible: true });
const field = (page: Page, label: string) => page.getByLabel(label, { exact: true }).filter({ visible: true });
const headerLink = (page: Page, name: string) => page.locator("header").getByRole("link", { name, exact: true }).filter({ visible: true });

/** No sideways scroll, no accessibility finding, and every control of the page itself at least 44 px high. */
async function expectSound(page: Page, where: string) {
  if (process.env.BB_M4A_EVIDENCE)
    await page.screenshot({ path: path.join(process.env.BB_M4A_EVIDENCE, `${page.viewportSize()!.width}-${where.replace(/\W+/g, "-")}.png`), fullPage: true });
  await expectNoHorizontalScroll(page);
  expect((await axeViolations(page)).map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), where).toEqual([]);
  const small = await page.locator("main").evaluate((main) =>
    [...main.querySelectorAll<HTMLElement>("button, input:not([type=hidden]), textarea")]
      .filter((el) => el.checkVisibility() && !el.closest("[aria-hidden=true]"))
      .map((el) => ({ name: (el.textContent || el.id).trim().slice(0, 40), height: el.getBoundingClientRect().height }))
      .filter((el) => el.height > 0 && el.height < 44),
  );
  if (/login|orders|account/.test(new URL(page.url()).pathname) && !/\/orders\/./.test(page.url())) expect(small, `${where}: targets under 44 px`).toEqual([]);
}

const address = (name = "shopper") => `${name}-${randomUUID().slice(0, 8)}@example.test`;

async function codeFor(recipient: string): Promise<string> {
  let code: string | undefined;
  await expect
    .poll(async () => {
      const [mail] = await sql<{ body: string }>("SELECT body FROM devsim.email_messages WHERE recipient = $1 AND body ~ '\\m[0-9]{6}\\M' ORDER BY created_at DESC, id DESC LIMIT 1", [recipient]);
      code = /\b(\d{6})\b/.exec(mail?.body ?? "")?.[1];
      return code;
    }, { message: `a code e-mailed to ${recipient}`, timeout: 15_000 })
    .toBeTruthy();
  return code!;
}
const otherCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

/** Fills in the sign-in form that is open now, and waits for the page it returns to. */
async function finishSignIn(page: Page, email: string, lands: string | RegExp) {
  await field(page, "E-mail address").fill(email);
  await button(page, "E-mail me a code").click();
  await expect(heading(page, "Enter your code")).toBeVisible();
  await field(page, "6-digit code").fill(await codeFor(email));
  await button(page, "Sign in").click();
  await expect(page).toHaveURL(lands);
}
async function signIn(page: Page, email: string, next = "/account") {
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await finishSignIn(page, email, `${appOrigin()}${next}`);
}

async function confirmed(page: Page): Promise<{ id: string; path: string; reference: string }> {
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(heading(page, "Your order is confirmed")).toBeVisible();
  const { pathname } = new URL(page.url());
  const [order] = await sql<{ reference: string }>("SELECT reference FROM commerce.orders WHERE id = $1", [pathname.slice(8)]);
  return { id: pathname.slice(8), path: pathname, reference: order!.reference };
}
async function buy(page: Page, slugs = [COMB]) {
  for (const slug of slugs) await addSimpleToCart(page, slug);
  await checkoutToPayment(page);
  await pay(page, "+250788123000");
  return confirmed(page);
}

for (const width of [320, 390, 768, 1440]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: width < 700 ? 780 : 900 }, contextOptions: { reducedMotion: "reduce" } });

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
      await expect(text(page, "Check your inbox for a 6-digit code. It works for 10 minutes.")).toBeVisible();
      await expect(text(page, "Can't find it? Check Spam or Promotions.")).toBeVisible();
      await expect(button(page, /^Send another code in \d+ seconds?$/)).toBeDisabled();
      await expect(field(page, "6-digit code")).toHaveAttribute("inputmode", "numeric");
      await expect(field(page, "6-digit code")).toHaveAttribute("autocomplete", "one-time-code");
      await expectSound(page, "code step");

      await page.reload();
      await expect(heading(page, "Enter your code")).toBeVisible();
      const kept = await page.evaluate(() => JSON.stringify({ ...sessionStorage }) + JSON.stringify({ ...localStorage }));
      expect(kept).not.toContain(email);
      const code = await codeFor(email);
      expect(kept).not.toContain(code);

      await button(page, "Sign in").click();
      await expect(text(page, "Enter the 6-digit code from the e-mail.")).toBeVisible();
      await field(page, "6-digit code").fill(otherCode(code));
      await button(page, "Sign in").click();
      await expect(text(page, "This code is invalid or has expired.")).toBeVisible();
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
      await expect(heading(page, "From this browser")).toBeVisible();
      await expect(link(page, order.reference)).toBeVisible();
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
      await expect(heading(page, "From this browser")).toHaveCount(0);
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
      await button(page, "Continue to checkout").click();
      await button(page, "Mum").click();
      await expect(text(page, "Mum is filled in. Check the details, then continue.")).toBeVisible();
      await expect(field(page, "Recipient name")).toHaveValue("Demo Mother");
      const masked = `This order will be saved to s•••@example.test.`;
      await expect(text(page, masked)).toBeVisible();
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
      await expect(text(page, "This order was closed on this device when its account was signed out.")).toBeVisible();
      await expectSound(page, "an order closed at sign-out");
      await link(page, "Sign in to see the order").click();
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
