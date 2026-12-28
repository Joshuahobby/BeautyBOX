import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "./fixtures";
import { expectNoHorizontalScroll } from "./helpers";

// DR-209: Branded BeautyBOX boutique shopping-bag add-to-cart experience.
// Strict CSP violations automatically fail via ./fixtures; all assertions target visible elements.

test("desktop storefront and PDP adds show the photographic bag, stay non-blocking, and pass axe", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");

  const shelf = page
    .getByRole("region", { name: "On the shelf now" })
    .filter({ visible: true });
  const addBtn = shelf
    .getByRole("button", { name: /^Add to cart:/ })
    .filter({ visible: true })
    .first();
  await addBtn.click();

  const overlay = page.locator('[data-bag-drop-overlay="active"]');
  await expect(overlay).toBeVisible();
  await expect(overlay).toHaveAttribute("aria-hidden", "true");
  await expect(overlay).toHaveCSS("pointer-events", "none");

  const imgs = overlay.locator("img");
  await expect(imgs.first()).toBeVisible();
  const loadedWidths = await imgs.evaluateAll((nodes) =>
    nodes.map((n) => (n as HTMLImageElement).naturalWidth),
  );
  expect(loadedWidths.every((w) => w > 0)).toBe(true);

  expect(
    (
      await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze()
    ).violations,
  ).toEqual([]);

  // Settles back to idle after ~2.1s
  await expect(overlay).toBeHidden({ timeout: 6_000 });
  await expect(
    page
      .getByRole("button", { name: /^Cart RWF/ })
      .filter({ visible: true })
      .first(),
  ).toBeVisible();

  // PDP add-to-cart also plays the bag drop
  await page.goto("/products/lip-hue");
  await page
    .getByRole("button", { name: "Select shade Brownie", exact: true })
    .filter({ visible: true })
    .first()
    .click();
  await page
    .getByRole("button", { name: "Add to cart", exact: true })
    .filter({ visible: true })
    .click();

  await expect(overlay).toBeVisible();
  await expect(overlay).toBeHidden({ timeout: 6_000 });
});

test("rapid consecutive adds accumulate inside one open bag and bundle add groups into one drop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");

  const shelf = page
    .getByRole("region", { name: "On the shelf now" })
    .filter({ visible: true });
  const addButtons = shelf
    .getByRole("button", { name: /^Add to cart:/ })
    .filter({ visible: true });
  const count = await addButtons.count();
  expect(count).toBeGreaterThanOrEqual(2);

  await addButtons.nth(0).click();
  const overlay = page.locator('[data-bag-drop-overlay="active"]');
  await expect(overlay).toBeVisible();

  // Wait until the bag enters its fly-out phase (~1.6s), then trigger a second add
  // to prove WAAPI exit cancellation keeps one bag open and accumulates the count.
  await page.waitForTimeout(1600);
  await addButtons.nth(1).click();
  await expect(overlay).toBeVisible();
  await expect(overlay.locator('[data-bag-drop-badge="true"]')).toHaveText("+2");
  await expect(overlay).toBeHidden({ timeout: 6_000 });

  // Bundle add groups multiple products into one bag drop
  const bundles = page.locator("#mk-bundles").filter({ visible: true });
  const addBundle = bundles
    .getByRole("button", { name: /Add bundle/ })
    .filter({ visible: true })
    .first();
  if ((await addBundle.count()) > 0) {
    await addBundle.click();
    await expect(overlay).toBeVisible();
    const badgeText = await overlay
      .locator('[data-bag-drop-badge="true"]')
      .textContent();
    expect(Number((badgeText ?? "").replace("+", ""))).toBeGreaterThanOrEqual(2);
    await expect(overlay).toBeHidden({ timeout: 6_000 });
  }
});

