import fs from "node:fs";
import pg from "pg";
import { expect, test, type Page } from "./fixtures";
import { appOrigin, axeViolations, expectNoHorizontalScroll } from "./helpers";

// DR-114: Neza's support chat, a floating launcher at the bottom right of every shop page,
// against the TEST database and the local simulated model only (free, deterministic, never
// contacts a provider). Settings are restored to "Neza off" afterwards.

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
      // The chat needs a monthly allowance; the synthetic profile costs nothing real.
      enabled ? "USD" : null,
      enabled ? 1_000_000 : null,
    ],
  );
}

const launcher = (page: Page, name = "Chat with Neza") =>
  page.getByRole("button", { name, exact: true }).filter({ visible: true });

async function openChat(page: Page) {
  await launcher(page).click();
  const dialog = page.getByRole("dialog", PANEL);
  await expect(dialog).toBeVisible();
  return dialog;
}

const thread = (page: Page) => page.getByRole("dialog", PANEL).getByTestId("neza-thread");

async function ask(page: Page, text: string) {
  const box = page.getByRole("dialog", PANEL).getByRole("textbox", { name: /Type your message|Écrivez votre message/ });
  await box.fill(text);
  await box.press("Enter");
}

test.describe.serial("Neza support chat", () => {
  test("the storefront works normally with Neza off, and shows no chat button", async ({ page }) => {
    await setNeza(false);
    await page.goto("/shop");
    await expect(page.getByRole("heading", { level: 1 }).filter({ visible: true })).toBeVisible();
    await expect(page.locator('a[href^="/products/"]').filter({ visible: true }).first()).toBeVisible();
    await expect(launcher(page)).toHaveCount(0);
    await page.goto("/help");
    await expect(page.locator("#main").getByRole("link", { name: "Track an order" })).toBeVisible();
    await expect(launcher(page)).toHaveCount(0);
    const disabled = await page.request.post("/api/v1/neza/chat", {
      headers: { Origin: appOrigin() },
      data: { locale: "en", turnId: crypto.randomUUID(), disclosureVersion: "synthetic-v1", messages: [{ role: "user", text: "Hello" }] },
    });
    expect(disabled.status()).toBe(503);
  });

  test.describe("on, with the local simulated model", () => {
    test.beforeAll(async () => {
      await setNeza(true);
    });
    test.afterAll(async () => {
      await setNeza(false);
    });

    test("the phone cart chip releases chat focus and opens the cart", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 720 });
      await page.goto("/shop");
      const chat = await openChat(page);
      const chip = chat.getByRole("button", { name: "View cart, 0 items" }).filter({ visible: true });
      await expect(chip).toBeVisible();
      await expectNoHorizontalScroll(page);
      await chip.click();
      const cart = page.getByRole("dialog", { name: "Your cart" }).filter({ visible: true });
      await expect(cart).toBeVisible();
      await expect(chat).toHaveCount(0);
      await expect(cart.getByRole("button").filter({ visible: true }).first()).toBeFocused();
    });

    test("on a phone, Neza explains BeautyBOX and keeps the conversation across pages", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/shop");

      // The launcher floats at the bottom right, clear of the page edges.
      const box = (await launcher(page).boundingBox())!;
      expect(390 - (box.x + box.width)).toBeLessThanOrEqual(24);
      expect(844 - (box.y + box.height)).toBeLessThanOrEqual(24);

      const dialog = await openChat(page);
      await expect(dialog.getByText("BeautyBOX assistant")).toBeVisible();
      await expect(dialog.getByText(/Hi, I'm Neza/)).toBeVisible();
      await expect(dialog.getByText(/Neza uses AI to reply/)).toBeVisible();
      await expect(dialog.getByRole("textbox", { name: "Type your message…" })).toBeFocused();
      await expectNoHorizontalScroll(page);
      expect(await axeViolations(page)).toEqual([]);

      // A starter question sends at once and the starters go away.
      await dialog.getByRole("button", { name: "What is BeautyBOX?" }).click();
      await expect(thread(page).getByText(/beauty and personal-care shop in Kigali/)).toBeVisible();
      await expect(dialog.getByRole("button", { name: "How much is delivery?" })).toHaveCount(0);

      // Close returns focus to the launcher; the conversation survives a new page.
      await dialog.getByRole("button", { name: "Close chat" }).click();
      await expect(dialog).toBeHidden();
      await expect(launcher(page)).toBeFocused();
      await page.goto("/help");
      await openChat(page);
      await expect(thread(page).getByText(/beauty and personal-care shop in Kigali/)).toBeVisible();

      // New chat starts over.
      await dialog.getByRole("button", { name: "New chat" }).click();
      await expect(thread(page).getByText(/beauty and personal-care shop in Kigali/)).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "What is BeautyBOX?" })).toBeVisible();
    });

    test("Neza finds products on the shelf, adds one to the cart and opens another", async ({ page }) => {
      await page.goto("/shop");
      const dialog = await openChat(page);
      await ask(page, "Do you have a makeup bag?");
      // The demo shelf has two bags with this name: take the reference one (RWF 10,000, one option).
      const bag = dialog.getByRole("listitem").filter({ hasText: "Her Majesty Cosmetics" }).filter({ hasText: "Makeup Bag" });
      await expect(bag).toBeVisible();
      await expect(bag.getByText("RWF 10,000")).toBeVisible();
      await bag.getByRole("button", { name: "Add to cart: Makeup Bag" }).click();
      await expect(page.getByText(/Added.*Makeup Bag/).first()).toBeAttached();

      await ask(page, "Any lip colours?");
      const lip = dialog.getByRole("listitem").filter({ hasText: "Her Majesty Cosmetics" }).filter({ hasText: "Lip Hue" });
      await expect(lip).toBeVisible();
      expect(await axeViolations(page)).toEqual([]);
      const counted = page.waitForRequest((r) => r.url().endsWith("/api/v1/neza/events") && r.method() === "POST");
      await lip.getByRole("link", { name: "Lip Hue" }).click();
      expect((await counted).postDataJSON()).toEqual({ event: "PRODUCT_OPEN", locale: "en" });
      await expect(page).toHaveURL(/\/products\/lip-hue$/);
      await expect(dialog).toBeHidden();
    });

    test("an order question shows the secure order form, and personal details never reach the AI", async ({ page }) => {
      const marker = "NEZA-SYNTHETIC-MARKER-7Q";
      await page.goto("/shop");
      const dialog = await openChat(page);
      await ask(page, "Where is my order?");
      const form = dialog.getByRole("form", { name: "Check an order" });
      await expect(form).toBeVisible();
      await form.getByLabel("Order number").fill("bb-2222-3333");
      await form.getByLabel("Phone number on the order").fill("0788123456");
      const lookup = page.waitForRequest((r) => r.url().endsWith("/api/v1/order-access/lookup"));
      await form.getByRole("button", { name: "Check order" }).click();
      expect((await lookup).postDataJSON()).toEqual({ reference: "BB-2222-3333", phone: "+250788123456" });
      await expect(form.getByText(/private link to the e-mail address/)).toBeVisible();

      // A message with an e-mail address is answered with fixed wording and never sent to the model.
      const sent = page.waitForResponse((r) => r.url().endsWith("/api/v1/neza/chat"));
      await ask(page, `Write to me at ${marker.toLowerCase()}@example.invalid`);
      const response = await sent;
      expect(await response.text()).not.toContain(marker.toLowerCase());
      expect(page.url()).not.toContain(marker.toLowerCase());
      await expect(thread(page).getByText(/please don't share e-mail addresses/)).toBeVisible();
      expect(await axeViolations(page)).toEqual([]);
    });

    test("in French, Neza declines a health question and offers a person", async ({ page }) => {
      await page.goto("/help");
      const button = launcher(page);
      await button.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", PANEL);
      await expect(dialog).toBeVisible();
      await dialog.getByRole("radio", { name: "Français" }).check();
      await expect(dialog.getByRole("button", { name: "Fermer la discussion" })).toBeVisible();
      await ask(page, "Cette crème est-elle bonne pour mon eczéma ?");
      await expect(thread(page).getByText(/conseils de santé/)).toBeVisible();
      await expect(thread(page).getByRole("link", { name: "WhatsApp" })).toHaveAttribute("href", /^https:\/\/wa\.me\/\d+$/);

      // Talk to a person is always one tap away.
      await dialog.getByRole("button", { name: "Parler à quelqu’un" }).click();
      await expect(dialog.getByText("Parler à notre équipe").first()).toBeVisible();
      expect(await axeViolations(page)).toEqual([]);

      // Escape closes and returns focus to the launcher, which now speaks French too.
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(launcher(page, "Discuter avec Neza")).toBeFocused();
    });

    test("there is no chat button on checkout", async ({ page }) => {
      await page.goto("/checkout");
      await expect(launcher(page)).toHaveCount(0);
    });
  });
});
