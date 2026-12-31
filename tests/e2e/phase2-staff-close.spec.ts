import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { expect, test, type Page } from "./fixtures";
import { adminHeader, appOrigin, axeViolations, expectNoHorizontalScroll } from "./helpers";

// BeautyBOX closes a shop (Seller Agreement 11.4, DR-216): the "Close this shop" section of the staff shop page.
// Synthetic data on the local TEST database only, signed in through the TEST-only staff header.

const env: Record<string, string> = {};
for (const line of fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", ".env.test"), "utf8").split(/\r?\n/)) {
  const i = line.indexOf("=");
  if (i > 0 && !line.startsWith("#")) env[line.slice(0, i)] = line.slice(i + 1);
}

async function sql<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  if (env.APP_ENV !== "test" || !new URL(env.MIGRATION_DATABASE_URL!).pathname.endsWith("beautybox_test")) {
    throw new Error("TEST target only");
  }
  const client = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<T>(text, values as never)).rows;
  } finally {
    await client.end();
  }
}

/** An approved synthetic shop that BeautyBOX holds a balance for (positive) or is owed one by (negative). */
async function shopWithBalance(balanceRwf: number) {
  const authUserId = randomUUID();
  const tag = authUserId.slice(0, 8);
  const shopName = `Synthetic closing shop ${tag}`;
  const [seller] = await sql<{ id: string }>(
    "INSERT INTO commerce.sellers (name, is_active, type, status, slug) VALUES ($1, true, 'THIRD_PARTY', 'APPROVED', $2) RETURNING id",
    [shopName, `closing-shop-${tag}`],
  );
  await sql(
    "INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name) VALUES ($1, $2, $3, 'Synthetic Seller')",
    [seller!.id, authUserId, `seller-closing-${tag}@example.test`],
  );
  await sql(
    `INSERT INTO commerce.vendor_ledger_entries (seller_id, type, amount_rwf, available_at, dedupe_key, created_at, note)
     VALUES ($1, 'MANUAL_ADJUSTMENT', $2, now(), $3, now(), 'Synthetic balance')`,
    [seller!.id, balanceRwf, `adjustment:${randomUUID()}`],
  );
  return { sellerId: seller!.id, shopName, authUserId };
}

/** A synthetic staff member of one role, as the TEST-only staff header names them. */
async function staffHeader(role: "OPERATIONS") {
  const authUserId = randomUUID();
  await sql("INSERT INTO commerce.staff_members (auth_user_id, email, display_name, role) VALUES ($1, $2, $3, $4)", [
    authUserId, `closing-staff-${authUserId}@example.test`, "Synthetic Staff", role,
  ]);
  return `${authUserId}:aal2`;
}

async function expectAccessible(page: Page, where: string) {
  const serious = (await axeViolations(page)).filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), where).toEqual([]);
}

