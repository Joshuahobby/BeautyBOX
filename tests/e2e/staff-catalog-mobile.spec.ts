import { randomUUID } from "node:crypto";
import { test, expect } from "./fixtures";
import { adminHeader, expectNoHorizontalScroll } from "./helpers";

test("mobile catalog bulk selection and action respond", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  await page.goto("/staff/catalog");
  const action = page
    .getByLabel("Action", { exact: true })
    .filter({ visible: true });
  await action.selectOption("PUBLISH");
  await expect(
    page
      .getByRole("button", { name: "Publish selected" })
      .filter({ visible: true }),
  ).toBeVisible();
  const item = page
    .getByRole("checkbox", { name: /^Select (?!all)/ })
    .filter({ visible: true })
    .first();
  await item.check();
  await expect(
    page
      .getByText(/^1 of \d+ selected on this page$/)
      .filter({ visible: true }),
  ).toBeVisible();
  await page
    .getByRole("checkbox", { name: "Select all products on this page" })
    .filter({ visible: true })
    .check();
  const onPage = await page
    .getByRole("checkbox", { name: /^Select (?!all)/ })
    .filter({ visible: true })
    .count();
  await expect(
    page
      .getByText(`${onPage} of ${onPage} selected on this page`)
      .filter({ visible: true }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);
});

test("catalog search, bulk archive by name, and return to draft", async ({
  page,
  context,
}) => {
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  const suffix = randomUUID().slice(0, 8);
  const title = `Catalog Flow Balm ${suffix}`;

  // A product of this test's own, so the shared seed data is left as it was.
  await page.goto("/staff/catalog/new");
  await page.getByLabel("Product name", { exact: true }).fill(title);
  await page
    .getByLabel("Brand", { exact: true })
    .fill("Synthetic test fixture");
  await page.getByLabel("SKU", { exact: true }).fill(`CF-${suffix}`);
  await page.getByLabel("Price (RWF)", { exact: true }).fill("4500");
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page).toHaveURL(/\/staff\/catalog\/[0-9a-f-]{36}$/);
  await expect(
    page.getByText("All changes saved").filter({ visible: true }),
  ).toBeVisible();

  // Search by SKU in lower case, from the Draft tab.
  await page.goto("/staff/catalog?state=DRAFT");
  await page
    .getByLabel("Name, brand or SKU")
    .filter({ visible: true })
    .fill(`cf-${suffix}`);
  await page
    .getByRole("button", { name: "Search", exact: true })
    .filter({ visible: true })
    .click();
  await expect(page).toHaveURL(new RegExp(`q=cf-${suffix}`));
  await expect(
    page.getByText("1 product matches your search").filter({ visible: true }),
  ).toBeVisible();
  const row = page
    .getByRole("row")
    .filter({ hasText: title })
    .filter({ visible: true });
  await expect(row).toContainText("RWF 4,500");
  await expect(row).toContainText("No counted stock at the shop");

  await row.getByRole("checkbox", { name: `Select ${title}` }).check();
  await page
    .getByLabel("Action", { exact: true })
    .filter({ visible: true })
    .selectOption("ARCHIVE");
  await page
    .getByLabel("Reason (recorded in the audit trail)")
    .filter({ visible: true })
    .fill("Test product withdrawn");
  await page
    .getByRole("button", { name: "Archive selected" })
    .filter({ visible: true })
    .click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "1 product archived." })
      .filter({ visible: true }),
  ).toBeVisible();
  // The list refreshes: the product has left the Draft tab.
  await expect(
    page.getByText("No products match your search.").filter({ visible: true }),
  ).toBeVisible();

  await page
    .getByRole("link", { name: /^Archived/ })
    .filter({ visible: true })
    .click();
  await page
    .getByRole("link", { name: title })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByText("Archived: not in the shop.").filter({ visible: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Product name", { exact: true })).toBeDisabled();
  await page.getByLabel("Reason", { exact: true }).fill("Selling it again");
  await page
    .getByRole("button", { name: "Return to draft" })
    .filter({ visible: true })
    .click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Returned to draft." })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Product name", { exact: true })).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "Publish", exact: true }),
  ).toBeDisabled();
});
