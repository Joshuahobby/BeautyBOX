import fs from "node:fs";
import pg from "pg";
import { test, expect, type Page } from "./fixtures";
import { addSimpleToCart, checkoutToPayment, pay } from "./helpers";

// DR-073: an offer created in Staff → Offers is shown in the shop, charged at checkout and
// kept on the order; ending it brings the regular price back at once. Citrus Shower Gel
// (RWF 6,000) is used by no other browser test, and the offer is ended before the test
// finishes, so later tests see regular prices.

async function adminHeader(): Promise<string> {
  const env: Record<string, string> = {};
  for (const line of fs.readFileSync(".env.test", "utf8").split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0 && !line.startsWith("#")) env[line.slice(0, at)] = line.slice(at + 1);
  }
  if (env.APP_ENV !== "test" || !new URL(env.MIGRATION_DATABASE_URL!).pathname.endsWith("beautybox_test"))
    throw new Error("TEST target only");
  const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await client.connect();
  const authId = crypto.randomUUID();
  try {
    await client.query(
      "INSERT INTO commerce.staff_members (auth_user_id,email,display_name,role) VALUES ($1,$2,$3,'ADMIN')",
      [authId, `offers-${authId}@example.test`, "Offers Admin"],
    );
  } finally {
    await client.end();
  }
  return `${authId}:aal2`;
}

/** A date-time-local value in Kigali time (UTC+2), offset from now. */
const kigaliLocal = (offsetMs: number) =>
  new Date(Date.now() + offsetMs + 2 * 3600_000).toISOString().slice(0, 16);

async function asStaff(page: Page, header: string | null) {
  await page.setExtraHTTPHeaders(header ? { "x-test-staff": header } : {});
}

test("an offer made in Staff is shown, charged at checkout and can be ended", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const staff = await adminHeader();

  await asStaff(page, staff);
  await page.goto("/staff/offers");
  await expect(page.getByRole("heading", { name: "Offers", level: 1 })).toBeVisible();
  const form = page.getByRole("form", { name: "New offer" });
  await form.getByLabel("Campaign").fill("Browser test offer");
  await form.getByLabel("Percentage off").fill("20");
  await form.getByLabel("Starts (Kigali time)").fill(kigaliLocal(-3600_000));
  await form.getByLabel("Ends (Kigali time)").fill(kigaliLocal(86_400_000));
  await form.getByLabel("Find a product").fill("Citrus Shower Gel");
  await form.getByRole("checkbox", { name: /^Citrus Shower Gel · / }).check();
  await expect(form.getByText("Products (1 chosen)")).toBeVisible();
  await form.getByRole("button", { name: "Create offers" }).click();
  await expect(form.getByText("1 offer created.")).toBeVisible();
  const offers = page.getByRole("region", { name: "Offers", exact: true });
  await expect(offers.getByText("Browser test offer")).toBeVisible();

  // The shop: 20% off RWF 6,000 is RWF 4,800, with the regular price struck through.
  await asStaff(page, null);
  await page.goto("/products/citrus-shower-gel");
  await expect(page.getByText("Browser test offer: 20% off until").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("Regular price RWF 6,000").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("RWF 4,800", { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await addSimpleToCart(page, "citrus-shower-gel");
  await page.goto("/cart");
  await expect(page.getByText("20% off").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("RWF 4,800").filter({ visible: true }).first()).toBeVisible();

  // The checkout and the order charge the offer price.
  await checkoutToPayment(page);
  await expect(page.getByText("RWF 4,800").filter({ visible: true }).first()).toBeVisible();
  await pay(page, "+250788123000");
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(page.getByText("RWF 4,800").filter({ visible: true }).first()).toBeVisible();

  // Ending it brings the regular price back at once.
  await asStaff(page, staff);
  await page.goto("/staff/offers");
  await offers.getByRole("button", { name: "End now: Citrus Shower Gel" }).click();
  await offers.getByLabel("Reason for ending Citrus Shower Gel").fill("Browser test finished");
  await offers.getByRole("button", { name: "End offer" }).click();
  await expect(offers.getByText("Browser test offer")).toBeHidden();
  await asStaff(page, null);
  await page.goto("/products/citrus-shower-gel");
  await expect(page.getByText("Browser test offer")).toHaveCount(0);
  await expect(page.getByText("RWF 6,000", { exact: true }).filter({ visible: true }).first()).toBeVisible();
});
