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
  await expect(overlay.locator("[data-bag-drop-open]").filter({ visible: true })).toBeVisible();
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
  const confirmation = page.locator("[data-bag-confirmation]").filter({ visible: true });
  await expect(confirmation).toBeInViewport({ ratio: 1 });
  await expect(confirmation).toHaveCSS("opacity", "1");
  await expect(confirmation).toContainText("Brownie");
  await expect(confirmation).toContainText(/2 items.*RWF/);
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
  await expect(addButtons.nth(1)).toBeVisible();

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
    const bag = document.querySelector("[data-bag-drop-open]");
    return !!bar && !!bag && bag.getBoundingClientRect().bottom <= bar.getBoundingClientRect().top;
  });
  expect(liftedAboveBar).toBe(true);
});

test("reduced motion shows the calm confirmation card with zero flying product cards", async ({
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
  await expect(reduced).toContainText(/1 item.*RWF/);
  await expect(reduced.locator('[data-bag-drop-card="true"]')).toHaveCount(0);
  await reduced.locator("[data-bag-undo]").filter({ visible: true }).click();
  await expect(reduced).toContainText("Addition undone");
  await reduced.locator("[data-bag-view]").filter({ visible: true }).click();
  const panel = page.getByRole("dialog", { name: /Your cart/i }).filter({ visible: true });
  await expect(panel).toContainText("Your cart is empty");
});

test("two taps before the first reply keep both products and the bag opens the cart", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const buttons = page.getByRole("region", { name: "On the shelf now" })
    .getByRole("button", { name: /^Add to cart:/ }).filter({ visible: true });
  const first = buttons.nth(0);
  await expect(buttons.nth(1)).toBeVisible();
  const second = page.getByRole("button", { name: (await buttons.nth(1).getAttribute("aria-label"))!, exact: true }).filter({ visible: true }).first();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  await page.route("**/api/v1/cart/lines", async (route) => {
    calls++;
    if (calls === 1) await gate;
    await route.continue();
  });
  try {
    await first.click();
    await expect.poll(() => calls).toBe(1);
    await second.click();
    await expect(page.getByText(/^Adding/).filter({ visible: true }).first()).toBeVisible();
    expect(calls).toBe(1);
  } finally {
    release();
  }
  await expect(page.locator("[data-bag-drop-badge]").filter({ visible: true })).toHaveText("+2");
  await page.locator("[data-bag-drop-open]").filter({ visible: true }).click();
  const panel = page.getByRole("dialog", { name: /Your cart/i }).filter({ visible: true });
  await expect(panel.getByRole("group", { name: /^Quantity of/ }).filter({ visible: true })).toHaveCount(2);
});

test("retrying a partial bundle skips the product already in the cart", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const writes: string[] = [];
  await page.route("**/api/v1/cart/lines", async (route) => {
    writes.push(route.request().postDataJSON().variantId);
    if (writes.length === 2) {
      await route.fulfill({ status: 409, json: { code: "OUT_OF_STOCK", message: "Unavailable" } });
    } else {
      await route.continue();
    }
  });
  const bundles = page.locator("#mk-bundles").filter({ visible: true });
  await bundles.getByRole("button", { name: /Add bundle/ }).filter({ visible: true }).first().click();
  const confirmation = page.locator("[data-bag-confirmation]").filter({ visible: true });
  await expect(confirmation).toContainText("Not added");
  await expect(confirmation).toContainText(/1 item.*RWF/);
  await confirmation.locator("[data-bag-dismiss]").filter({ visible: true }).click();
  await bundles.getByText(/Retry missing/).filter({ visible: true }).first().click();
  await expect(confirmation).toContainText(/[2-9] items.*RWF/);
  expect(writes[2]).toBe(writes[1]);
  expect(writes.filter((id) => id === writes[0])).toHaveLength(1);
});

test("mobile catch holds a readable badge and keeps the purchase controls clear", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/products/makeup-bag");
  const add = page.getByRole("button", { name: "Add to cart", exact: true }).filter({ visible: true }).first();
  await add.click();
  const bag = page.locator("[data-bag-drop-open]").filter({ visible: true });
  await expect(bag).toBeVisible();
  const frames = await page.evaluate(async () => {
    const badge = document.querySelector("[data-bag-drop-badge]")!;
    const anchor = badge.parentElement!.parentElement!;
    const card = document.querySelector("[data-bag-drop-card]")!;
    const start = performance.now();
    const samples = [];
    while (anchor.isConnected && performance.now() - start < 3500) {
      const rect = anchor.getBoundingClientRect();
      samples.push({
        ms: Math.round(performance.now() - start),
        badge: Number(getComputedStyle(badge).opacity),
        x: Math.round(card.getBoundingClientRect().left),
        width: Math.round(rect.width),
        opacity: Number(getComputedStyle(anchor).opacity),
      });
      await new Promise(requestAnimationFrame);
    }
    return samples;
  });
  const held = frames.filter((frame) => frame.badge >= 0.9);
  const glide = frames.filter((frame) => frame.width < 160 && frame.opacity >= 0.5);
  const duration = (samples: typeof frames) => (samples.at(-1)?.ms ?? 0) - (samples[0]?.ms ?? 0);
  console.log("Mobile badge and glide (ms)", duration(held), duration(glide));
  expect(duration(held)).toBeGreaterThan(250);
  expect(duration(glide)).toBeGreaterThan(150);
  const confirmation = page.locator("[data-bag-confirmation]").filter({ visible: true });
  await expect(confirmation).toBeInViewport({ ratio: 1 });
  await expectNoHorizontalScroll(page);
  for (const control of [add, page.getByRole("button", { name: /^Buy now/i }).filter({ visible: true }).first()]) {
    const purchase = await control.boundingBox();
    const notice = await confirmation.boundingBox();
    expect(purchase && notice && (purchase.y >= notice.y + notice.height || purchase.y + purchase.height <= notice.y)).toBeTruthy();
  }
});

test("keyboard add reaches Undo without tabbing through the catalogue", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/products/makeup-bag");
  const add = page.getByRole("button", { name: "Add to cart", exact: true }).filter({ visible: true }).first();
  await add.press("Enter");
  const undo = page.locator("[data-bag-undo]").filter({ visible: true });
  await expect(undo).toBeFocused();
  await undo.press("Escape");
  await expect(undo).toHaveCount(0);
  await expect(add).toBeFocused();
});
