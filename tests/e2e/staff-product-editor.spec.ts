import AxeBuilder from "@axe-core/playwright";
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
