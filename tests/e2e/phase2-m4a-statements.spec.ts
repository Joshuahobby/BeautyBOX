import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { expect, test, type Page } from "./fixtures";
import { adminHeader, appOrigin, axeViolations, expectNoHorizontalScroll } from "./helpers";

// Phase 2 M4a Task 4: a shop's monthly statement on screen and on paper, and the staff download.
// Synthetic data on the local TEST database only, signed in through the TEST-only cookie.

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

/** The Kigali month (UTC+2) `monthsAgo` before now, as "2026-12" and as "December 2026". */
function kigaliMonth(monthsAgo = 0) {
  const now = new Date(Date.now() + 2 * 3_600_000);
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, 1));
  return {
    key: first.toISOString().slice(0, 7),
    label: new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(first),
  };
}

const LONG_NOTE = `Synthetic correction ${"x".repeat(80)}`;

/** An approved synthetic shop with one entry two months ago and two in the running month. */
async function shopWithEntries() {
  const authUserId = randomUUID();
  const tag = authUserId.slice(0, 8);
  const slug = `statement-shop-${tag}`;
  const shopName = `Synthetic statement shop ${tag}`;
  const [seller] = await sql<{ id: string }>(
    "INSERT INTO commerce.sellers (name, is_active, type, status, slug) VALUES ($1, true, 'THIRD_PARTY', 'APPROVED', $2) RETURNING id",
    [shopName, slug],
  );
  await sql(
    "INSERT INTO commerce.seller_memberships (seller_id, auth_user_id, email, display_name) VALUES ($1, $2, $3, 'Synthetic Seller')",
    [seller!.id, authUserId, `seller-statement-${tag}@example.test`],
  );
  const earlier = new Date(`${kigaliMonth(2).key}-15T10:00:00Z`);
  for (const [amount, at, note] of [
    [12_000, earlier, "Synthetic opening credit"],
    [3_000, new Date(), LONG_NOTE],
    [-500, new Date(), null],
  ] as const) {
    await sql(
      `INSERT INTO commerce.vendor_ledger_entries (seller_id, type, amount_rwf, available_at, dedupe_key, created_at, note)
       VALUES ($1, 'MANUAL_ADJUSTMENT', $2, $3, $4, $3, $5)`,
      [seller!.id, amount, at, `adjustment:${randomUUID()}`, note],
    );
  }
  return { sellerId: seller!.id, slug, shopName, session: `${authUserId}:aal1` };
}

/** A synthetic staff member of one role, as the TEST-only staff header names them. */
async function staffHeader(role: "OPERATIONS") {
  const authUserId = randomUUID();
  await sql("INSERT INTO commerce.staff_members (auth_user_id, email, display_name, role) VALUES ($1, $2, $3, $4)", [
    authUserId, `statement-staff-${authUserId}@example.test`, "Synthetic Staff", role,
  ]);
  return `${authUserId}:aal2`;
}

const text = (page: Page, value: string) => page.getByText(value, { exact: true }).filter({ visible: true });
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true }).filter({ visible: true });
const printButton = (page: Page) => page.getByRole("button", { name: "Print or save as PDF" }).filter({ visible: true });
const download = (page: Page) => page.getByRole("link", { name: "Download spreadsheet (CSV)" }).filter({ visible: true });

async function expectAccessible(page: Page, where: string) {
  const serious = (await axeViolations(page)).filter((v) => v.impact === "critical" || v.impact === "serious");
  expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), where).toEqual([]);
}

async function expectTall(target: ReturnType<typeof download>, what: string) {
  expect((await target.boundingBox())!.height, what).toBeGreaterThanOrEqual(44);
}

