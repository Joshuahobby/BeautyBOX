import { test, expect } from "./fixtures";
import { adminHeader, expectNoHorizontalScroll } from "./helpers";

for (const width of [320, 390]) {
  test(`staff overview and navigation work at ${width}px`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 844 });
    await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
    await page.goto("/staff");
    const menu = page.locator("nav[aria-label='Staff'] details");
    const summary = menu.locator("summary");
    await expect(summary).toBeVisible();
    await summary.focus();
    await page.keyboard.press("Enter");
    await expect(menu).toHaveAttribute("open", "");
    const orders = menu.getByRole("link", { name: "Orders", exact: true }).filter({ visible: true });
    await expect(orders).toBeVisible();
    await expectNoHorizontalScroll(page);
    await orders.click();
    await expect(page).toHaveURL(/\/staff\/orders$/);
    await expect(menu).not.toHaveAttribute("open", "");
    await page.goto("/staff");
    await page.getByRole("link", { name: /^Paid, to prepare: \d+$/ }).filter({ visible: true }).click();
    await expect(page).toHaveURL(/\/staff\/orders\?state=PAID$/);
    await expectNoHorizontalScroll(page);
  });
}
