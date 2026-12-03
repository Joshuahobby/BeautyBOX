import { expect, test } from "./fixtures";
import { addSimpleToCart, expectNoHorizontalScroll } from "./helpers";

// The first hero slide follows the Kigali campaign calendar (DR-070), so slides are found by
// their fixed names rather than their position.
test("hero dots show each slide with its own link", async ({ page }) => {
  await page.goto("/");
  const hero = page.getByRole("region", { name: "Featured collections" });
  const h1 = page.getByRole("heading", { level: 1 }).filter({ visible: true });
  await hero.getByRole("button", { name: /: Braids, your way\.$/ }).click();
  await expect(h1).toContainText("your way.");
  await expect(
    hero.getByRole("link", { name: /Shop braiding hair/ }),
  ).toHaveAttribute("href", "/shop?category=braiding-hair-wigs");
  await hero.getByRole("button", { name: /: Hair, well loved\.$/ }).click();
  await expect(h1).toContainText("well loved.");
  await expect(
    hero.getByRole("button", { name: /: Hair, well loved\.$/ }),
  ).toHaveAttribute("aria-current", "true");
  await expect(hero.getByRole("link", { name: /Shop haircare/ })).toHaveAttribute(
    "href",
    "/shop?category=haircare",
  );
});

test("department mega menu supports keyboard dismissal and real category navigation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  const trigger = page
    .getByRole("navigation", { name: "Shop departments" })
    .getByRole("button", { name: "Skincare", exact: true });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("link", { name: "Cleansers", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Enter");
  await page.getByRole("link", { name: "Cleansers", exact: true }).click();
  await expect(page).toHaveURL(/category=cleansers/);
  await expect(
    page.getByRole("heading", { name: "Cleansers", level: 1 }),
  ).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
});

test("mobile menu keeps one usable search and closes when the shop query changes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/shop?category=makeup");
  const trigger = page.getByRole("button", {
    name: "Shop categories",
    exact: true,
  });
  await trigger.click();
  const search = page.getByRole("searchbox", {
    name: "Search products",
    exact: true,
  });
  await expect(search).toHaveCount(1);
  await search.fill("lip");
  await search.press("Enter");
  await expect(page).toHaveURL(/\/shop\?q=lip$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Results for “lip”",
  );
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.click();
  await expect(search).toHaveCount(1);
  await page
    .getByRole("navigation", { name: "Categories", exact: true })
    .getByRole("link", { name: "Skincare", exact: true })
    .click();
  await expect(page).toHaveURL(/category=skincare/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Skincare");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expectNoHorizontalScroll(page);
});

test("brand discovery stays selected when price filters are applied", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/shop?brand=Sample%20Labs");
  const filters = page.getByRole("complementary", {
    name: "Filters",
    exact: true,
  });
  await filters.getByLabel("Maximum", { exact: false }).fill("10000");
  await filters
    .getByRole("button", { name: "Apply filters", exact: true })
    .click();
  await expect(page).toHaveURL(/brand=Sample\+Labs/);
  await expect(page).toHaveURL(/maxPriceRwf=10000/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Sample Labs",
  );
});

test("homepage budget discovery filters the shelf to products under RWF 10,000", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("region", { name: "Under RWF 10,000" })
    .getByRole("link", { name: /^See all \d+/ })
    .click();
  const shelf = page.getByRole("region", { name: "On the shelf now" });
  await expect(
    shelf.getByRole("button", { name: "Under RWF 10,000" }),
  ).toHaveAttribute("aria-pressed", "true");
  const prices = await shelf
    .getByRole("article")
    .evaluateAll((cards) =>
      cards.map((c) =>
        Number((c.textContent ?? "").match(/RWF\s*([\d,]+)/)![1]!.replace(/,/g, "")),
      ),
    );
  expect(prices.length).toBeGreaterThan(0);
  expect(prices.every((p) => p <= 10000)).toBe(true);
});

test("campaign artwork and the four featured demo product images load", async ({
  page,
}) => {
  for (const width of [360, 1003]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    const edit = page.getByRole("list", {
      name: "On the shelf now",
      exact: true,
    });
    const featured = edit.getByRole("listitem").locator("img");
    await expect(featured.nth(3)).toBeVisible();
    await edit.scrollIntoViewIfNeeded();
    await expect
      .poll(() =>
        featured.evaluateAll((images) =>
          images
            .slice(0, 4)
            .every((image) => (image as HTMLImageElement).naturalWidth > 0),
        ),
      )
      .toBe(true);
    await expect
      .poll(() =>
        page
          .getByRole("region", { name: "Featured collections" })
          .locator("img[data-active]")
          .evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    await expectNoHorizontalScroll(page);
  }
});

test("hero copy stays clear of campaign art and search stays usable across tablet breakpoints", async ({
  page,
}) => {
  for (const width of [651, 768, 900, 1003, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await page.evaluate(() => document.fonts.ready);
    const search = page.getByRole("searchbox", {
      name: "Search products",
      exact: true,
    });
    // The marketplace design's tablet header (DR-070) leaves a narrower field than the
    // earlier 240 px rule; between 641 and 767 px the "Search" button is hidden so the field
    // stays at least 150 px wide (Enter still searches).
    expect((await search.boundingBox())!.width).toBeGreaterThanOrEqual(150);
    const hero = page.getByRole("region", { name: "Featured collections" });
    const dots = hero.getByRole("button", { name: /^Show slide \d+:/ });
    const count = await dots.count();

    for (let slide = 0; slide < count; slide++) {
      await dots.nth(slide).click();
      const art = (await hero.locator("img[data-active]").boundingBox())!;
      const body = (await hero.locator("h1 + p").boundingBox())!;
      const action = (await hero.getByRole("link").boundingBox())!;
      const spans = await hero
        .locator("h1 span")
        .evaluateAll((nodes) =>
          nodes.map((node) => node.getBoundingClientRect().right),
        );
      expect(
        body.x + body.width,
        `body at ${width}px / slide ${slide + 1}`,
      ).toBeLessThanOrEqual(art.x);
      expect(
        action.x + action.width,
        `CTA at ${width}px / slide ${slide + 1}`,
      ).toBeLessThanOrEqual(art.x);
      expect(
        Math.max(...spans),
        `headline at ${width}px / slide ${slide + 1}`,
      ).toBeLessThanOrEqual(art.x);
      await expectNoHorizontalScroll(page);
    }
  }
});

test("a special-delivery basket explains the block and recovers when the item is removed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await addSimpleToCart(page, "pure-zen-cleanser");
  await addSimpleToCart(page, "salon-hood-dryer");
  await page.goto("/cart");
  await expect(
    page.getByText(/This item needs special delivery/),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Resolve cart to continue" }),
  ).toBeDisabled();
  const removal = page.getByRole("button", {
    name: "Remove Salon Hood Dryer (special delivery)",
    exact: true,
  });
  const removeBox = (await removal.boundingBox())!;
  const summaryBox = (await page
    .getByRole("complementary", { name: "Order summary" })
    .boundingBox())!;
  expect(summaryBox.y).toBeGreaterThanOrEqual(removeBox.y + removeBox.height);
  await page
    .getByRole("button", {
      name: "Remove Salon Hood Dryer (special delivery)",
      exact: true,
    })
    .click();
  await expect(page.getByText(/This item needs special delivery/)).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: "Continue to checkout" }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await expect(
    page.getByRole("heading", { name: "Where should we deliver?" }),
  ).toBeVisible();
});
