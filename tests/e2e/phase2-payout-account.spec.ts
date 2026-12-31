import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { expect, test, type Page } from "./fixtures";
import { appOrigin, axeViolations, expectNoHorizontalScroll } from "./helpers";

// The owner of an approved shop, or of a closed one, changes the payout account with an e-mailed code (DR-222).
// Synthetic shops on the local TEST database only. The code is read from the simulated mailbox (no bypass).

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

/** A synthetic shop BeautyBOX holds RWF 4,000 for, with no payout account. */
async function shop(status: "APPROVED" | "CLOSED") {
  const authUserId = randomUUID();
  const tag = authUserId.slice(0, 8);
  const email = `seller-payout-${tag}@example.test`;
  const [seller] = await sql<{ id: string }>(
    "INSERT INTO commerce.sellers (name, is_active, type, status, slug, visible_to_shoppers) VALUES ($1, true, 'THIRD_PARTY', $2::commerce.\"SellerStatus\", $3, false) RETURNING id",
    [`Synthetic payout shop ${tag}`, status, `payout-shop-${tag}`],
  );
  await sql(
    "INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name) VALUES ($1, $2, $3, 'Synthetic Seller')",
    [seller!.id, authUserId, email],
  );
  await sql(
    `INSERT INTO commerce.vendor_ledger_entries (seller_id, type, amount_rwf, available_at, dedupe_key, created_at, note)
     VALUES ($1, 'MANUAL_ADJUSTMENT', 4000, now(), $2, now(), 'Synthetic balance')`,
    [seller!.id, `adjustment:${randomUUID()}`],
  );
  return { sellerId: seller!.id, authUserId, email };
}

/** The newest 6-digit code in the simulated mailbox for this address. The server sends it straight after it answers. */
async function emailedCode(email: string): Promise<string> {
  let code = "";
  await expect
    .poll(async () => {
      const rows = await sql<{ body: string }>(
        "SELECT body FROM devsim.email_messages WHERE recipient = $1 AND subject LIKE '%verification code%' ORDER BY created_at DESC LIMIT 1",
        [email],
      );
      code = /code is (\d{6})/.exec(rows[0]?.body ?? "")?.[1] ?? "";
      return code;
    }, { timeout: 20_000 })
    .toMatch(/^\d{6}$/);
  return code;
}

async function expectAccessible(page: Page, where: string) {
  const serious = (await axeViolations(page)).filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), where).toEqual([]);
}

const account = (sellerId: string) =>
  sql<{ payout_method: string | null; payout_destination_masked: string | null; payout_destination_verified_at: Date | null }>(
    "SELECT payout_method, payout_destination_masked, payout_destination_verified_at FROM commerce.sellers WHERE id = $1", [sellerId],
  );

