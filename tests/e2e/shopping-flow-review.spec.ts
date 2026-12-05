import { expect, test } from "./fixtures";

test("an example delivery area is not presented as selected", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/products/pure-zen-cleanser");
  await expect(
    page
      .getByRole("heading", { name: /Delivery example: Kimihurura/ })
      .filter({ visible: true }),
  ).toBeVisible();
  const area = page
    .getByRole("button", { name: /^Kimihurura ·/ })
    .filter({ visible: true });
  await expect(area).toHaveAttribute("aria-pressed", "false");
  await area.click();
  await expect(area).toHaveAttribute("aria-pressed", "true");
  await expect(
    page
      .getByRole("heading", { name: /Kigali delivery: Kimihurura/ })
      .filter({ visible: true }),
  ).toBeVisible();
});

test("buy now preserves a successful addition when checkout fails", async ({
  page,
}) => {
  await page.goto("/products/pure-zen-cleanser");
  await page.route("**/api/v1/checkouts", async (route) => {
    if (route.request().method() === "POST") await route.abort();
    else await route.continue();
  });
  await page
    .getByRole("button", { name: /^Buy now with MoMo/ })
    .filter({ visible: true })
    .click();
  await expect(
    page
      .getByText(/Your item was added, but checkout couldn’t open/)
      .filter({ visible: true }),
  ).toBeVisible();
  await page
    .getByRole("link", { name: "Review cart and continue" })
    .filter({ visible: true })
    .click();
  await expect(page).toHaveURL(/\/cart$/);
  await expect(
    page
      .getByRole("heading", { name: /Your cart \(1\)/ })
      .filter({ visible: true }),
  ).toBeVisible();
});

test("cart panel offers recovery when cart loading fails", async ({ page }) => {
  await page.route("**/api/v1/cart", (route) => route.abort());
  await page.goto("/");
  await page
    .getByRole("button", { name: /^Cart/ })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByText("We couldn’t load your cart").filter({ visible: true }),
  ).toBeVisible();
  await page.unroute("**/api/v1/cart");
  await page
    .getByRole("button", { name: "Try again" })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByText("Your cart is empty").filter({ visible: true }),
  ).toBeVisible();
});

test("homepage shade chooser returns keyboard focus on Escape", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#mk-shelf");
  const choose = page
    .locator("#mk-shelf")
    .getByRole("button", { name: "Choose shade: Lip Hue" })
    .filter({ visible: true });
  await choose.focus();
  await page.keyboard.press("Enter");
  const shades = page
    .getByRole("group", { name: "Shades of Lip Hue" })
    .filter({ visible: true });
  await expect(
    shades.locator('[aria-pressed="true"]').filter({ visible: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(shades).toHaveCount(0);
  await expect(choose).toBeFocused();
});

test("the shopping fixture is unavailable from the production build", async ({
  page,
}) => {
  await page.goto("/dev/shopping-flow?data=worst");
  await expect(
    page
      .getByRole("heading", { name: "Page not found" })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Demo data / Worst case" })
      .filter({ visible: true }),
  ).toHaveCount(0);
});
