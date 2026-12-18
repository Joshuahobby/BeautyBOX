import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import pg from "pg";
import { expect, test, type Page } from "@playwright/test";

/**
 * The app's origin for this run, from Playwright's baseURL (E2E_PORT in playwright.config.ts), so no
 * spec assumes port 3100. Call it inside a test or hook.
 */
export const appOrigin = () => new URL(test.info().project.use.baseURL!).origin;

export async function addShadeToCart(
  page: Page,
  slug: string,
  shade: string,
  quantity = 1,
) {
  await page.goto(`/products/${slug}`);
  const add = page.getByRole("button", { name: "Add to cart", exact: true });
  await expect(add).toBeDisabled();
  await page
    .getByRole("button", { name: "Choose your shade", exact: true })
    .click();
  await page.getByRole("radio", { name: shade, exact: true }).check();
  await page.getByRole("button", { name: "Use " + shade, exact: true }).click();
  if (quantity !== 1)
    await page
      .getByRole("textbox", { name: "Quantity", exact: true })
      .fill(String(quantity));
  await add.click();
  await expect(page.getByText("Added to cart", { exact: true })).toBeVisible();
}

export async function addSimpleToCart(page: Page, slug: string) {
  await page.goto(`/products/${slug}`);
  await page.getByRole("button", { name: "Add to cart", exact: true }).click();
  await expect(page.getByText("Added to cart", { exact: true })).toBeVisible();
}

export async function checkoutToPayment(page: Page, place = "Kimironko", options: { email?: boolean } = {}) {
  await page.goto("/cart");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await expect(
    page.getByRole("heading", { name: "Your details" }),
  ).toBeVisible();
  await page.getByLabel("Recipient name").fill("Demo Recipient");
  await page.getByLabel("Delivery phone").fill("0788 555 111");
  if (options.email !== false) {
    await page
      .getByText("Add email for order updates (optional)")
      .filter({ visible: true })
      .click();
    await page.getByLabel("E-mail address").fill("buyer@example.com");
  }
  await page
    .getByRole("button", { name: "Continue to delivery" })
    .filter({ visible: true })
    .click();
  await page.getByLabel(/Search for a place/).fill(place);
  await page
    .getByRole("button", { name: new RegExp(place) })
    .first()
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "Pin set to" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(
    page.getByRole("heading", { name: "Review and pay" }),
  ).toBeVisible();
}

export async function pay(page: Page, payerPhone: string) {
  await page.getByLabel("MTN MoMo").check();
  await page.getByLabel("Paying phone").fill(payerPhone);
  await page.getByRole("button", { name: /^Pay RWF/ }).click();
  await expect(page).toHaveURL(/\/payment\//);
}

/**
 * WCAG 2.2 AA scan that first waits for the document title. Right after a staff action the
 * page refreshes, and the title can be briefly missing, so an immediate scan reported a
 * false "document-title" violation (flaky CI on 10 December 2026).
 */
export async function axeViolations(page: Page) {
  await expect(page).toHaveTitle(/\S/);
  const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  return scan.violations;
}

/** Fails the test if the page scrolls horizontally (FSD 12: no horizontal checkout scroll at 360 px). */
export async function expectNoHorizontalScroll(page: Page) {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow, "horizontal overflow in CSS px").toBeLessThanOrEqual(1);
}

/** Adds an active ADMIN to the TEST database and returns its `x-test-staff` header value. */
export async function adminHeader(): Promise<string> {
  const env: Record<string, string> = {};
  for (const line of fs.readFileSync(".env.test", "utf8").split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0 && !line.startsWith("#"))
      env[line.slice(0, at)] = line.slice(at + 1);
  }
  if (
    env.APP_ENV !== "test" ||
    !new URL(env.MIGRATION_DATABASE_URL!).pathname.endsWith("beautybox_test")
  )
    throw new Error("TEST target only");
  const client = new pg.Client({
    connectionString: env.MIGRATION_DATABASE_URL,
  });
  await client.connect();
  const authId = crypto.randomUUID();
  try {
    await client.query(
      "INSERT INTO commerce.staff_members (auth_user_id,email,display_name,role) VALUES ($1,$2,$3,'ADMIN')",
      [authId, `admin-${authId}@example.test`, "Test Admin"],
    );
  } finally {
    await client.end();
  }
  return `${authId}:aal2`;
}

/** A date-time-local value in Kigali time (UTC+2), offset from now. */
export const kigaliLocal = (offsetMs: number) =>
  new Date(Date.now() + offsetMs + 2 * 3600_000).toISOString().slice(0, 16);

/**
 * Folder for a design-exploration screenshot set. Runs write to the ignored
 * `test-results/design-screenshots/<set>` folder by default, so an ordinary browser run
 * leaves the working tree clean. Set `UPDATE_DESIGN_SCREENSHOTS=1` to refresh the committed
 * copies in `docs/design-explorations/<set>/screenshots`.
 */
export function designScreenshotDir(set: string): string {
  const root = path.resolve(import.meta.dirname, "..", "..");
  return process.env.UPDATE_DESIGN_SCREENSHOTS === "1"
    ? path.join(root, "docs", "design-explorations", set, "screenshots")
    : path.join(root, "test-results", "design-screenshots", set);
}
