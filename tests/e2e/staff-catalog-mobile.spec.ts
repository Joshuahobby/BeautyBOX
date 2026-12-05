import { test, expect } from "./fixtures";
import { adminHeader, expectNoHorizontalScroll } from "./helpers";

test("mobile catalog bulk selection and action respond", async ({ page, context }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  await page.goto("/staff/catalog");
  const action = page.getByLabel("Action", { exact: true }).filter({ visible: true });
  await action.selectOption("PUBLISH");
  await expect(page.getByRole("button", { name: "Publish selected" }).filter({ visible: true })).toBeVisible();
  const item = page.getByRole("checkbox", { name: /^Select / }).filter({ visible: true }).first();
  await item.check();
  await expect(page.getByText(/^1 of \d+ selected on this page$/).filter({ visible: true })).toBeVisible();
  await expectNoHorizontalScroll(page);
});
