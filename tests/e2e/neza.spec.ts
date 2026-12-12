import fs from "node:fs";
import pg from "pg";
import { expect, test, type Page } from "./fixtures";
import { axeViolations, expectNoHorizontalScroll } from "./helpers";

// Plan task 6: the Neza chat, a floating launcher at the bottom right of every shop page,
// against the TEST database and the local synthetic profile only. Lip Hue's "Rosy" shade (RWF 12,000, 1 in stock)
// is the exact option under test; its lots are switched off and restored here, so no
// other browser test sees a change.

const PANEL = { name: "Neza" } as const;

function testDb() {
  const env: Record<string, string> = {};
  for (const line of fs.readFileSync(".env.test", "utf8").split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0 && !line.startsWith("#")) env[line.slice(0, at)] = line.slice(at + 1);
  }
  if (
    env.APP_ENV !== "test" ||
    !new URL(env.MIGRATION_DATABASE_URL!).pathname.endsWith("beautybox_test")
  )
    throw new Error("TEST target only");
  return new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
}

async function sql(text: string, values: unknown[] = []) {
  const client = testDb();
  await client.connect();
  try {
    return await client.query(text, values);
  } finally {
    await client.end();
  }
}

/** Settings are append-only: copy the latest version with only the Neza switch changed. */
async function setNeza(enabled: boolean) {
  const { rows } = await sql(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'commerce' AND table_name = 'settings_versions'
        AND column_name NOT IN ('id','version','created_at','reason','created_by_staff_id','neza_enabled','neza_profile','neza_currency','neza_allowance_micros')`,
  );
  const cols = rows.map((r: { column_name: string }) => `"${r.column_name}"`).join(", ");
  await sql(
    `INSERT INTO commerce.settings_versions (version, reason, neza_enabled, neza_profile, neza_currency, neza_allowance_micros, ${cols})
     SELECT version + 1, $1, $2, $3, $4, $5, ${cols}
       FROM commerce.settings_versions ORDER BY version DESC LIMIT 1`,
    [
      enabled ? "Browser test: Neza on (synthetic)" : "Browser test: Neza off",
      enabled,
      enabled ? "synthetic-v1" : null,
      // Typed questions need a monthly allowance; the synthetic profile costs nothing real.
      enabled ? "USD" : null,
      enabled ? 1_000_000 : null,
    ],
  );
}

async function setRosyAvailable(available: boolean) {
  await sql(
    `UPDATE commerce.inventory_lots l SET is_active = $1
       FROM commerce.variants v JOIN commerce.products p ON p.id = v.product_id
      WHERE l.variant_id = v.id AND p.slug = 'lip-hue' AND v.attributes->>'shade' = 'Rosy'`,
    [available],
  );
}

const launcher = (page: Page, name = "Ask Neza") =>
  page.getByRole("button", { name, exact: true }).filter({ visible: true });

async function openPanel(page: Page) {
  await launcher(page).click();
  const dialog = page.getByRole("dialog", PANEL);
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Neza's side of the conversation: excludes the hidden announcement of the same text. */
const thread = (page: Page) => page.getByRole("dialog", PANEL).getByTestId("neza-thread");

async function searchRosy(page: Page, locale: "en" | "fr" = "en") {
  const dialog = page.getByRole("dialog", PANEL);
  const f =
    locale === "en"
      ? { find: "Find a product", type: "Product type", shade: "Shade", budget: "Budget (RWF)", go: "Show matches" }
      : { find: "Trouver un produit", type: "Type de produit", shade: "Teinte", budget: "Budget (RWF)", go: "Voir les résultats" };
  const type = dialog.getByLabel(f.type, { exact: true });
  // The search form opens from the "Find a product" topic (or the Refine search button).
  if (!(await type.isVisible())) await dialog.getByRole("button", { name: f.find, exact: true }).click();
  await expect(type).toBeFocused();
  await type.fill("Lip Hue");
  await dialog.getByLabel(f.shade, { exact: true }).fill("Rosy");
  await dialog.getByLabel(f.budget, { exact: true }).fill("15000");
  await dialog.getByRole("button", { name: f.go }).click();
}

test.describe.serial("Neza shopping assistant", () => {
  test("the storefront works normally with Neza disabled", async ({ page }) => {
    await setNeza(false);
    await page.goto("/shop");
    await expect(page.getByRole("heading", { level: 1 }).filter({ visible: true })).toBeVisible();
    await expect(page.locator('a[href^="/products/"]').filter({ visible: true }).first()).toBeVisible();
    await expect(launcher(page)).toHaveCount(0);
    await page.goto("/help");
    await expect(page.locator("#main").getByRole("link", { name: "Track an order" })).toBeVisible();
    await expect(launcher(page)).toHaveCount(0);
    const disabled = await page.request.post("/api/v1/neza/turn", {
      headers: { Origin: "http://localhost:3100" },
      data: { kind: "guided", locale: "en", criteria: {}, interpretation: { products: false, topics: ["delivery"], unresolved: [] } },
    });
    expect(disabled.status()).toBe(503);
  });

  test.describe("enabled with the local synthetic profile", () => {
    test.beforeAll(async () => {
      await setNeza(true);
      await setRosyAvailable(true);
    });
    test.afterAll(async () => {
      await setRosyAvailable(true);
      await setNeza(false);
    });

    test("a first visit on a phone finds the exact shade, keeps it across close and reopen, and opens it", async ({ page, context }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/shop");
      // No "no guest cookie yet" check here: the cart creates the guest session on every shop
      // page once it hydrates, so that check only raced the cart.

      // The launcher floats at the bottom right, clear of the page edges.
      const box = (await launcher(page).boundingBox())!;
      expect(390 - (box.x + box.width)).toBeLessThanOrEqual(24);
      expect(844 - (box.y + box.height)).toBeLessThanOrEqual(24);

      const dialog = await openPanel(page);
      // Neza identifies itself and the processor before any free text can be sent.
      await expect(dialog.getByText("BeautyBOX's automated shopping assistant")).toBeVisible();
      await expect(dialog.getByText(/local simulated assistant/)).toBeVisible();
      await expectNoHorizontalScroll(page);

      await searchRosy(page);
      await expect(thread(page).getByText("Showing 1 matching option.", { exact: true })).toHaveCount(1);
      const card = dialog.getByRole("listitem").filter({ hasText: "Option: Rosy" });
      await expect(card).toBeVisible();
      await expect(card.getByText("RWF 12,000")).toBeVisible();
      await expect(dialog.getByText("Shade: Rosy", { exact: true })).toBeVisible();
      await expect(dialog.getByText("Less than RWF 15,000", { exact: true })).toBeVisible();
      expect((await context.cookies()).some((c) => c.name === "bb_guest")).toBe(true);
      expect(await axeViolations(page)).toEqual([]);

      // Close restores focus to the launcher; reopening on the same page keeps the search.
      await dialog.getByRole("button", { name: "Close Neza" }).click();
      await expect(dialog).toBeHidden();
      await expect(launcher(page)).toBeFocused();
      await openPanel(page);
      await expect(dialog.getByText("Shade: Rosy", { exact: true })).toBeVisible();
      await expect(card).toBeVisible();

      // The product link opens that exact option, counted without delaying navigation.
      const counted = page.waitForRequest(
        (r) => r.url().endsWith("/api/v1/neza/events") && r.method() === "POST",
      );
      await card.getByRole("link", { name: "View Lip Hue" }).click();
      expect((await counted).postDataJSON()).toEqual({ event: "PRODUCT_OPEN", locale: "en" });
      await expect(page).toHaveURL(/\/products\/lip-hue\?option=[0-9a-f-]{36}$/);
      await expect(
        page.getByRole("button", { name: "Select shade Rosy", exact: true }).filter({ visible: true }),
      ).toHaveAttribute("aria-pressed", "true");

      // A reload of the shop starts fresh.
      await page.goto("/shop");
      const fresh = await openPanel(page);
      await expect(fresh.getByText("Shade: Rosy", { exact: true })).toHaveCount(0);
    });

    test("a shade that sells out after the suggestion is never swapped for another", async ({ page }) => {
      await page.goto("/shop");
      const dialog = await openPanel(page);
      await searchRosy(page);
      const link = dialog.getByRole("listitem").filter({ hasText: "Option: Rosy" }).getByRole("link");
      await expect(link).toBeVisible();
      await setRosyAvailable(false);
      try {
        await link.click();
        await expect(page).toHaveURL(/\/products\/lip-hue\?option=/);
        await expect(
          page.getByText("The option you followed is not available now").filter({ visible: true }),
        ).toBeVisible();
        await expect(
          page.locator('button[aria-pressed="true"][aria-label^="Select shade"]').filter({ visible: true }),
        ).toHaveCount(0);
      } finally {
        await setRosyAvailable(true);
      }
    });

    test("French to English mid-search keeps the criteria and drops a slow earlier answer", async ({ page }) => {
      await page.goto("/shop");
      const dialog = await openPanel(page);
      await dialog.getByRole("radio", { name: "Français" }).check();
      await expect(dialog.getByRole("button", { name: "Fermer Neza" })).toBeVisible();
      await searchRosy(page, "fr");
      await expect(thread(page).getByText("1 option correspondante affichée.", { exact: true })).toHaveCount(1);
      await expect(dialog.getByText("Teinte : Rosy", { exact: true })).toBeVisible();
      await expect(dialog.getByText("Moins de 15 000 RWF", { exact: true })).toBeVisible();

      // Hold the next French turn, switch to English while it is in flight, then release it.
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/api/v1/neza/turn", async (route) => {
        if (route.request().postDataJSON()?.locale === "fr") {
          await held;
          await route.continue().catch(() => undefined);
        } else await route.continue();
      });
      await dialog.getByRole("button", { name: "Retours" }).click();
      await dialog.getByRole("radio", { name: "English" }).check();
      await expect(thread(page).getByText("Showing 1 matching option.", { exact: true })).toHaveCount(1);
      release();
      await page.waitForTimeout(500);
      await expect(dialog.getByText("Shade: Rosy", { exact: true })).toBeVisible();
      await expect(dialog.getByText("Less than RWF 15,000", { exact: true })).toBeVisible();
      await expect(dialog.getByText("Réponses de la boutique")).toHaveCount(0);
      await expect(dialog.getByText("1 option correspondante affichée.", { exact: true })).toHaveCount(0);
      await page.unroute("**/api/v1/neza/turn");

      // Removing a criterion is an explicit edit: counted, and focus stays in the panel.
      const edited = page.waitForRequest((r) => r.url().endsWith("/api/v1/neza/events"));
      await dialog.getByRole("button", { name: "Remove: Shade: Rosy" }).click();
      expect((await edited).postDataJSON()).toEqual({ event: "CRITERION_EDIT", locale: "en" });
      await expect(dialog.getByText("Shade: Rosy", { exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("heading", { name: "What you are looking for" })).toBeFocused();
      await dialog.getByRole("button", { name: "Start again" }).click();
      await expect(dialog.getByRole("button", { name: /^Remove: / })).toHaveCount(0);
      await expect(thread(page).getByText("Showing", { exact: false })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "Check delivery" })).toBeVisible();
    });

    test("on Help the floating launcher gives a keyboard path through topics and a Help route", async ({ page }) => {
      await page.goto("/help");
      const button = launcher(page);
      await button.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", PANEL);
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("heading", { name: "Neza", exact: true })).toBeFocused();

      // Tab reaches the guided topics; focus stays inside the dialog.
      const delivery = dialog.getByRole("button", { name: "Check delivery" });
      for (let i = 0; i < 12 && !(await delivery.evaluate((el) => el === document.activeElement)); i++)
        await page.keyboard.press("Tab");
      await expect(delivery).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(dialog.getByRole("heading", { name: "Shop answers" })).toBeVisible();
      await expect(dialog.getByRole("link", { name: "Go to Help" })).toBeVisible();
      expect(await axeViolations(page)).toEqual([]);

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(button).toBeFocused();
    });

    test("a typed question stays out of the URL and guided choices still work after it", async ({ page }) => {
      const marker = "NEZA-SYNTHETIC-MARKER-7Q";
      await page.goto("/help");
      const dialog = await openPanel(page);
      await expect(dialog.getByText("Before you type")).toBeVisible();
      const ask = dialog.getByRole("textbox", { name: "Your question" });
      await ask.fill(`A lip colour under RWF 15,000 ${marker}`);
      const sent = page.waitForResponse((r) => r.url().endsWith("/api/v1/neza/turn"));
      await dialog.getByRole("button", { name: "Send question" }).click();
      const response = await sent;
      expect(response.request().url()).not.toContain(marker);
      expect(await response.text()).not.toContain(marker);
      expect(page.url()).not.toContain(marker);
      await dialog.getByRole("button", { name: "Ways to pay" }).click();
      await expect(dialog.getByRole("heading", { name: "Shop answers" })).toBeVisible();
    });

    test("a typed shop question gets a written answer linked to its page, and a health question is declined", async ({ page }) => {
      await page.goto("/shop");
      const dialog = await openPanel(page);
      const ask = dialog.getByRole("textbox", { name: "Your question" });
      await ask.fill("Do you deliver outside Kigali?");
      await ask.press("Enter");
      await expect(thread(page).getByText("Not yet. Delivery covers the City of Kigali only.", { exact: true })).toBeVisible();
      await expect(thread(page).getByText("Neza wrote this from the shop's pages.", { exact: false })).toBeVisible();
      await expect(thread(page).getByRole("link", { name: "Help & FAQ" })).toBeVisible();

      await ask.fill("Is this cream safe for my eczema?");
      await ask.press("Enter");
      await expect(thread(page).getByText(/can't give health or skin advice/)).toBeVisible();
      expect(await axeViolations(page)).toEqual([]);
    });
  });
});