test("an administrator gives notice, takes it back, gives it again and closes a shop, on a phone", async ({ page }) => {
  const shop = await shopWithBalance(-2_500);
  await page.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`/staff/vendors/${shop.sellerId}`);

  const section = page.getByRole("region", { name: "Close this shop" });
  await expect(section).toBeVisible();
  await expect(section.getByText("Not given", { exact: true })).toBeVisible();
  await expect(section.getByText("The shop owes BeautyBOX", { exact: true })).toBeVisible();
  await expect(section.getByText("RWF 2,500", { exact: true })).toBeVisible();
  // A debt is a warning, not a stop: the section still offers the closing.
  await expect(section.getByText("Know this before you close it")).toBeVisible();
  await expect(section.getByText(/owes BeautyBOX RWF 2,500\. Closing does not clear it/)).toBeVisible();
  await expect(section.getByText("This shop cannot be closed yet")).toHaveCount(0);
  await expect(section.getByRole("button", { name: "Close shop for good" })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Close this shop, no notice yet");

  // 14 days' notice: refused without a reason, then given.
  await section.getByRole("button", { name: "Give 14 days' notice" }).click();
  const giveDialog = page.getByRole("dialog", { name: `Give ${shop.shopName} 14 days' notice` });
  await expect(giveDialog).toBeVisible();
  await giveDialog.getByRole("button", { name: "Give notice" }).click();
  await expect(giveDialog.getByText("Required.")).toBeVisible();
  await giveDialog.getByLabel("Why BeautyBOX is closing the shop").fill("Repeated breaches of the agreement.");
  await giveDialog.getByRole("button", { name: "Give notice" }).click();
  await expect(giveDialog).toHaveCount(0);
  await expect(section.getByText(/^Given .+\. The shop can be closed with notice from .+\.$/)).toBeVisible();
  await expect(section.getByRole("button", { name: "Withdraw notice" })).toBeVisible();
  await expect(section.getByRole("button", { name: "Give 14 days' notice" })).toHaveCount(0);
  expect((await sql<{ given: boolean }>("SELECT close_notice_given_at IS NOT NULL AS given FROM commerce.sellers WHERE id = $1", [shop.sellerId]))[0]!.given).toBe(true);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Close this shop, notice given");

  // Taken back, then given again.
  await section.getByRole("button", { name: "Withdraw notice" }).click();
  const withdrawDialog = page.getByRole("dialog", { name: `Withdraw the notice given to ${shop.shopName}` });
  await withdrawDialog.getByLabel("Why you are withdrawing it").fill("The shop put it right.");
  await withdrawDialog.getByRole("button", { name: "Withdraw notice" }).click();
  await expect(withdrawDialog).toHaveCount(0);
  await expect(section.getByText("Not given", { exact: true })).toBeVisible();
  await section.getByRole("button", { name: "Give 14 days' notice" }).click();
  await giveDialog.getByLabel("Why BeautyBOX is closing the shop").fill("Repeated breaches again.");
  await giveDialog.getByRole("button", { name: "Give notice" }).click();
  await expect(giveDialog).toHaveCount(0);
  await expect(section.getByRole("button", { name: "Withdraw notice" })).toBeVisible();

  // Closing: "notice was given" is not on offer while the 14 days run, and the word has to be typed in capitals.
  await section.getByRole("button", { name: "Close shop for good" }).click();
  const closeDialog = page.getByRole("alertdialog", { name: `Close ${shop.shopName} for good` });
  await expect(closeDialog).toBeVisible();
  await expect(closeDialog.getByText(/The shop owes BeautyBOX RWF 2,500\. Closing does not clear it\./)).toBeVisible();
  const why = closeDialog.getByLabel("Why BeautyBOX is closing it");
  await expect(why.locator("option")).toHaveText([
    "Choose why", "A serious breach of the agreement", "A product that is not allowed", "Fraud", "The law or a regulator requires it",
  ]);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Close dialog");
  await closeDialog.getByRole("button", { name: "Close shop" }).click();
  await expect(closeDialog.getByText("Required.")).toHaveCount(3);
  await why.selectOption({ label: "A product that is not allowed" });
  await closeDialog.getByLabel("What happened").fill("The shop sold a product the agreement does not allow.");
  await closeDialog.getByLabel("Type CLOSE to confirm").fill("close");
  await closeDialog.getByRole("button", { name: "Close shop" }).click();
  await expect(closeDialog.getByText("Type CLOSE in capital letters to confirm.")).toBeVisible();
  expect((await sql<{ status: string }>("SELECT status FROM commerce.sellers WHERE id = $1", [shop.sellerId]))[0]!.status).toBe("APPROVED");
  await closeDialog.getByLabel("Type CLOSE to confirm").fill("CLOSE");
  await closeDialog.getByRole("button", { name: "Close shop" }).click();
  await expect(closeDialog).toHaveCount(0);

  // The shop is closed for good: the section is gone, the page says so and why, and the database agrees.
  await expect(page.getByRole("heading", { name: "Close this shop" })).toHaveCount(0);
  await expect(page.getByText("This shop is closed for good. A closed shop is never opened again.")).toBeVisible();
  await expect(page.getByText("Closed by BeautyBOX (A product that is not allowed): The shop sold a product the agreement does not allow.")).toBeVisible();
  const [row] = await sql<{ status: string; is_paused: boolean; visible_to_shoppers: boolean }>(
    "SELECT status, is_paused, visible_to_shoppers FROM commerce.sellers WHERE id = $1", [shop.sellerId],
  );
  expect(row).toEqual({ status: "CLOSED", is_paused: false, visible_to_shoppers: false });
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "A shop closed by BeautyBOX");
});

