import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page, Request } from "@playwright/test";
import pg from "pg";
import { expect, test } from "./fixtures";
import { addSimpleToCart, appOrigin, axeViolations, checkoutToPayment, expectNoHorizontalScroll, pay } from "./helpers";

// What the shopper account specs share (Phase 2 M4a). Synthetic data on the local TEST database only; the
// e-mailed codes are read from the simulated mailbox (devsim.email_messages).

export const env: Record<string, string> = {};
for (const line of fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", ".env.test"), "utf8").split(/\r?\n/)) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#")) env[line.slice(0, i)] = line.slice(i + 1);
}

export async function sql<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  if (env.APP_ENV !== "test" || !new URL(env.MIGRATION_DATABASE_URL!).pathname.endsWith("beautybox_test")) throw new Error("TEST target only");
  const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<T>(text, values as never)).rows;
  } finally {
    await client.end();
  }
}

/** Keeps the rows locked, as a slow change by somebody else does, until the returned function is called. */
export async function holdRows(text: string, values: unknown[]): Promise<() => Promise<void>> {
  if (env.APP_ENV !== "test" || !new URL(env.MIGRATION_DATABASE_URL!).pathname.endsWith("beautybox_test")) throw new Error("TEST target only");
  const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await client.connect();
  await client.query("BEGIN");
  await client.query(text, values as never);
  return async () => {
    await client.query("ROLLBACK");
    await client.end();
  };
}

// ---- Settings and stock, put back as they were -----------------------------------------------------------

const SETTINGS = [
  "shopper_accounts_enabled", "reviews_enabled", "marketplace_enabled", "notifications_enabled", "pwa_browse", "pwa_cart", "pwa_recovery",
  "same_day_cutoff_kigali", "shop_closing_buffer_minutes",
];
export const baseline: Record<string, unknown> = {};

/** Writes a new settings version that copies the latest one and changes only the given columns. */
export const patchSettings = (patch: Record<string, unknown>) =>
  sql(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'M4a browser test') || $1::jsonb)).*
     FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
    [JSON.stringify(patch)],
  );

export const COMB = "detangling-comb";
export const BAG = "makeup-bag";
type Lot = { id: string; on_hand: number; held: number };
const lotsOf = (slugs: string[]) =>
  sql<Lot>(
    `SELECT l.id, l.quantity_on_hand AS on_hand, l.reserved_qty + l.committed_qty AS held FROM commerce.inventory_lots l
       JOIN commerce.variants v ON v.id = l.variant_id JOIN commerce.products p ON p.id = v.product_id WHERE p.slug = ANY($1)`,
    [slugs],
  );
/** Leaves this many to sell in each lot. */
export const setStock = (slugs: string[], available: number) =>
  sql(
    `UPDATE commerce.inventory_lots l SET quantity_on_hand = l.reserved_qty + l.committed_qty + $2::int, version = l.version + 1
       FROM commerce.variants v JOIN commerce.products p ON p.id = v.product_id WHERE v.id = l.variant_id AND p.slug = ANY($1)`,
    [slugs, available],
  );
let stockBefore: Lot[] = [];

/** Turns accounts on and stocks both products for each test of a file, and puts everything back at its end. */
export function accountShop() {
  test.beforeAll(async () => {
    Object.assign(baseline, (await sql(`SELECT ${SETTINGS.join(", ")} FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`))[0]);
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
}

// ---- The browser -------------------------------------------------------------------------------------------

/** Collects every console error and page error. A refused request the test expects is named by its status. */
export function guard(context: BrowserContext) {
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
export const refused = (status: number, where: string) => new RegExp(`status of ${status} .*${where}`);

export const accountCalls = (page: Page) => {
  const seen: string[] = [];
  page.on("request", (request: Request) => {
    if (new URL(request.url()).pathname.startsWith("/api/v1/account")) seen.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  return seen;
};

export const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" }).filter({ visible: true });
export const link = (page: Page, name: string | RegExp) => page.getByRole("link", { name, exact: typeof name === "string" }).filter({ visible: true });
export const heading = (page: Page, name: string | RegExp) => page.getByRole("heading", { name, exact: typeof name === "string" }).filter({ visible: true });
export const text = (page: Page, value: string | RegExp) => page.getByText(value, { exact: typeof value === "string" }).filter({ visible: true });
export const field = (page: Page, label: string) => page.getByLabel(label, { exact: true }).filter({ visible: true });
export const headerLink = (page: Page, name: string) => page.locator("header").getByRole("link", { name, exact: true }).filter({ visible: true });

/** No sideways scroll, no accessibility finding, and every control of the page itself at least 44 px high. */
export async function expectSound(page: Page, where: string) {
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

/** expectSound at several widths of the page as it stands, which then gets its own width back. */
export async function expectSoundAt(page: Page, where: string, widths: readonly number[]) {
  const own = page.viewportSize()!;
  for (const width of [...widths.filter((other) => other !== own.width), own.width]) {
    await page.setViewportSize({ width, height: own.height });
    await expectSound(page, `${where} at ${width} px`);
  }
}

export const address = (name = "shopper") => `${name}-${randomUUID().slice(0, 8)}@example.test`;

export async function codeFor(recipient: string): Promise<string> {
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
export const otherCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

/** Fills in the sign-in form that is open now, and waits for the page it returns to. */
export async function finishSignIn(page: Page, email: string, lands: string | RegExp) {
  await field(page, "E-mail address").fill(email);
  await button(page, "E-mail me a code").click();
  await expect(heading(page, "Enter your code")).toBeVisible();
  await field(page, "6-digit code").fill(await codeFor(email));
  await button(page, "Sign in").click();
  await expect(page).toHaveURL(lands);
}
export async function signIn(page: Page, email: string, next = "/account") {
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await finishSignIn(page, email, `${appOrigin()}${next}`);
}

export async function confirmed(page: Page): Promise<{ id: string; path: string; reference: string }> {
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(heading(page, "Your order is confirmed")).toBeVisible();
  const { pathname } = new URL(page.url());
  const [order] = await sql<{ reference: string }>("SELECT reference FROM commerce.orders WHERE id = $1", [pathname.slice(8)]);
  return { id: pathname.slice(8), path: pathname, reference: order!.reference };
}
export async function buy(page: Page, slugs = [COMB]) {
  for (const slug of slugs) await addSimpleToCart(page, slug);
  await checkoutToPayment(page);
  await pay(page, "+250788123000");
  return confirmed(page);
}
