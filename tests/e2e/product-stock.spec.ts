import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./fixtures";
import { adminHeader, expectNoHorizontalScroll } from "./helpers";

test("staff can receive and adjust counted stock on a product, including an uncertain receipt", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  const suffix = randomUUID().slice(0, 8);
  await page.goto("/staff/catalog/new");
  await page
    .getByLabel("Product name", { exact: true })
    .filter({ visible: true })
    .fill(`Stock fixture ${suffix}`);
  await page
    .getByLabel("Brand", { exact: true })
    .filter({ visible: true })
    .fill("Fixture brand");
  await page
    .getByLabel("SKU", { exact: true })
    .filter({ visible: true })
    .fill(`STOCK-${suffix}`);
  await page.getByLabel("Price (RWF)").filter({ visible: true }).fill("2500");
  await page
    .getByText("I reviewed this content against the actual packaging.")
    .filter({ visible: true })
    .click();
  await page
    .getByRole("button", { name: "Save draft", exact: true })
    .filter({ visible: true })
    .click();
  await expect(page).toHaveURL(/\/staff\/catalog\/[0-9a-f-]{36}$/);
  await page
    .getByText("Receive stock", { exact: true })
    .filter({ visible: true })
    .click();
  await page.getByLabel("Counted quantity").filter({ visible: true }).fill("8");
  await page
    .getByLabel("Batch or lot reference")
    .filter({ visible: true })
    .fill(`LOT-${suffix}`);
  await page
    .getByLabel("Count reference or reason")
    .filter({ visible: true })
    .fill("Count sheet 1");
  await page
    .getByRole("button", { name: "Review receipt" })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByText(/Receive 8 units/).filter({ visible: true }),
  ).toBeVisible();
  let first = true;
  await page.route(
    "**/api/v1/staff/inventory/import-previews/*/apply",
    async (route) => {
      if (first) {
        first = false;
        await route.fetch();
        await route.abort("failed");
      } else await route.continue();
    },
  );
  await page
    .getByRole("button", { name: "Confirm receipt" })
    .filter({ visible: true })
    .click();
  await expect(
    page
      .getByRole("button", { name: "Check receipt outcome" })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save draft" }).filter({ visible: true }),
  ).toBeDisabled();
  await page
    .getByRole("link", { name: "Back to catalog" })
    .filter({ visible: true })
    .click();
  await expect(
    page
      .getByText("Check the stock outcome before leaving this page.")
      .filter({ visible: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Check receipt outcome" })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByText("Stock received and recorded.").filter({ visible: true }),
  ).toBeVisible();
  const lot = page
    .locator("li")
    .filter({ hasText: `Lot LOT-${suffix}` })
    .filter({ visible: true });
  await expect(lot).toContainText("On hand 8");
  await expect(
    page
      .getByText(
        "Count stock held at the shop (Staff → Stock) before publishing.",
      )
      .filter({ visible: true }),
  ).toHaveCount(0);
  await lot.getByText(`Adjust lot LOT-${suffix}`).click();
  await lot.getByLabel("Change in units").fill("-2");
  await lot.getByLabel("Adjustment reason").fill("Damaged packaging");
  await lot.getByLabel("Adjustment reference").fill(`COUNT-${suffix}`);
  let firstAdjustment = true;
  await page.route("**/api/v1/staff/inventory/adjustments", async (route) => {
    if (firstAdjustment) {
      firstAdjustment = false;
      await route.fetch();
      await route.abort("failed");
    } else await route.continue();
  });
  await lot.getByRole("button", { name: "Confirm adjustment" }).click();
  await expect(
    lot.getByRole("button", { name: "Check adjustment outcome" }),
  ).toBeVisible();
  await lot.getByRole("button", { name: "Check adjustment outcome" }).click();
  await expect(lot).toContainText("On hand 6");
  await expect(
    page.getByText("Available to sell: 6").filter({ visible: true }).first(),
  ).toBeVisible();
  await page.getByLabel("Counted quantity").filter({ visible: true }).fill("3");
  await page.getByLabel("Batch or lot reference").filter({ visible: true }).fill(`CON-${suffix}`);
  await page.getByLabel("Stock ownership").filter({ visible: true }).selectOption("CONSIGNED");
  await page.getByLabel("Supplier", { exact: true }).filter({ visible: true }).selectOption({ label: "Demo supplier A (synthetic)" });
  await page.getByLabel("Agreement reference").filter({ visible: true }).fill(`AGREEMENT-${suffix}`);
  await page.getByLabel("Expiry date").filter({ visible: true }).fill("2099-12-31");
  await page.getByLabel("Unit cost (RWF)").filter({ visible: true }).fill("1200");
  await page.getByLabel("Count reference or reason").filter({ visible: true }).fill("Second count sheet");
  await page.getByRole("button", { name: "Review receipt" }).filter({ visible: true }).click();
  await expect(page.getByText(/Receive 3 units/).filter({ visible: true })).toBeVisible();
  await page.getByRole("button", { name: "Confirm receipt" }).filter({ visible: true }).click();
  const consignedLot = page.locator("li").filter({ hasText: `Lot CON-${suffix}` }).filter({ visible: true });
  await expect(consignedLot).toContainText("On hand 3");
  await expect(consignedLot).toContainText("Consigned");
  await expect(page.getByText("Available to sell: 9").filter({ visible: true }).first()).toBeVisible();
  await expectNoHorizontalScroll(page);
  const accessibility = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(accessibility.violations.map((violation) => violation.id)).toEqual([]);
  await page.screenshot({
    path: "test-results/product-stock-390.png",
    fullPage: true,
  });
});
