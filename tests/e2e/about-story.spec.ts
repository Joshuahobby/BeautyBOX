import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "./fixtures";
import { expectNoHorizontalScroll } from "./helpers";

// The About page as a scroll story (docs/design-explorations/about-story/BRIEF.md).
// The regular suite has no distance bands, so the delivery chapter is plain text there;
// playwright.bands.config.ts runs this file again with the rings.

async function axe(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(
    results.violations.map(
      (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`,
    ),
    "axe violations",
  ).toEqual([]);
}

for (const width of [360, 1440] as const) {
  for (const motion of ["no-preference", "reduce"] as const) {
    test(`about story fits and passes axe at ${width}px, motion ${motion}`, async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion: motion });
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/about");
      await expect(
        page.getByRole("heading", { level: 1, name: "About BeautyBOX" }),
      ).toBeVisible();
      for (const name of [
        "One shop, one basket",
        "Ordering takes three steps",
        "Delivered from our shop",
        "What you can count on",
        "Our shop in Kigali",
      ]) {
        await expect(
          page.getByRole("heading", { level: 2, name, exact: true }),
        ).toBeVisible();
      }
      await expectNoHorizontalScroll(page);
      // Check the page settled at the top and again at the bottom, past every chapter.
      await axe(page);
      await page.evaluate(() =>
        window.scrollTo(0, document.documentElement.scrollHeight),
      );
      await expectNoHorizontalScroll(page);
      await axe(page);
    });
  }
}

test("keyboard focus brings each department on the rail into view", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/about");
  const rail = page
    .getByRole("region", { name: "One shop, one basket" })
    .filter({ visible: true });
  const links = rail.getByRole("link").filter({ visible: true });
  await expect(links.first()).toBeVisible();
  const count = await links.count();
  expect(count).toBeGreaterThan(1);
  for (const index of [count - 1, 0]) {
    await links.nth(index).focus();
    await expect
      .poll(async () => {
        const box = await links.nth(index).boundingBox();
        return box !== null && box.x >= 0 && box.x + box.width <= 1440;
      })
      .toBe(true);
  }
});

test.describe("delivery rings", () => {
  test.beforeEach(({}, info) => {
    test.skip(
      !info.config.metadata.bandsPricing,
      "Distance-band server required",
    );
  });

  for (const width of [390, 1440] as const) {
    test(`the distance control reads out the band fee at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/about");
      const slider = page.getByRole("slider", {
        name: "How far is your pin from our shop?",
      });
      await slider.focus();
      await expect(slider).toHaveAttribute("aria-valuetext", "5 km: RWF 2,500");
      for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
      await expect(slider).toHaveAttribute("aria-valuetext", "7 km: RWF 3,000");
      await page.keyboard.press("End");
      await expect(slider).toHaveAttribute(
        "aria-valuetext",
        "25 km: Our team sets the fee",
      );
      const fees = page.getByRole("list", {
        name: "Delivery fees by distance from our shop",
      });
      await expect(fees.getByRole("listitem")).toHaveCount(7);
      await expect(fees).toContainText("RWF 1,500");
      await expect(fees).toContainText("RWF 4,500");
      await expectNoHorizontalScroll(page);
      await axe(page);
    });
  }
});