test("a closed shop's owner adds the payout account BeautyBOX pays, with an e-mailed code, on a phone", async ({ page, context }) => {
  const closed = await shop("CLOSED");
  await page.setViewportSize({ width: 320, height: 800 });
  await context.addCookies([{ name: "bb_test_vendor", value: `${closed.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);

  // The closed shop's page says what stands in the way and where to fix it.
  await page.goto("/vendor/closed");
  await expect(page.getByText("BeautyBOX cannot pay you yet", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Add a payout account" }).click();
  await expect(page).toHaveURL(/\/vendor\/closed\/payout-account$/);
  await expect(page.getByRole("heading", { name: "Payout account", level: 1 })).toBeVisible();
  await expect(page.getByText("No payout account is saved for your shop yet.")).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Payout account, nothing saved");

  // What is wrong is said at the field, and no code is sent for it.
  await page.getByRole("button", { name: "Send me a code" }).click();
  const number = page.getByLabel("Mobile Money number");
  await expect(number).toBeFocused();
  await expect(page.getByText("Enter the Mobile Money number.")).toBeVisible();
  await number.fill("0788 123 457");
  await page.getByRole("button", { name: "Send me a code" }).click();
  await expect(page.getByLabel("Name on the account")).toBeFocused();
  await page.getByLabel("Name on the account").fill("Synthetic Seller");

  // The code is for exactly this account; a wrong one is refused at the field.
  await page.getByRole("button", { name: "Send me a code" }).click();
  await expect(page.getByText(`We sent a 6-digit code to ${closed.email}.`, { exact: false })).toBeVisible();
  const code = await emailedCode(closed.email);
  const field = page.getByLabel("6-digit code");
  await field.fill(code === "000000" ? "111111" : "000000");
  await page.getByRole("button", { name: "Save this payout account" }).click();
  await expect(page.getByText("This code is invalid or has expired.")).toBeVisible();
  expect((await account(closed.sellerId))[0]).toMatchObject({ payout_method: null });
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Payout account, the code step");

  await field.fill(code);
  await page.getByRole("button", { name: "Save this payout account" }).click();
  await expect(page.getByText("Your payout account is saved", { exact: true })).toBeVisible();
  await expect(page.getByText("+250 7•• ••• 457", { exact: true })).toBeVisible();
  await expect(page.getByText("Waiting for verification", { exact: true })).toBeVisible();
  await expect(page.getByText(/^BeautyBOX checks this account before it pays you\. No payout before /)).toBeVisible();
  // The number typed is no longer on the screen, and the full number never comes back.
  await expect(page.getByLabel("Mobile Money number")).toHaveValue("");
  await expect(page.getByText("0788 123 457")).toHaveCount(0);
  expect((await account(closed.sellerId))[0]).toMatchObject({ payout_method: "MTN_MOMO_RWA", payout_destination_masked: "+250 7•• ••• 457", payout_destination_verified_at: null });
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Payout account, changed");

  // Back on the closed shop's page: the account is there, BeautyBOX has yet to check it, and it can be corrected.
  await page.getByRole("link", { name: "Back to your closed shop" }).click();
  await expect(page.getByRole("heading", { name: "Your shop is closed" })).toBeVisible();
  await expect(page.getByText(/BeautyBOX has not checked your payout account yet/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Change payout account" })).toHaveAttribute("href", "/vendor/closed/payout-account");
  // A closed shop still has no seller workspace.
  await page.goto("/vendor/payout-account");
  await expect(page.getByRole("heading", { name: "Payout account", level: 1 })).toHaveCount(0);
});

test("an approved shop's owner changes the payout account to a bank account, on a wide screen", async ({ page, context }) => {
  const open = await shop("APPROVED");
  await page.setViewportSize({ width: 1440, height: 900 });
  await context.addCookies([{ name: "bb_test_vendor", value: `${open.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);

  await page.goto("/vendor/money");
  await page.getByRole("link", { name: "Add a payout account" }).click();
  await expect(page).toHaveURL(/\/vendor\/payout-account\?from=money$/);
  // Opened from Money, the bar goes back to Money; opened from Shop settings, back to Shop settings.
  await expect(page.getByRole("link", { name: "Back to Money" })).toHaveAttribute("href", "/vendor/money");
  await page.getByLabel("Payout method").selectOption({ label: "Bank transfer" });
  await page.getByLabel("Bank account number").fill("RW00 1234 5678 9012");
  await page.getByLabel("Name on the account").fill("Synthetic Seller Ltd");
  await page.getByRole("button", { name: "Send me a code" }).click();
  await expect(page.getByText("RW00 1234 5678 9012", { exact: true })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Payout account, wide, the code step");

  // "Change the details" goes back without spending anything; a new code is then needed.
  await page.getByRole("button", { name: "Change the details" }).click();
  await expect(page.getByLabel("Bank account number")).toHaveValue("RW00 1234 5678 9012");
  expect((await account(open.sellerId))[0]).toMatchObject({ payout_method: null });

  await page.goto("/vendor/settings");
  await page.getByRole("link", { name: "Add a payout account" }).click();
  await expect(page).toHaveURL(/\/vendor\/payout-account$/);
  await expect(page.getByRole("link", { name: "Back to shop settings" })).toHaveAttribute("href", "/vendor/settings");

  // The closed shop's page is not this shop's.
  await page.goto("/vendor/closed/payout-account");
  await expect(page).not.toHaveURL(/closed/);
  await expect(page.getByRole("link", { name: "Back to your closed shop" })).toHaveCount(0);
});