test("a shop reads, prints and downloads a monthly statement at 320 and 1440 px", async ({ page, context }) => {
  const shop = await shopWithEntries();
  await context.addCookies([{ name: "bb_test_vendor", value: shop.session, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
  const current = kigaliMonth();

  for (const width of [320, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/vendor/money");
    await expect(heading(page, "Monthly statements")).toBeVisible();
    // Three months from the first entry to the running one, the quiet one included.
    for (const month of [current, kigaliMonth(1), kigaliMonth(2)]) {
      await expectTall(page.getByRole("link", { name: month.label, exact: true }).filter({ visible: true }), month.label);
    }
    await expect(text(page, "So far this month")).toHaveCount(1);
    await expectNoHorizontalScroll(page);
    await expectAccessible(page, `Money at ${width}px`);

    await page.getByRole("link", { name: current.label, exact: true }).filter({ visible: true }).click();
    await expect(page).toHaveURL(`/vendor/statements/${current.key}`);
    await expect(heading(page, `Statement for ${current.label}`)).toBeVisible();
    // A saved PDF is named after the title.
    await expect(page).toHaveTitle(new RegExp(`^Statement for ${current.label}`));
    await expect(text(page, "Returns (after BeautyBOX fee)")).toBeVisible();
    // The file asked for is this shop's, even if another account has signed in since.
    await expect(download(page)).toHaveAttribute("href", `/api/v1/vendor/statements/${current.key}/csv?expectedSellerId=${shop.sellerId}`);
    await expect(text(page, shop.shopName)).toBeVisible();
    await expect(text(page, "So far this month")).toBeVisible();
    await expect(text(page, "This is a record of your BeautyBOX sales and payouts. It is not a tax invoice.")).toBeVisible();
    await expect(text(page, "RWF 14,500")).toBeVisible();
    await expect(text(page, `Note from BeautyBOX: ${LONG_NOTE}`)).toBeVisible();
    await expectTall(printButton(page), "print button");
    await expectTall(download(page), "download link");
    await expectNoHorizontalScroll(page);
    await expectAccessible(page, `Statement at ${width}px`);

    // Paper: the statement alone, without the workspace frame or the screen's controls.
    await page.emulateMedia({ media: "print" });
    await expect(heading(page, `Statement for ${current.label}`)).toBeVisible();
    await expect(text(page, "RWF 14,500")).toBeVisible();
    await expect(page.getByText("Seller workspace", { exact: true }).filter({ visible: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Back to Money" }).filter({ visible: true })).toHaveCount(0);
    await expect(printButton(page)).toHaveCount(0);
    await expect(download(page)).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await expectAccessible(page, `Printed statement at ${width}px`);
    await page.emulateMedia({ media: "screen" });
  }

  // The button asks the browser to print (stubbed: no dialog opens in the test).
  await page.evaluate(() => {
    window.print = () => document.body.setAttribute("data-printed", "yes");
  });
  await printButton(page).click();
  await expect(page.locator("body")).toHaveAttribute("data-printed", "yes");

  const [file] = await Promise.all([page.waitForEvent("download"), download(page).click()]);
  expect(file.suggestedFilename()).toBe(`beautybox-statement-${shop.slug}-${current.key}.csv`);

  // A month before the shop's first entry is a missing page.
  const before = await page.goto(`/vendor/statements/${kigaliMonth(3).key}`);
  expect(before!.status()).toBe(404);

  // Staff with payouts.read choose a month and get the same file.
  await context.clearCookies();
  await page.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  for (const width of [320, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/staff/vendors/${shop.sellerId}`);
    await expect(heading(page, "Monthly statements")).toBeVisible();
    const month = page.getByRole("combobox", { name: "Month", exact: true }).filter({ visible: true });
    await month.selectOption(kigaliMonth(2).key);
    await expect(download(page)).toHaveAttribute("href", `/api/v1/staff/vendors/${shop.sellerId}/statements/${kigaliMonth(2).key}/csv`);
    await expectTall(download(page), "staff download link");
    await expectNoHorizontalScroll(page);
    await expectAccessible(page, `Staff seller page at ${width}px`);
  }
  // page.request does not carry the page's extra headers, so the test identity is given again.
  const csv = await page.request.get(`/api/v1/staff/vendors/${shop.sellerId}/statements/${kigaliMonth(2).key}/csv`, {
    headers: { "x-test-staff": await adminHeader() },
  });
  expect(csv.status()).toBe(200);
  expect(await csv.text()).toContain("Closing balance,12000");

  // Operations reads the shop but not its money: no statement section.
  await page.setExtraHTTPHeaders({ "x-test-staff": await staffHeader("OPERATIONS") });
  await page.goto(`/staff/vendors/${shop.sellerId}`);
  await expect(heading(page, shop.shopName)).toBeVisible();
  await expect(heading(page, "Decisions")).toBeVisible();
  await expect(heading(page, "Monthly statements")).toHaveCount(0);
  await expect(download(page)).toHaveCount(0);
});

test("refreshing Money shows what came, and says which part did not", async ({ page, context }) => {
  const shop = await shopWithEntries();
  await context.addCookies([{ name: "bb_test_vendor", value: shop.session, url: appOrigin(), httpOnly: true, sameSite: "Lax" }]);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/vendor/money");
  const total = page.getByText("RWF 14,500", { exact: true }).filter({ visible: true });
  await expect(total.first()).toBeVisible();
  await sql(
    `INSERT INTO commerce.vendor_ledger_entries (seller_id, type, amount_rwf, available_at, dedupe_key, created_at)
     VALUES ($1, 'MANUAL_ADJUSTMENT', 1000, now(), $2, now())`,
    [shop.sellerId, `adjustment:${randomUUID()}`],
  );
  const failWith = (url: string) => page.route(url, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ code: "INTERNAL_ERROR", message: "Synthetic failure", fieldErrors: [], requestId: "test" }) }));
  const statements = page.getByRole("region", { name: "Monthly statements" });
  const alerts = page.locator("main").getByRole("alert").filter({ visible: true });
  const refresh = page.getByRole("button", { name: "Refresh", exact: true }).filter({ visible: true });

  // The list of statements fails: the new balance is there, and the message is where the list is.
  await failWith("**/api/v1/vendor/statements?*");
  await refresh.click();
  await expect(statements.getByRole("alert")).toContainText("We could not refresh your statements.");
  await expect(alerts).toHaveCount(1);
  await expect(text(page, "RWF 15,500").first()).toBeVisible();
  await expect(statements.getByRole("link")).toHaveCount(3);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page, "Money, statements not refreshed");
  await page.unroute("**/api/v1/vendor/statements?*");

  // The balance fails: the message is at the top, and the old balance keeps its time.
  await failWith("**/api/v1/vendor/money?*");
  await refresh.click();
  await expect(statements.getByRole("alert")).toHaveCount(0);
  await expect(alerts).toHaveCount(1);
  await expect(text(page, "RWF 15,500").first()).toBeVisible();
  await page.unroute("**/api/v1/vendor/money?*");
  await refresh.click();
  await expect(alerts).toHaveCount(0);
});
