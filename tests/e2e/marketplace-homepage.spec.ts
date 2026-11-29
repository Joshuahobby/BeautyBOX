import { expect, test } from "./fixtures";
import { expectNoHorizontalScroll } from "./helpers";

// Marketplace homepage (Part A of the 28 November 2026 design; DR-065 to DR-069).
// Assertions use visible elements only: streaming can briefly render hidden duplicates.

const heading = (page: import("@playwright/test").Page) =>
  page.getByRole("heading", { level: 1 }).filter({ visible: true });

test("no section scrolls sideways from 320 to 1920 px", async ({ page }) => {
  for (const width of [320, 360, 390, 768, 1024, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(heading(page)).toBeVisible();
    await expectNoHorizontalScroll(page);
  }
});

test("the department row fits on one line from 1024 to 1299 px and hides below", async ({
  page,
}) => {
  for (const width of [1024, 1100, 1299, 1300, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Shop departments" });
    await expect(nav).toBeVisible();
    const tops = await nav
      .locator("ul > li")
      .evaluateAll((items) =>
        items
          .filter((li) => (li as HTMLElement).offsetParent !== null)
          .map((li) => Math.round(li.getBoundingClientRect().top)),
      );
    expect(new Set(tops).size, `one row at ${width}px`).toBe(1);
    await expectNoHorizontalScroll(page);
  }
  await page.setViewportSize({ width: 1023, height: 900 });
  await page.goto("/");
  await expect(
    page.getByRole("navigation", { name: "Shop departments" }),
  ).toBeHidden();
  await expect(
    page
      .getByRole("button", { name: "Shop categories" })
      .filter({ visible: true }),
  ).toBeVisible();
});

test("Categories panel traps focus, closes with Escape and navigates", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const trigger = page
    .getByRole("button", { name: "Shop categories" })
    .filter({ visible: true });
  await trigger.click();
  const panel = page.getByRole("dialog", { name: "Shop by category" });
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Close categories" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await panel.getByRole("link", { name: "Makeup", exact: true }).click();
  await expect(page).toHaveURL(/category=makeup/);
  await expect(panel).toBeHidden();
});

test("mega menus open on hover and keyboard; a mouse click goes to the department", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Shop departments" });
  const skincare = nav.getByRole("button", { name: "Skincare", exact: true });
  await skincare.hover();
  await expect(skincare).toHaveAttribute("aria-expanded", "true");
  await expect(
    nav.getByRole("link", { name: "All Skincare", exact: true }),
  ).toBeVisible();
  await expect(
    nav.getByText("Shop by type", { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  await page.mouse.move(700, 900);
  await expect(skincare).toHaveAttribute("aria-expanded", "false");

  await skincare.focus();
  await page.keyboard.press("Enter");
  await expect(skincare).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(skincare).toHaveAttribute("aria-expanded", "false");
  await expect(skincare).toBeFocused();

  await nav.getByRole("button", { name: "Makeup", exact: true }).click();
  await expect(page).toHaveURL(/\/shop\?category=makeup/);
});

test("the shelf shows 12 products (8 on phones), filters by tab and price, and shows all", async ({
  page,
}) => {
  for (const [width, first] of [
    [1440, 12],
    [390, 8],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    const shelf = page.getByRole("region", { name: "On the shelf now" });
    const cards = shelf.getByRole("article");
    await expect(cards.first()).toBeVisible();
    await expect(cards).toHaveCount(first);
    const showAll = shelf.getByRole("button", { name: /^Show all \d+ products$/ });
    const total = Number((await showAll.innerText()).match(/\d+/)![0]);
    await showAll.click();
    await expect(cards).toHaveCount(total);
    await shelf.getByRole("button", { name: "Show fewer" }).click();
    await expect(cards).toHaveCount(first);

    await shelf.getByRole("tab", { name: "Makeup", exact: true }).click();
    await expect(
      shelf.getByRole("tab", { name: "Makeup", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    expect(await cards.count()).toBeGreaterThan(0);
    await shelf.getByRole("button", { name: "Remove filter: Makeup" }).click();

    await shelf.getByRole("button", { name: "Under RWF 10,000" }).click();
    await shelf.getByLabel("Sort by").selectOption("PRICE_ASC");
    const prices = await shelf
      .getByRole("article")
      .evaluateAll((articles) =>
        articles.map((a) =>
          Number(
            (a.textContent ?? "")
              .match(/RWF\s*([\d,]+)/)![1]!
              .replace(/,/g, ""),
          ),
        ),
      );
    expect(prices.every((p) => p <= 10000)).toBe(true);
    expect([...prices].sort((a, b) => a - b)).toEqual(prices);
    await expectNoHorizontalScroll(page);
  }
});

test("the hero moves on every 8 seconds, but not while hovered or paused", async ({
  page,
}) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await expect(heading(page)).toContainText("for every day.");
  await page.mouse.move(5, 990);
  await page.clock.runFor(8_100);
  await expect(heading(page)).toContainText("all your own.");

  const hero = page.getByRole("region", {
    name: "BeautyBOX featured collections",
  });
  await hero.hover();
  await page.clock.runFor(16_200);
  await expect(heading(page)).toContainText("all your own.");

  await hero.getByRole("button", { name: "Pause slides" }).click();
  await page.mouse.move(5, 990);
  await page.clock.runFor(16_200);
  await expect(heading(page)).toContainText("all your own.");
  await expect(hero.getByRole("button", { name: "Play slides" })).toBeVisible();

  await hero.getByRole("button", { name: "Show feature 3" }).click();
  await expect(heading(page)).toContainText("good mornings.");
  await expect(hero.getByRole("link", { name: "Find your skincare" })).toHaveAttribute(
    "href",
    "/shop?category=skincare",
  );
});

test("the hero does not play on its own when reduced motion is requested", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.install();
  await page.goto("/");
  const hero = page.getByRole("region", {
    name: "BeautyBOX featured collections",
  });
  await expect(hero.getByRole("button", { name: "Play slides" })).toBeVisible();
  await page.clock.runFor(16_200);
  await expect(heading(page)).toContainText("for every day.");
});

test("the cart panel shows the cart, closes with Escape and goes to checkout", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Add to cart: Makeup Bag" })
    .filter({ visible: true })
    .first()
    .click();
  const cart = page
    .getByRole("button", { name: /^Cart RWF 10,000, 1 item$/ })
    .filter({ visible: true });
  await expect(cart).toBeVisible();
  await cart.click();
  const panel = page.getByRole("dialog", { name: /Your cart/ });
  await expect(panel).toBeVisible();
  await expect(panel.getByText("Makeup Bag")).toBeVisible();
  await expect(panel.getByText("Total before delivery")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(cart).toBeFocused();
  await cart.click();
  await panel.getByRole("button", { name: "Go to checkout" }).click();
  await expect(page).toHaveURL(/\/checkout$/);
  await expect(
    page.getByRole("heading", { name: "Who is receiving?" }),
  ).toBeVisible();
});
