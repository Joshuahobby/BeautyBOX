import { expect, test, type Page } from "./fixtures";
import { expectNoHorizontalScroll } from "./helpers";

function link(page: Page, name: string) {
  return page
    .getByRole("link", { name, exact: true })
    .filter({ visible: true });
}

function sparkleButton(page: Page) {
  return page
    .getByRole("button", { name: "Hold to sparkle" })
    .filter({ visible: true });
}

test("an unknown address returns 404 with routes back to the shop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const response = await page.goto("/no-such-page");
  expect(response?.status()).toBe(404);
  await expect(page).toHaveTitle("Page not found | BeautyBOX");
  await expect(
    page
      .getByRole("heading", { level: 1, name: "Page not found" })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(link(page, "BeautyBOX home")).toHaveAttribute("href", "/");
  await expect(link(page, "Track order")).toHaveAttribute(
    "href",
    "/order-access",
  );
  await expect(link(page, "Help")).toHaveAttribute("href", "/help");
  await expect(link(page, "Back to home")).toBeInViewport();
  await expect(link(page, "Shop products")).toBeInViewport();
  await expectNoHorizontalScroll(page);
  await link(page, "Shop products").click();
  await expect(page).toHaveURL("/shop");
  await expect(
    page
      .getByRole("heading", { level: 1, name: "Products" })
      .filter({ visible: true }),
  ).toBeVisible();
});

test("a missing product has the same way home with reduced motion", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/products/no-such-product");
  await expect(link(page, "Back to home")).toBeVisible();
  await expect(page.getByRole("main").filter({ visible: true })).toHaveCount(1);
  await expect(link(page, "BeautyBOX home")).toHaveCount(1);
  await expect(sparkleButton(page)).toHaveCount(0);
  await link(page, "Back to home").click();
  await expect(page).toHaveURL("/");
});

test("a missing product or help topic answers 404 and leaves without errors", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const address of ["/products/no-such-product", "/help/no-such-topic"]) {
    const response = await page.goto(address);
    expect(response?.status()).toBe(404);
    await expect(page).toHaveTitle("Page not found | BeautyBOX");
    await expect(page.getByRole("main").filter({ visible: true })).toHaveCount(1);
    await link(page, "Shop products").click();
    await expect(page).toHaveURL("/shop");
    await expect(
      page
        .getByRole("heading", { level: 1, name: "Products" })
        .filter({ visible: true }),
    ).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test("following a link to a missing product still shows the way back", async ({
  page,
}) => {
  await page.goto("/help");
  await page.evaluate(() =>
    (
      window as unknown as { next: { router: { push(href: string): void } } }
    ).next.router.push("/products/no-such-product"),
  );
  await expect(page).toHaveURL("/products/no-such-product");
  await expect(
    page
      .getByRole("heading", { level: 1, name: "Page not found" })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(link(page, "Back to home")).toBeVisible();
});

test("visiting the catalogue does not preload the missing-page artwork", async ({
  page,
}) => {
  await page.goto("/shop");
  const catalogueResources = await page.evaluate(() =>
    performance.getEntriesByType("resource").map((entry) => entry.name),
  );
  await page.goto("/404");
  const artwork = page.locator("main img").filter({ visible: true });
  await expect(
    page.getByRole("img", { name: "404" }).filter({ visible: true }),
  ).toBeVisible();
  const sources = await artwork.evaluateAll((images: HTMLImageElement[]) =>
    images.map((image) => image.src),
  );
  expect(sources.filter((src) => catalogueResources.includes(src))).toEqual([]);
  await expect
    .poll(() =>
      artwork.evaluateAll((images: HTMLImageElement[]) =>
        images.every((image) => image.complete && image.naturalWidth > 0),
      ),
    )
    .toBe(true);
});

test("sparkles support the keyboard and follow motion preferences while open", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/404");
  const button = sparkleButton(page);
  await button.press("Enter");
  await expect(button).toBeFocused();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(button).toHaveCount(0);
  await expect(link(page, "Shop products")).toBeVisible();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(button).toBeVisible();
});

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  test("the recovery links work at 320px without a decorative control", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto("/missing");
    await expect(link(page, "Back to home")).toHaveAttribute("href", "/");
    await expect(link(page, "Shop products")).toHaveAttribute("href", "/shop");
    await expect(sparkleButton(page)).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await link(page, "Shop products").click();
    await expect(page).toHaveURL("/shop");
  });

  test("a missing product returns 404 instead of the loading screen", async ({
    page,
  }) => {
    const response = await page.goto("/products/no-such-product");
    expect(response?.status()).toBe(404);
    await expect(
      page
        .getByRole("heading", { level: 1, name: "Page not found" })
        .filter({ visible: true }),
    ).toBeVisible();
    await expect(link(page, "Back to home")).toHaveAttribute("href", "/");
  });
});
