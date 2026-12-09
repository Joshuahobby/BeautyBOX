import AxeBuilder from "@axe-core/playwright";
import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures";
import { adminHeader, expectNoHorizontalScroll } from "./helpers";

for (const width of [390, 1440]) {
  test(`product editor fits and supports editing at ${width}px`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 900 });
    await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
    await page.goto("/staff/catalog/new");
    await expect(page.getByRole("heading", { name: "Product information" }).filter({ visible: true })).toBeVisible();
    await page.getByLabel("Product name", { exact: true }).filter({ visible: true }).fill("Test face cream");
    await expect(page.getByLabel("Web address (slug)").filter({ visible: true })).toHaveValue("test-face-cream");
    await page.getByRole("button", { name: "Add variant" }).filter({ visible: true }).click();
    await expect(page.getByLabel("SKU", { exact: true }).filter({ visible: true })).toHaveCount(2);
    await page.getByRole("link", { name: "Variants 2" }).filter({ visible: true }).click();
    await expect(page).toHaveURL(/#product-variants$/);
    await expect(page.getByRole("heading", { name: "Variants", exact: true }).filter({ visible: true })).toBeVisible();
    await expectNoHorizontalScroll(page);
    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(results.violations.map((violation) => violation.id)).toEqual([]);
    await page.screenshot({ path: `test-results/product-editor-${width}.png`, fullPage: true });
  });
}

test("category and subcategory selection persists and resets when the category changes", async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  const suffix = randomUUID().slice(0, 8);
  const child = `Test subcategory ${suffix}`;
  await page.goto("/staff/catalog/categories");
  const create = page.locator("form").filter({ has: page.getByRole("heading", { name: "New category" }) }).filter({ visible: true });
  const parents = create.getByLabel("Parent category");
  const root = await parents.locator("option").nth(1).getAttribute("value");
  expect(root).toBeTruthy();
  await create.getByLabel("Name", { exact: true }).fill(child);
  await parents.selectOption(root!);
  await create.getByLabel("Visibility").selectOption("true");
  await create.getByRole("button", { name: "Create category" }).click();
  await expect(page.getByText("Category created.").filter({ visible: true })).toBeVisible();
  await page.goto("/staff/catalog/new");
  const category = page.getByLabel("Category", { exact: true }).filter({ visible: true });
  const subcategory = page.getByLabel("Subcategory (optional)").filter({ visible: true });
  await category.selectOption(root!);
  await subcategory.selectOption({ label: child });
  const selected = await subcategory.inputValue();
  await page.getByLabel("Product name", { exact: true }).filter({ visible: true }).fill(`Category fixture ${suffix}`);
  await page.getByLabel("Brand", { exact: true }).filter({ visible: true }).fill("Fixture brand");
  await page.getByLabel("SKU", { exact: true }).filter({ visible: true }).fill(`CAT-${suffix}`);
  await page.getByLabel("Price (RWF)").filter({ visible: true }).fill("2500");
  await page.getByRole("button", { name: "Save draft", exact: true }).filter({ visible: true }).click();
  await expect(page).toHaveURL(/\/staff\/catalog\/[0-9a-f-]{36}$/);
  await expect(category).toHaveValue(root!);
  await expect(subcategory).toHaveValue(selected);
  const other = await category.locator("option").evaluateAll((options, rootId) => options.find((option) => (option as HTMLOptionElement).value !== rootId)?.getAttribute("value"), root!);
  expect(other).toBeTruthy();
  await category.selectOption(other!);
  await expect(subcategory).toHaveValue("");
  await category.selectOption(root!);
  await expect(subcategory).toHaveValue("");
});
