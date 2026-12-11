import { expect, test } from "./fixtures";

test("product details can be opened and closed", async ({ page }) => {
  await page.goto("/products/pure-zen-cleanser");
  const details = page
    .getByRole("button", { name: "Product details & what you’ll receive" })
    .filter({ visible: true });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(
    page
      .getByText(/Design reference product used to demonstrate/)
      .filter({ visible: true }),
  ).toBeVisible();
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "false");
});

test("delivery prompts for a location and marks a selected area", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/products/pure-zen-cleanser");
  await expect(
    page
      .getByRole("heading", { name: "More to explore" })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("heading", { name: "Delivery in Kigali" })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("button", { name: "Choose your location" })
      .filter({ visible: true }),
  ).toBeVisible();
  await page
    .getByText("See example area fees", { exact: true })
    .filter({ visible: true })
    .click();
  const area = page
    .getByRole("button", { name: /^Kimihurura ·/ })
    .filter({ visible: true });
  await expect(area).toHaveAttribute("aria-pressed", "false");
  await area.click();
  await expect(area).toHaveAttribute("aria-pressed", "true");
  await expect(area.locator("svg")).toBeVisible();
  await expect(
    page
      .getByRole("heading", { name: /Kigali delivery: Kimihurura/ })
      .filter({ visible: true }),
  ).toBeVisible();
});

test("mobile price precedes the image and quick purchase returns focus to the right control", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/products/lip-hue");
  const price = page
    .locator("main")
    .getByText(/RWF/)
    .filter({ visible: true })
    .first();
  const photo = page.locator("main img").filter({ visible: true }).first();
  expect((await price.boundingBox())!.y).toBeLessThan(
    (await photo.boundingBox())!.y,
  );
  await page
    .getByRole("heading", { name: "More to explore" })
    .filter({ visible: true })
    .scrollIntoViewIfNeeded();
  const quick = page
    .getByRole("region", { name: "Quick purchase bar" })
    .filter({ visible: true });
  await quick.getByRole("button", { name: "Select option" }).click();
  await expect(
    page
      .getByRole("button", { name: "Choose your shade" })
      .filter({ visible: true }),
  ).toBeFocused();
  // Earlier specs buy seeded shades from the shared e2e database, so pick
  // whichever shade is still in stock instead of a fixed one.
  await page
    .locator('main button[aria-label^="Select shade"]:not([disabled])')
    .filter({ visible: true })
    .first()
    .click();
  await page
    .getByRole("heading", { name: "More to explore" })
    .filter({ visible: true })
    .scrollIntoViewIfNeeded();
  await quick.getByRole("button", { name: "Buy options" }).click();
  await expect(
    page
      .locator("#pdp-buy-box")
      .getByRole("button", { name: "Add to cart" })
      .filter({ visible: true }),
  ).toBeFocused();
});

test("mobile purchase controls stay compact and details precede recommendations", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/products/pure-zen-cleanser");
  const share = page
    .getByRole("button", { name: "Share on WhatsApp", exact: true })
    .filter({ visible: true });
  await expect(share).toHaveText("");
  const shareBox = await share.boundingBox();
  expect(shareBox!.width).toBeGreaterThanOrEqual(44);
  expect(shareBox!.height).toBeGreaterThanOrEqual(44);
  const add = page
    .locator("#pdp-buy-box")
    .getByRole("button", { name: "Add to cart" })
    .filter({ visible: true });
  const quantity = page
    .getByRole("button", { name: "Increase quantity" })
    .filter({ visible: true });
  const addBox = await add.boundingBox();
  const quantityBox = await quantity.boundingBox();
  expect(addBox).not.toBeNull();
  expect(quantityBox).not.toBeNull();
  expect(addBox!.height).toBeGreaterThanOrEqual(44);
  expect(quantityBox!.height).toBeGreaterThanOrEqual(44);
  expect(Math.abs(addBox!.y - quantityBox!.y)).toBeLessThanOrEqual(2);
  expect(quantityBox!.x + quantityBox!.width).toBeLessThanOrEqual(addBox!.x);
  const related = page
    .getByRole("heading", { name: "More to explore" })
    .filter({ visible: true });
  const details = page
    .getByRole("button", { name: "Product details & what you’ll receive" })
    .filter({ visible: true });
  expect((await details.boundingBox())!.y).toBeLessThan(
    (await related.boundingBox())!.y,
  );
});

test("shows up to eight distinct recommendations without the current product", async ({
  page,
}) => {
  await page.goto("/products/pure-zen-cleanser");
  const recommendations = page
    .getByRole("list", { name: "More to explore" })
    .filter({ visible: true });
  const cards = recommendations.locator(":scope > li");
  await expect(cards).toHaveCount(8);
  const links = await cards.evaluateAll((elements) =>
    elements.map((element) =>
      element.querySelector("a[href^='/products/']")?.getAttribute("href"),
    ),
  );
  expect(new Set(links).size).toBe(8);
  expect(links).not.toContain("/products/pure-zen-cleanser");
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
    .getByRole("button", { name: "Buy Now", exact: true })
    .filter({ visible: true })
    .click();
  await expect(
    page
      .getByText(/Your item is ready in your cart, but checkout couldn’t open/)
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
  // During a campaign, the day's offer items move to the end of the shelf, past the eight
  // shown on phones (Lip Hue on 11 December). Show the whole shelf so the date does not matter.
  await page
    .locator("#mk-shelf")
    .getByRole("button", { name: /^Show all \d+ products$/ })
    .filter({ visible: true })
    .click();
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