test("exclusions: CartPanel steppers, /cart steppers, and Buy now never trigger the bag drop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");

  const overlay = page.locator("[data-bag-drop-overlay]");
  const shelf = page
    .getByRole("region", { name: "On the shelf now" })
    .filter({ visible: true });
  await shelf
    .getByRole("button", { name: /^Add to cart:/ })
    .filter({ visible: true })
    .first()
    .click();
  await expect(overlay).toBeVisible();

  // Open side CartPanel WHILE the bag drop is still active: CartPanel (z-index 60, portaled)
  // must layer above BagDropOverlay (z-index 55), not be trapped under StickyHeader (30).
  await page
    .getByRole("button", { name: /^Cart RWF/ })
    .filter({ visible: true })
    .first()
    .click();
  const panel = page.getByRole("dialog", { name: /Cart/i }).filter({ visible: true });
  await expect(panel).toBeVisible();
  const panelAboveOverlay = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const bag = document.querySelector("[data-bag-drop-overlay]");
    if (!dialog) return false;
    const r = dialog.getBoundingClientRect();
    const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!topEl) return false;
    const dialogCovers = dialog.contains(topEl);
    const bagBehind = !bag || !bag.contains(topEl);
    return dialogCovers && bagBehind;
  });
  expect(panelAboveOverlay).toBe(true);
  await expect(overlay).toBeHidden({ timeout: 6_000 });

  // Press + inside CartPanel -> must never trigger bag drop
  await panel
    .getByRole("button", { name: /^Add one more /i })
    .filter({ visible: true })
    .first()
    .click();
  await page.waitForTimeout(350);
  await expect(overlay).toHaveCount(0);

  // Full /cart page + stepper
  await page.goto("/cart");
  await expect(
    page.getByRole("heading", { name: /Your cart|Cart/i }).filter({ visible: true }).first(),
  ).toBeVisible();
  await page
    .getByRole("button", { name: /Increase quantity|\+/i })
    .filter({ visible: true })
    .first()
    .click();
  await page.waitForTimeout(350);
  await expect(overlay).toHaveCount(0);

  // Express Buy now on PDP jumps toward checkout without bag drop
  await page.goto("/products/pure-zen-cleanser");
  const buyNowBtn = page
    .getByRole("button", { name: /Buy now/i })
    .filter({ visible: true })
    .first();
  if ((await buyNowBtn.count()) > 0 && (await buyNowBtn.isEnabled())) {
    await buyNowBtn.click();
    await page.waitForTimeout(250);
    await expect(overlay).toHaveCount(0);
  }
});

test("mobile 390px lifts bag above PDP sticky bar, has no overflow, and clears on soft client navigation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");

  const shelf = page
    .getByRole("region", { name: "On the shelf now" })
    .filter({ visible: true });
  await shelf
    .getByRole("button", { name: /^Add to cart:/ })
    .filter({ visible: true })
    .first()
    .click();

  const overlay = page.locator('[data-bag-drop-overlay="active"]');
  await expect(overlay).toBeVisible();
  await expectNoHorizontalScroll(page);

  // Soft client-side navigation via Next <Link> while bag is visible -> must clear via usePathname()
  const productLink = shelf.locator('a[href^="/products/"]').filter({ visible: true }).first();
  await productLink.click();
  await expect(page).toHaveURL(/\/products\//);
  await expect(page.locator("[data-bag-drop-overlay]")).toHaveCount(0);

  // Scroll mobile PDP past #pdp-buy-box so [data-sticky-bottom] mounts, then add a related item
  await page.goto("/products/lip-hue");
  const relatedAdd = page
    .getByRole("region", { name: /More to explore|More from/i })
    .getByRole("button", { name: /^Add to cart:/ })
    .filter({ visible: true })
    .first();
  await relatedAdd.scrollIntoViewIfNeeded();
  const stickyBar = page.locator("[data-sticky-bottom]").filter({ visible: true });
  await expect(stickyBar).toBeVisible();
  await relatedAdd.click();
  await expect(overlay).toBeVisible();
  await expectNoHorizontalScroll(page);

  const liftedAboveBar = await page.evaluate(() => {
    const bar = document.querySelector("[data-sticky-bottom]");
    const bag = document.querySelector('[data-bag-drop-overlay="active"] > div');
    if (!bar || !bag) return false;
    // Resting bottom offset uses .bagAnchorLift (bottom >= 84px, above the sticky bar height)
    const computedBottom = Number.parseFloat(getComputedStyle(bag).bottom);
    return Number.isFinite(computedBottom) && computedBottom >= 80;
  });
  expect(liftedAboveBar).toBe(true);
});

test("reduced motion shows the calm confirmation pill with zero flying product cards", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");

  const shelf = page
    .getByRole("region", { name: "On the shelf now" })
    .filter({ visible: true });
  await shelf
    .getByRole("button", { name: /^Add to cart:/ })
    .filter({ visible: true })
    .first()
    .click();

  const reduced = page.locator('[data-bag-drop-overlay="reduced"]');
  await expect(reduced).toBeVisible();
  await expect(reduced).toContainText("Added to BeautyBOX bag");
  await expect(reduced.locator('[data-bag-drop-card="true"]')).toHaveCount(0);
  await expect(reduced).toBeHidden({ timeout: 3_000 });
});
