import { expect, test } from "./fixtures";
import { expectNoHorizontalScroll } from "./helpers";
import AxeBuilder from "@axe-core/playwright";

// Marketplace homepage, made identical to the 28 November 2026 design (DR-070). The first
// hero slide follows the Kigali campaign calendar, so slides are found by their fixed names.
// Assertions use visible elements only: streaming can briefly render hidden duplicates.

const heading = (page: import("@playwright/test").Page) =>
  page.getByRole("heading", { level: 1 }).filter({ visible: true });

test("quick look lets a shopper choose a shade and return to the same shelf card", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const shelf = page.getByRole("region", { name: "On the shelf now" }).filter({ visible: true });
  const makeup = shelf.getByRole("tab", { name: "Makeup", exact: true }).filter({ visible: true });
  await makeup.click();
  const trigger = shelf.getByRole("button", { name: "Quick look at Lip Hue", exact: true }).filter({ visible: true });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("dialog", { name: "Lip Hue" }).filter({ visible: true });
  const add = panel.getByRole("button", { name: "Add to cart" });
  await expect(add).toBeDisabled();
  await expectNoHorizontalScroll(page);
  const dismiss = panel.getByRole("button", { name: "Close quick look" });
  await expect(dismiss).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(panel.getByRole("link", { name: "View product details" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dismiss).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(add).toBeDisabled();
  await panel.getByRole("combobox").selectOption({ label: "Berry" });
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([]);
  await add.click();
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(shelf.getByText("✓ In cart: Berry ×1").filter({ visible: true })).toBeVisible();
});

test("the shelf tabs follow the keyboard and hero links have destinations", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const hero = page.getByRole("region", { name: "Featured collections" }).filter({ visible: true });
  const slides = hero.getByRole("button", { name: /^Show slide / }).filter({ visible: true });
  for (const slide of await slides.all()) {
    await slide.click();
    const href = await hero.getByRole("link").filter({ visible: true }).getAttribute("href");
    expect(href).toBeTruthy();
    if (href?.startsWith("#")) await expect(page.locator(href).filter({ visible: true })).toBeVisible();
  }
  const tabs = page.getByRole("tablist", { name: "Product groups" }).getByRole("tab").filter({ visible: true });
  await tabs.first().focus();
  await page.keyboard.press("End");
  await expect(tabs.last()).toBeFocused();
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(tabs.first()).toBeFocused();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
});

