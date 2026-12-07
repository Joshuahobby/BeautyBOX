import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { test, expect } from "./fixtures";
import { adminHeader, expectNoHorizontalScroll } from "./helpers";

test("staff can create, edit, hide and restore a category on a phone", async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  const suffix = randomUUID().slice(0, 8);
  const title = `Test tools ${suffix}`;
  const slug = `test-tools-${suffix}`;
  await page.goto("/staff/catalog");
  await page.getByRole("link", { name: "Manage categories" }).filter({ visible: true }).click();
  const create = page.locator("form").filter({ has: page.getByRole("heading", { name: "New category" }) }).filter({ visible: true });
  await create.getByLabel("Name", { exact: true }).fill(title);
  await create.getByLabel("Web address").fill(slug);
  await create.getByLabel("Visibility").selectOption("true");
  await create.getByRole("button", { name: "Create category" }).click();
  await expect(page.getByText("Category created.").filter({ visible: true })).toBeVisible();
  const details = page.locator("details").filter({ has: page.locator("summary", { hasText: title }) }).filter({ visible: true });
  await details.locator("summary").click();
  await details.getByLabel("Name", { exact: true }).fill(`${title} edited`);
  await details.getByLabel("Visibility").selectOption("false");
  await details.getByRole("button", { name: "Save category" }).click();
  const hidden = page.locator("details").filter({ has: page.locator("summary", { hasText: `${title} edited · Hidden` }) }).filter({ visible: true });
  await expect(hidden).toBeVisible();
  await hidden.locator("summary").click();
  await hidden.getByLabel("Visibility").selectOption("true");
  await hidden.getByRole("button", { name: "Save category" }).click();
  await expect(page.locator("summary").filter({ hasText: `${title} edited · Visible` }).filter({ visible: true })).toBeVisible();
  await expectNoHorizontalScroll(page);
  const accessibility = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(accessibility.violations.map((violation) => violation.id)).toEqual([]);
});

test("staff cannot hide a category containing products", async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  await page.goto("/staff/catalog/categories");
  const category = page.locator("details").filter({ has: page.locator("summary", { hasText: /Visible · [1-9][0-9]* products/ }) }).filter({ visible: true }).first();
  await category.locator("summary").click();
  await category.getByLabel("Visibility").selectOption("false");
  await category.getByRole("button", { name: "Save category" }).click();
  await expect(category.getByRole("alert").filter({ visible: true })).toContainText("Move this category's products");
  await expect(category.getByLabel("Visibility")).toHaveValue("false");
  await expect(category.getByRole("link", { name: "View products" })).toBeVisible();
});

test("stock can be searched by product and links to its editor", async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  await page.goto("/staff/stock");
  const firstProduct = page.locator("tbody tr").filter({ visible: true }).first().getByRole("link").first();
  const title = (await firstProduct.textContent())!.trim();
  await page.getByLabel("Product name or SKU").filter({ visible: true }).fill(title);
  await page.getByRole("button", { name: "Filter" }).filter({ visible: true }).click();
  const result = page.locator("tbody tr").filter({ visible: true }).first();
  await expect(result).toContainText(title);
  await result.getByRole("link", { name: title }).click();
  await expect(page).toHaveURL(/\/staff\/catalog\/[0-9a-f-]{36}$/);
});
