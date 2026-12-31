import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { expect, test, type Page } from "./fixtures";
import { appOrigin, axeViolations, expectNoHorizontalScroll } from "./helpers";

// A seller whose shop is closed applies for a new shop with the same sign-in, and goes on reading the closed shop's
// money and statements (DR-223). Synthetic shops on the local TEST database only.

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

/** Seller applications are open or closed: a new settings version that changes nothing else. */
const applications = (open: boolean) =>
  sql(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'Returning seller browser test',
       'vendor_signup_enabled', $1::boolean))).*
     FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
    [open],
  );

/**
 * A synthetic closed shop with a month of history. `owedRwf` is what BeautyBOX still owes it (0: settled); `closedBy`
 * is the recorded reason, which says who closed it.
 */
async function closedShop(owedRwf = 0, closedBy = "Closed by the shop") {
  const authUserId = randomUUID();
  const tag = authUserId.slice(0, 8);
  const name = `Synthetic closed shop ${tag}`;
  const [seller] = await sql<{ id: string }>(
    `INSERT INTO commerce.sellers (name, is_active, type, status, slug, visible_to_shoppers, pause_reason)
     VALUES ($1, true, 'THIRD_PARTY', 'CLOSED', $2, false, $3) RETURNING id`,
    [name, `closed-shop-${tag}`, closedBy],
  );
  await sql(
    "INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name) VALUES ($1, $2, $3, 'Synthetic Seller')",
    [seller!.id, authUserId, `seller-returning-${tag}@example.test`],
  );
  // Two entries, because the ledger refuses an adjustment of zero.
  for (const amount of [4_000 + owedRwf, -4_000]) {
    await sql(
      `INSERT INTO commerce.vendor_ledger_entries (seller_id, type, amount_rwf, available_at, dedupe_key, created_at, note)
       VALUES ($1, 'MANUAL_ADJUSTMENT', $2, now(), $3, now(), 'Synthetic entry')`,
      [seller!.id, amount, `adjustment:${randomUUID()}`],
    );
  }
  return { sellerId: seller!.id, name, authUserId };
}

async function staffHeader(role: "ADMIN" | "OPERATIONS") {
  const authUserId = randomUUID();
  await sql("INSERT INTO commerce.staff_members (auth_user_id, email, display_name, role) VALUES ($1, $2, $3, $4)", [
    authUserId, `returning-staff-${authUserId}@example.test`, "Synthetic Staff", role,
  ]);
  return `${authUserId}:aal2`;
}

async function expectAccessible(page: Page, where: string) {
  const serious = (await axeViolations(page)).filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), where).toEqual([]);
}

const memberships = (authUserId: string) =>
  sql<{ seller_id: string; superseded: boolean; status: string }>(
    `SELECT m.seller_id, m.superseded_at IS NOT NULL AS superseded, s.status::text AS status
       FROM commerce.seller_memberships m JOIN commerce.sellers s ON s.id = m.seller_id
      WHERE m.auth_user_id = $1 ORDER BY m.created_at`,
    [authUserId],
  );

test.beforeEach(async () => {
  await applications(true);
});