test("a failed quick look keeps a direct route to the product", async ({ page }) => {
  await page.goto("/");
  await page.route("**/api/v1/catalog/products/*", (route) => route.abort());
  const shelf = page.getByRole("region", { name: "On the shelf now" }).filter({ visible: true });
  const trigger = shelf.getByRole("button", { name: /^Quick look at / }).filter({ visible: true }).first();
  await trigger.click();
  const panel = page.getByRole("dialog").filter({ visible: true });
  await expect(panel.getByRole("status")).toContainText("Open the product page");
  await panel.getByRole("link", { name: "View product details" }).click();
  await expect(page).toHaveURL(/\/products\//);
});

test("no section scrolls sideways from 320 to 1920 px", async ({ page }) => {
  for (const width of [320, 360, 390, 768, 1024, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(heading(page)).toBeVisible();
    await expectNoHorizontalScroll(page);
  }
});

test("the category row fits on one line from 1024 to 1299 px and hides below", async ({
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

test("mega menus open on hover and keyboard; a mouse click goes to the page", async ({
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

  const offers = nav.getByRole("button", { name: "Offers", exact: true });
  await offers.hover();
  await expect(
    nav.getByText("Season calendar", { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  await page.mouse.move(700, 900);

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
    await shelf.getByRole("tab", { name: "All", exact: true }).click();

    await shelf.getByRole("button", { name: "Under RWF 10,000" }).click();
    await shelf.getByLabel("Sort by").selectOption("low");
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
  const first = (await heading(page).textContent()) ?? "";
  await page.mouse.move(5, 990);
  await page.clock.runFor(8_100);
  await expect(heading(page)).not.toHaveText(first);
  const second = (await heading(page).textContent()) ?? "";

  const hero = page.getByRole("region", { name: "Featured collections" });
  await hero.hover();
  await page.clock.runFor(16_200);
  await expect(heading(page)).toHaveText(second);

  await hero.getByRole("button", { name: "Pause slides" }).click();
  await page.mouse.move(5, 990);
  await page.clock.runFor(16_200);
  await expect(heading(page)).toHaveText(second);
  await expect(hero.getByRole("button", { name: "Play slides" })).toBeVisible();

  await hero.getByRole("button", { name: /: Hair, well loved\.$/ }).click();
  await expect(heading(page)).toContainText("well loved.");
  await expect(hero.getByRole("link", { name: /Shop haircare/ })).toHaveAttribute(
    "href",
    "/shop?category=haircare",
  );
});

test("the hero does not play on its own when reduced motion is requested", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.install();
  await page.goto("/");
  const hero = page.getByRole("region", { name: "Featured collections" });
  await expect(hero.getByRole("button", { name: "Play slides" })).toBeVisible();
  const first = (await heading(page).textContent()) ?? "";
  await page.clock.runFor(16_200);
  await expect(heading(page)).toHaveText(first);
  // A chosen slide changes without the entrance animation.
  await hero.getByRole("button", { name: /^Show slide 2:/ }).click();
  await expect(heading(page)).not.toHaveText(first);
  expect(await heading(page).evaluate((e) => getComputedStyle(e).animationName)).toBe("none");
});

test("a slide change animates the copy but keeps the shop link and its keyboard focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  const hero = page.getByRole("region", { name: "Featured collections" });
  const animation = () => heading(page).evaluate((e) => getComputedStyle(e).animationName);
  // The first paint (the largest contentful paint) never animates.
  expect(await animation()).toBe("none");

  const link = hero.getByRole("link").filter({ visible: true });
  await link.evaluate((e) => {
    (window as unknown as { heroLink: Element }).heroLink = e;
  });
  const first = (await heading(page).textContent()) ?? "";
  await hero.getByRole("button", { name: /^Show slide 2:/ }).click();
  await expect(heading(page)).not.toHaveText(first);
  expect(await animation()).not.toBe("none");

  // The link is the same element, so focus on it survives a slide change.
  await link.focus();
  const href = await link.getAttribute("href");
  await hero
    .getByRole("button", { name: /^Show slide 3:/ })
    .evaluate((b) => (b as HTMLButtonElement).click());
  await expect(link).not.toHaveAttribute("href", href ?? "");
  expect(
    await link.evaluate(
      (e) =>
        e === (window as unknown as { heroLink: Element }).heroLink && document.activeElement === e,
    ),
  ).toBe(true);
});

// Satin Sleep Bonnet is on no seeded offer on any date, so its price is fixed (DR-073).
test("the cart panel shows the cart, closes with Escape and goes to checkout", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Add to cart: Satin Sleep Bonnet" })
    .filter({ visible: true })
    .first()
    .click();
  const cart = page
    .getByRole("button", { name: /^Cart RWF 4,500, 1 item$/ })
    .filter({ visible: true });
  await expect(cart).toBeVisible();
  // The card turns into an in-cart quantity stepper.
  await expect(
    page.getByRole("group", { name: "Quantity of Satin Sleep Bonnet" }).first(),
  ).toContainText("1 in cart");
  await cart.click();
  const panel = page.getByRole("dialog", { name: /Your cart/ });
  await expect(panel).toBeVisible();
  await expect(panel.getByText("Satin Sleep Bonnet")).toBeVisible();
  await expect(panel.getByText("Total before delivery")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(cart).toBeFocused();
  await cart.click();
  await panel.getByRole("button", { name: "Go to checkout" }).click();
  await expect(page).toHaveURL(/\/checkout$/);
  await expect(
    page.getByRole("heading", { name: "Your details" }),
  ).toBeVisible();
});

test("a shade, a bundle, the box builder and braiding hair all add real products", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Choose shade: Lip Hue" })
    .filter({ visible: true })
    .first()
    .click();
  await page.getByRole("button", { name: "Berry", exact: true }).first().click();
  await page.getByRole("button", { name: "Add Berry to cart: Lip Hue" }).click();
  await expect(page.getByText("✓ In cart: Berry ×1").first()).toBeVisible();

  await page
    .getByRole("button", { name: /^Add bundle: Glow Routine/ })
    .filter({ visible: true })
    .first()
    .click();
  // Three products at their regular prices (bundle pricing is display-only for now).
  await expect(
    page.getByRole("button", { name: /^Cart RWF [\d,]+, 4 items$/ }).filter({ visible: true }),
  ).toBeVisible();

  const build = page.locator("#mk-build");
  await build.getByRole("button", { name: /^What RWF 50,000 gets you$/ }).click();
  await expect(build.locator("#mk-build-box").getByText("4 of 6 products")).toBeVisible();
  await build.getByRole("button", { name: /^Add my BeautyBOX to cart/ }).click();
  await expect(build.getByText("✓ Your BeautyBOX is in the cart.")).toBeVisible();

  const braids = page.locator("#mk-braids");
  await braids.getByRole("radio", { name: "30 · Auburn" }).click();
  await braids.getByRole("radio", { name: '30"' }).click();
  await braids.getByRole("button", { name: "Add to cart" }).click();
  await expect(braids.getByText("✓ Added")).toBeVisible();

  const cart = page.getByRole("button", { name: /^Cart RWF/ }).filter({ visible: true });
  await expect(cart).toHaveAttribute("aria-label", /, 9 items$/);
  await cart.click();
  const panel = page.getByRole("dialog", { name: /Your cart/ });
  await expect(panel.getByText(/30 · Auburn/)).toBeVisible();
});

test("the campaign offers band, gift boxes and FAQ work as in the design", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  const deals = page.locator("#mk-deals");
  if (await deals.count()) {
    await deals.getByRole("button", { name: "Offer terms" }).click();
    await expect(deals.getByText("Offer prices are off our regular shelf price.")).toBeVisible();
  }
  const boxes = page.locator("#mk-boxes");
  await expect(boxes.getByRole("article")).toHaveCount(4);
  await boxes.getByRole("button", { name: /^Add gift box: Mini Beauty Box/ }).click();
  await expect(boxes.getByRole("button", { name: /: Mini Beauty Box/ })).toHaveText(
    "✓ Added to cart",
  );
  const faq = page.locator("#mk-faq");
  const returns = faq.getByRole("button", { name: /Can I return something\?/ });
  await returns.click();
  await expect(returns).toHaveAttribute("aria-expanded", "true");
  await expect(faq.getByText(/within seven days of delivery: 7 times 24 hours/)).toBeVisible();
});