test("the Close this shop section fits a phone and a desktop, and only an administrator is offered it", async ({ page }) => {
  const shop = await shopWithBalance(4_000);
  await page.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  for (const width of [320, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/staff/vendors/${shop.sellerId}`);
    const section = page.getByRole("region", { name: "Close this shop" });
    await expect(section).toBeVisible();
    await expect(section.getByText("BeautyBOX owes the shop", { exact: true })).toBeVisible();
    await expect(section.getByText("RWF 4,000", { exact: true })).toBeVisible();
    // This synthetic shop has no payout account at all. The owner can still add one after the closing (DR-222): the warning says so.
    await expect(section.getByText(/has no payout account, so BeautyBOX cannot pay it yet\. The owner can still add one after the shop is closed/)).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expectAccessible(page, `Close this shop at ${width}px`);

    // The dialog for the step that cannot be undone fits too, and the Escape key leaves it.
    await section.getByRole("button", { name: "Close shop for good" }).click();
    const dialog = page.getByRole("alertdialog", { name: `Close ${shop.shopName} for good` });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("BeautyBOX owes the shop RWF 4,000. Paying it needs a payout account that Finance has checked. The owner can still add or change it after the shop is closed.")).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expectAccessible(page, `Close dialog at ${width}px`);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }

  // Operations reads the shop and decides on it, but is not offered the closing.
  await page.setExtraHTTPHeaders({ "x-test-staff": await staffHeader("OPERATIONS") });
  await page.goto(`/staff/vendors/${shop.sellerId}`);
  await expect(page.getByRole("heading", { name: "Decisions", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Close this shop" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Close shop for good" })).toHaveCount(0);
});

test("a shop BeautyBOX closed reads what is true about its money, and is not promised a payout it will not get, on a phone", async ({ page, context }) => {
  // BeautyBOX can close a shop that owes it money, or is owed money with no payout account (DR-216). The closing itself is
  // covered above and by the integration tests; here the shops are closed in the database and their owners read the page.
  const owing = await shopWithBalance(-2_500);
  const owed = await shopWithBalance(4_000);
  for (const shop of [owing, owed]) {
    await sql("UPDATE commerce.sellers SET status = 'CLOSED', visible_to_shoppers = false, pause_reason = $2 WHERE id = $1", [
      shop.sellerId, "Closed by BeautyBOX (Fraud): Synthetic test.",
    ]);
  }
  await page.setViewportSize({ width: 320, height: 800 });
  const signInAs = (shop: { authUserId: string }) =>
    context.addCookies([{ name: "bb_test_vendor", value: `${shop.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);

  await signInAs(owing);
  await page.goto("/vendor/closed");
  await expect(page.getByRole("heading", { name: "Your shop is closed" })).toBeVisible();
  await expect(page.getByText("Your shop owes BeautyBOX money", { exact: true })).toBeVisible();
  await expect(page.getByText(/no future sale covers it/)).toBeVisible();
  await expect(page.getByText("Your shop owes this to BeautyBOX. Contact BeautyBOX support to settle it.")).toBeVisible();
  await expect(page.getByText(/BeautyBOX pays the balance below/)).toHaveCount(0);
  await expect(page.getByText(/Future sales cover this/)).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "A closed shop that owes BeautyBOX money");

  await context.clearCookies({ name: "bb_test_vendor" });
  await signInAs(owed);
  await page.goto("/vendor/closed");
  await expect(page.getByText("BeautyBOX cannot pay you yet", { exact: true })).toBeVisible();
  await expect(page.getByText(/no payout account for it\. Add one under Payout account below/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Add a payout account" })).toHaveAttribute("href", "/vendor/closed/payout-account");
  await expect(page.getByText(/BeautyBOX pays the balance below/)).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "A closed shop with money and no payout account");
});
