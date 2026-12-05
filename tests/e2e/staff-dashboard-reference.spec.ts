import path from "node:path";
import { test, expect } from "./fixtures";
import { adminHeader, expectNoHorizontalScroll } from "./helpers";
import { staffMember } from "./readiness-support";

// Staff overview: role-aware sections and a layout that fits narrow phones.

const SCREENSHOT_DIR = path.join(import.meta.dirname, "..", "..", "docs", "design-explorations", "staff-dashboard", "screenshots");

test("admin overview fits every width and comparison screenshots are saved", async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ "x-test-staff": await adminHeader() });
  await page.goto("/staff");
  await expect(page.getByRole("heading", { name: "The shelf" })).toBeVisible();
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoHorizontalScroll(page);
    if (width !== 320) await page.screenshot({ path: path.join(SCREENSHOT_DIR, `overview-${width}.png`), fullPage: true });
  }
});

for (const width of [320, 390]) {
  test(`staff dashboard respects support access at ${width}px`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 844 });
    await context.setExtraHTTPHeaders({ "x-test-staff": await staffMember("SUPPORT") });
    await page.goto("/staff");
    await expect(page.getByRole("heading", { name: "Overview", exact: true }).filter({ visible: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "The counter" })).toBeVisible();
    const actions = page.getByRole("region", { name: "Quick actions" }).filter({ visible: true });
    await expect(actions.getByRole("link", { name: "View orders" })).toBeVisible();
    await expect(actions.getByRole("link", { name: "Add product" })).toHaveCount(0);
    await expect(actions.getByRole("link", { name: "Payments & refunds" })).toHaveCount(0);
    // Finance figures and stock are not shown to support.
    await expect(page.getByText("Sales, before refunds")).toHaveCount(0);
    await expect(page.getByText("Average order value")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "The shelf" })).toHaveCount(0);
    await expect(page.getByText("Paid orders", { exact: true })).toBeVisible();
    await expectNoHorizontalScroll(page);
  });
}

test("finance sees sales but not the shelf", async ({ page, context }) => {
  await context.setExtraHTTPHeaders({ "x-test-staff": await staffMember("FINANCE") });
  await page.goto("/staff");
  await expect(page.getByText("Sales, before refunds")).toBeVisible();
  await expect(page.getByRole("heading", { name: "The shelf" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Offers and bundles" })).toHaveCount(0);
});

for (const width of [390, 1440]) {
  test(`operations sees the shelf and can switch period and filter at ${width}px`, async ({ page, context }) => {
    await page.setViewportSize({ width, height: 900 });
    await context.setExtraHTTPHeaders({ "x-test-staff": await staffMember("OPERATIONS") });
    await page.goto("/staff");
    await expect(page.getByRole("heading", { name: "The shelf" })).toBeVisible();
    await expect(page.getByText("Sales, before refunds")).toHaveCount(0);

    const period = page.getByRole("navigation", { name: "Period" });
    await expect(period.getByRole("link", { name: "Last 7 days" })).toHaveAttribute("aria-current", "page");
    await period.getByRole("link", { name: "Today" }).click();
    await expect(page).toHaveURL(/\/staff\?period=today$/);
    await expect(period.getByRole("link", { name: "Today" })).toHaveAttribute("aria-current", "page");

    const filter = page.getByRole("navigation", { name: "Shelf filter" });
    await filter.getByRole("link", { name: /^2 or fewer/ }).click();
    await expect(page).toHaveURL(/\/staff\?period=today&shelf=low$/);
    await expect(filter.getByRole("link", { name: /^2 or fewer/ })).toHaveAttribute("aria-current", "page");
    await expectNoHorizontalScroll(page);
  });
}