test("the owner of a closed shop applies for a new shop and still reads the closed shop's money, on a phone", async ({ page, context }) => {
  const shop = await closedShop();
  await page.setViewportSize({ width: 320, height: 800 });
  await context.addCookies([{ name: "bb_test_vendor", value: `${shop.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);

  // The closed shop's page offers the new application, below the money.
  await page.goto("/vendor/closed");
  await expect(page.getByRole("heading", { name: "Your shop is closed", level: 1 })).toBeVisible();
  const panel = page.getByRole("region", { name: "New shop" });
  await expect(panel.getByText("This shop stays closed.", { exact: false })).toBeVisible();
  await expect(panel.getByText("After you apply, nothing of this shop can be changed, its payout account included.", { exact: false })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Closed shop, new shop offered");

  // Asking first: "Not now" changes nothing.
  await panel.getByRole("button", { name: "Apply for a new shop", exact: true }).click();
  await expect(panel.getByText("Apply for a new shop?", { exact: true })).toBeVisible();
  await expect(panel.getByText("From now on this account opens your new application, and nothing of this shop can be changed. You keep reading its money and statements. This cannot be undone.")).toBeVisible();
  await expectAccessible(page, "Closed shop, asked to confirm");
  await panel.getByRole("button", { name: "Not now" }).click();
  await expect(panel.getByRole("button", { name: "Apply for a new shop", exact: true })).toBeVisible();
  expect(await memberships(shop.authUserId)).toEqual([{ seller_id: shop.sellerId, superseded: false, status: "CLOSED" }]);

  // Confirmed: the sign-in now opens the application.
  await panel.getByRole("button", { name: "Apply for a new shop", exact: true }).click();
  await panel.getByRole("button", { name: "Yes, apply for a new shop" }).click();
  await expect(page).toHaveURL(/\/sell$/);
  await expect(page.getByRole("heading", { name: "Sell on BeautyBOX", level: 1 })).toBeVisible();
  const rows = await memberships(shop.authUserId);
  expect(rows.map((row) => [row.superseded, row.status])).toEqual([[true, "CLOSED"], [false, "DRAFT"]]);

  // The application links to the earlier shop, which stays readable and nothing more.
  const earlier = page.getByRole("link", { name: `Money and statements of ${shop.name}` });
  await expect(earlier).toBeVisible();
  await expect(page.getByText(/^You applied again on \d{1,2} \w+ \d{4}\.$/)).toBeVisible();
  await expectNoHorizontalScroll(page);
  await earlier.click();
  await expect(page).toHaveURL(new RegExp(`/vendor/earlier-shop/${shop.sellerId}$`));
  await expect(page.getByRole("heading", { name: `${shop.name} (closed)`, level: 1 })).toBeVisible();
  await expect(page.getByText("This shop is closed", { exact: true })).toBeVisible();
  await expect(page.getByText("You can read its money and statements here. Nothing of it can be changed.")).toBeVisible();
  await expect(page.getByText("No payout account is saved for this shop.")).toBeVisible();
  await expect(page.getByRole("link", { name: /payout account/i })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /apply for a new shop/i })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Earlier shop, money");

  // One month's statement, its file, and the way back.
  const month = page.locator(`a[href^="/vendor/earlier-shop/${shop.sellerId}/statements/"]`).first();
  await month.click();
  await expect(page).toHaveURL(new RegExp(`/vendor/earlier-shop/${shop.sellerId}/statements/\\d{4}-\\d{2}$`));
  const file = page.locator('a[href*="/csv?"]');
  await expect(file).toHaveAttribute("href", new RegExp(`formerSellerId=${shop.sellerId}`));
  const csv = await page.request.get((await file.getAttribute("href"))!);
  expect(csv.status()).toBe(200);
  expect(csv.headers()["content-type"]).toContain("text/csv");
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Earlier shop, statement");
  await page.getByRole("link", { name: "Back to your earlier shop" }).click();
  await expect(page).toHaveURL(new RegExp(`/vendor/earlier-shop/${shop.sellerId}$`));
  await page.getByRole("link", { name: "Back to your application" }).click();
  await expect(page).toHaveURL(/\/sell$/);

  // The closed shop's own area no longer opens for this sign-in, and another seller's id opens nothing.
  await page.goto("/vendor/closed");
  await expect(page.getByRole("heading", { name: "Your shop is closed", level: 1 })).toHaveCount(0);
  const stranger = await closedShop();
  const other = await page.goto(`/vendor/earlier-shop/${stranger.sellerId}`);
  expect(other?.status()).toBe(404);
});

test("what stands in the way is said, and nothing is offered until it is settled", async ({ page, context }) => {
  const shop = await closedShop(4_000);
  await context.addCookies([{ name: "bb_test_vendor", value: `${shop.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
  await page.setViewportSize({ width: 320, height: 800 });

  await page.goto("/vendor/closed");
  const panel = page.getByRole("region", { name: "New shop" });
  await expect(panel.getByText("You cannot apply for a new shop yet", { exact: true })).toBeVisible();
  await expect(panel.getByText(/BeautyBOX still owes your closed shop RWF\s?4,000/)).toBeVisible();
  await expect(panel.getByRole("button", { name: "Apply for a new shop", exact: true })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Closed shop, new shop blocked");

  // Applications closed: said the same way.
  await applications(false);
  await page.reload();
  await expect(panel.getByText("Seller applications are closed for now.")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Apply for a new shop", exact: true })).toHaveCount(0);

  // The sign-up page sends a closed shop's owner to the closed shop's page.
  await page.goto("/sell");
  await expect(page.getByText("Your shop is closed", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Open your closed shop" }).click();
  await expect(page).toHaveURL(/\/vendor\/closed$/);
});

test("staff see the earlier shop on the application and the later shop on the closed one", async ({ page, context }) => {
  const shop = await closedShop();
  await context.addCookies([{ name: "bb_test_vendor", value: `${shop.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
  await page.goto("/vendor/closed");
  const panel = page.getByRole("region", { name: "New shop" });
  await panel.getByRole("button", { name: "Apply for a new shop", exact: true }).click();
  await panel.getByRole("button", { name: "Yes, apply for a new shop" }).click();
  await expect(page).toHaveURL(/\/sell$/);
  const rows = await memberships(shop.authUserId);
  const newSellerId = rows.find((row) => !row.superseded)!.seller_id;

  await context.clearCookies();
  await page.setExtraHTTPHeaders({ "x-test-staff": await staffHeader("ADMIN") });
  await page.goto(`/staff/vendors/${newSellerId}`);
  await expect(page.getByText("The owner had a shop on BeautyBOX before", { exact: true })).toBeVisible();
  await expect(page.getByText(/closed by the owner\. The owner applied again on/)).toBeVisible();
  await page.getByRole("link", { name: shop.name }).click();
  await expect(page).toHaveURL(new RegExp(`/staff/vendors/${shop.sellerId}$`));
  await expect(page.getByText("The owner has applied with a new shop", { exact: true })).toBeVisible();
  // Two-step verification is reset from the shop the owner signs in for now.
  await expect(page.getByRole("button", { name: /Reset two-step/i })).toHaveCount(0);
  await expectAccessible(page, "Staff, closed shop with a later one");
});

test("the owner of a shop BeautyBOX closed applies only after an administrator has agreed (DR-224)", async ({ page, context }) => {
  const shop = await closedShop(0, "Closed by BeautyBOX (Fraud): Synthetic test.");
  const asOwner = async () => {
    await page.setExtraHTTPHeaders({});
    await context.addCookies([{ name: "bb_test_vendor", value: `${shop.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
    await page.goto("/vendor/closed");
  };
  const asStaff = async (role: "ADMIN" | "OPERATIONS") => {
    await context.clearCookies();
    await page.setExtraHTTPHeaders({ "x-test-staff": await staffHeader(role) });
    await page.goto(`/staff/vendors/${shop.sellerId}`);
  };
  await page.setViewportSize({ width: 320, height: 800 });

  // The owner is told why nothing is offered, and whom to ask.
  await asOwner();
  const panel = page.getByRole("region", { name: "New shop" });
  await expect(panel.getByText("You cannot apply for a new shop yet", { exact: true })).toBeVisible();
  await expect(panel.getByText("BeautyBOX closed this shop. You can apply for a new shop only after BeautyBOX has agreed to it (Seller Agreement, section 11.4). Contact BeautyBOX support.")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Apply for a new shop", exact: true })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Closed by BeautyBOX, agreement missing");

  // Operations reads whether BeautyBOX has consented and cannot give the consent.
  await asStaff("OPERATIONS");
  const section = page.getByRole("region", { name: "New shop for the owner" });
  await expect(section.getByText("Not given", { exact: true })).toBeVisible();
  await expect(section.getByText("Your role cannot give or withdraw this consent.")).toBeVisible();
  await expect(section.getByRole("button")).toHaveCount(0);

  // An administrator agrees, with a reason.
  await asStaff("ADMIN");
  await expect(section.getByText("so the owner can apply for a new shop only after BeautyBOX has agreed to it (Seller Agreement 11.4).", { exact: false })).toBeVisible();
  await expect(section.getByText("BeautyBOX closed the shop.", { exact: true })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Staff, consent not given");
  await section.getByRole("button", { name: "Give consent" }).click();
  const agree = page.getByRole("dialog", { name: `Give the owner of ${shop.name} consent to apply for a new shop` });
  await expect(agree.getByText("If seller e-mail is switched off, nobody is e-mailed: tell the owner yourself.", { exact: false })).toBeVisible();
  await expectAccessible(page, "Staff, giving consent");
  await agree.getByLabel("Why BeautyBOX gives consent").fill("The owner settled the complaint.");
  await agree.getByRole("button", { name: "Give consent" }).click();
  await expect(section.getByText(/^Given \d{1,2} /)).toBeVisible();
  await expect(section.getByRole("button", { name: "Withdraw consent" })).toBeVisible();
  await expect(section.getByRole("button", { name: "Give consent" })).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  const [recorded] = await sql<{ allowed: boolean; status: string }>(
    "SELECT new_shop_allowed_at IS NOT NULL AS allowed, status::text AS status FROM commerce.sellers WHERE id = $1", [shop.sellerId],
  );
  expect(recorded).toEqual({ allowed: true, status: "CLOSED" });

  // Now the owner is offered the application, and applies.
  await asOwner();
  await panel.getByRole("button", { name: "Apply for a new shop", exact: true }).click();
  await panel.getByRole("button", { name: "Yes, apply for a new shop" }).click();
  await expect(page).toHaveURL(/\/sell$/);
  expect((await memberships(shop.authUserId)).map((row) => [row.superseded, row.status])).toEqual([[true, "CLOSED"], [false, "DRAFT"]]);

  // After that the agreement can no longer be changed.
  await asStaff("ADMIN");
  await expect(section.getByText("The owner has applied with a new shop, so this can no longer be changed.")).toBeVisible();
  await expect(section.getByRole("button")).toHaveCount(0);
});

test("a shop its owner closed has no agreement to give", async ({ page }) => {
  const shop = await closedShop();
  await page.setExtraHTTPHeaders({ "x-test-staff": await staffHeader("ADMIN") });
  await page.goto(`/staff/vendors/${shop.sellerId}`);
  await expect(page.getByRole("heading", { name: shop.name, level: 1 })).toBeVisible();
  await expect(page.getByRole("region", { name: "New shop for the owner" })).toHaveCount(0);
});

test("an owner who closed the shop under BeautyBOX's notice is told so, and staff are offered the consent", async ({ page, context }) => {
  const shop = await closedShop();
  await sql("UPDATE commerce.sellers SET close_notice_given_at = now() - interval '2 days' WHERE id = $1", [shop.sellerId]);
  await page.setViewportSize({ width: 320, height: 800 });
  await context.addCookies([{ name: "bb_test_vendor", value: `${shop.authUserId}:aal1`, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
  await page.goto("/vendor/closed");
  const panel = page.getByRole("region", { name: "New shop" });
  await expect(panel.getByText("BeautyBOX had given notice that it would close this shop when you closed it. You can apply for a new shop only after BeautyBOX has agreed to it (Seller Agreement, section 11.4). Contact BeautyBOX support.")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Apply for a new shop", exact: true })).toHaveCount(0);
  await expectNoHorizontalScroll(page);

  await context.clearCookies();
  await page.setExtraHTTPHeaders({ "x-test-staff": await staffHeader("ADMIN") });
  await page.goto(`/staff/vendors/${shop.sellerId}`);
  const section = page.getByRole("region", { name: "New shop for the owner" });
  await expect(section.getByText(/^The owner closed the shop while BeautyBOX's notice was in force\. Notice given \d{1,2} /)).toBeVisible();
  await expect(section.getByText("Not given", { exact: true })).toBeVisible();
  await expect(section.getByRole("button", { name: "Give consent" })).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Staff, closed by the owner under notice");
});
