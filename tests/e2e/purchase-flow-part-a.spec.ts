import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { Locator } from "@playwright/test";
import { expect, test, type Page } from "./fixtures";
import { designScreenshotDir, expectNoHorizontalScroll } from "./helpers";

const SCREENSHOT_DIR = designScreenshotDir("purchase-flow");

async function expectMinHitTarget(locator: Locator, label: string) {
  const box = await locator.boundingBox();
  expect(box, `${label} bounding box`).not.toBeNull();
  expect(
    box!.height,
    `${label} height (${box!.height}px) >= 44px`,
  ).toBeGreaterThanOrEqual(43.5);
  expect(
    box!.width,
    `${label} width (${box!.width}px) >= 44px`,
  ).toBeGreaterThanOrEqual(43.5);
}

async function expectZeroAxeViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(
    results.violations.map((v) => ({ id: v.id, impact: v.impact })),
  ).toEqual([]);
}

test("full guest purchase flow: product -> cart -> checkout zone picker -> sandbox waiting -> confirmation -> tracking lookup", async ({
  page,
  browser,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });

  // 1. Product screen: inline shade chip with checkmark, 44px targets, Kigali zone estimator
  await page.goto("/products/lip-hue");
  const addBtn = page
    .getByRole("button", { name: "Add to cart", exact: true })
    .filter({ visible: true });
  await expect(addBtn).toBeDisabled();

  const brownieChip = page
    .getByRole("button", { name: "Select shade Brownie", exact: true })
    .filter({ visible: true });
  await expectMinHitTarget(brownieChip, "Inline shade chip");
  await brownieChip.click();
  await expect(brownieChip).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.locator("#pdp-buy-box").getByText("Selected shade: Brownie"),
  ).toBeVisible();

  const incBtn = page
    .getByRole("button", { name: "Increase quantity", exact: true })
    .filter({ visible: true });
  await expectMinHitTarget(incBtn, "Product quantity increase");
  await incBtn.click();

  await page
    .getByText("See example area fees", { exact: true })
    .filter({ visible: true })
    .click();
  const zoneEstimatorChip = page
    .getByRole("button", { name: /^Kimihurura · RWF/ })
    .filter({ visible: true });
  await expectMinHitTarget(zoneEstimatorChip, "Product Kigali zone chip");
  await zoneEstimatorChip.click();

  await addBtn.click();
  await expect(
    page.getByText("Added to cart", { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);

  // 2. Cart screen: steppers >= 44px, promo safe fallback, totals before delivery, MoMo note
  await page.goto("/cart");
  await expect(
    page
      .getByText("MTN MoMo or Airtel Money · No account needed")
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Total before delivery").filter({ visible: true }),
  ).toBeVisible();

  const cartDec = page
    .getByRole("group", { name: "Quantity: Lip Hue" })
    .getByRole("button", { name: "Decrease quantity" })
    .filter({ visible: true });
  await expectMinHitTarget(cartDec, "Cart stepper decrease");

  // Promo code empty error -> focus input -> clears on re-type -> safe DR-071 message
  await page
    .getByRole("button", { name: "Apply", exact: true })
    .filter({ visible: true })
    .click();
  const promoInput = page
    .getByPlaceholder("Promo code")
    .filter({ visible: true });
  await expect(promoInput).toBeFocused();
  await expect(promoInput).toHaveAttribute("aria-invalid", "true");
  await promoInput.fill("WELCOME");
  await expect(promoInput).not.toHaveAttribute("aria-invalid", "true");
  await page
    .getByRole("button", { name: "Apply", exact: true })
    .filter({ visible: true })
    .click();
  await expect(
    page
      .getByText(/Promo codes are not available yet/)
      .filter({ visible: true }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);

  // 3. Checkout screen: validation links & focus-first-invalid & clear-on-retype
  await page
    .getByRole("button", { name: "Continue to checkout" })
    .filter({ visible: true })
    .click();
  await expect(page).toHaveURL(/\/checkout$/);

  await page
    .getByRole("button", { name: "Continue to delivery" })
    .filter({ visible: true })
    .click();
  const nameInput = page.getByLabel("Recipient name").filter({ visible: true });
  await expect(nameInput).toBeFocused();
  await expect(nameInput).toHaveAttribute("aria-invalid", "true");

  await nameInput.fill("Keza Uwase");
  await expect(nameInput).not.toHaveAttribute("aria-invalid", "true");
  await page.getByLabel("Delivery phone").fill("0788 555 222");
  await page
    .getByText("Add email for order updates (optional)")
    .filter({ visible: true })
    .click();
  await page.getByLabel("E-mail address").fill("keza@example.com");
  await page
    .getByRole("button", { name: "Continue to delivery" })
    .filter({ visible: true })
    .click();

  // Delivery zone picker: 44px zone chip list -> fee shown before payment
  const zoneChip = page
    .getByRole("button", { name: /^Kimihurura/ })
    .filter({ visible: true });
  await expectMinHitTarget(zoneChip, "Delivery zone chip");
  await zoneChip.click();
  await expect(zoneChip).toHaveAttribute("aria-pressed", "true");
  await page
    .getByText("Add landmark or delivery instructions (optional)")
    .filter({ visible: true })
    .click();
  await page.getByLabel(/Landmark/).fill("KG 28 Ave, Gate 4");

  await page
    .getByRole("button", { name: "Continue to payment" })
    .filter({ visible: true })
    .click();
  await expect(
    page
      .getByRole("heading", { name: "Review and pay" })
      .filter({ visible: true }),
  ).toBeVisible();

  // Payment step: MoMo radio, no double-submit while pending
  await page.getByLabel("MTN MoMo").check();
  await page.getByLabel("Paying phone").fill("+250788123000");
  const payBtn = page
    .getByRole("button", { name: /^Pay RWF/ })
    .filter({ visible: true });
  await expectMinHitTarget(payBtn, "Pay button");
  await payBtn.click();

  // 4. Waiting screen (/payment/[attemptId]) -> Confirmation + Timeline (/orders/[orderId])
  await expect(page).toHaveURL(/\/payment\//);
  await expect(
    page
      .getByRole("heading", { name: "Approve on your phone" })
      .filter({ visible: true }),
  ).toBeVisible();
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, "payment-waiting-390.png"),
    fullPage: true,
  });

  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(
    page
      .getByRole("heading", { name: "Your order is confirmed" })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("link", { name: "WhatsApp support" })
      .filter({ visible: true }),
  ).toBeVisible();
  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoHorizontalScroll(page);
    if ([390, 768, 1024, 1440].includes(width)) {
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, `order-tracking-${width}.png`),
        fullPage: true,
      });
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });

  const refText =
    (await page
      .getByText(/^Order: BB-/)
      .filter({ visible: true })
      .first()
      .textContent()) ?? "";
  const orderRef = /BB-[A-Z0-9]{4}-[A-Z0-9]{4}/.exec(refText)?.[0];
  expect(orderRef).toBeTruthy();

  // 5. Tracking lookup (/order-access): bad order number shows error & aria-live; valid opens timeline
  await page
    .getByRole("link", { name: "Different order" })
    .filter({ visible: true })
    .click();
  await expect(page).toHaveURL(/\/order-access\?order=BB-/);

  const orderInput = page.getByLabel("Order number").filter({ visible: true });
  const lookupPhone = page
    .getByLabel("Phone you paid or ordered with")
    .filter({ visible: true });
  await orderInput.fill("BB-0000-0000");
  await lookupPhone.fill("0788 555 222");
  await page
    .getByRole("button", { name: "Track order" })
    .filter({ visible: true })
    .click();
  await expect(orderInput).toBeFocused();
  await expect(orderInput).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#lookup-reference-error")).toContainText(
    /Order not found — check the order number format/,
  );
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: /Order not found — check the order number format/ }),
  ).toHaveCount(1);

  await orderInput.fill(orderRef!);
  await expect(orderInput).not.toHaveAttribute("aria-invalid", "true");
  await page
    .getByRole("button", { name: "Track order" })
    .filter({ visible: true })
    .click();
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
  await expect(
    page
      .getByRole("heading", { name: "Order progress" })
      .filter({ visible: true }),
  ).toBeVisible();

  // 6. Stranger browser on /order-access gets generic private-link-sent screen, zero PII leaked
  const otherCtx = await browser.newContext();
  const strangerPage = await otherCtx.newPage();
  await strangerPage.goto(`/order-access?order=${orderRef!}`);
  await strangerPage
    .getByLabel("Phone you paid or ordered with")
    .filter({ visible: true })
    .fill("0788 555 222");
  await strangerPage
    .getByRole("button", { name: "Track order" })
    .filter({ visible: true })
    .click();
  await expect(
    strangerPage
      .getByRole("heading", { name: "Check your e-mail" })
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(strangerPage.getByText("Keza Uwase")).toHaveCount(0);
  await otherCtx.close();
});

test("a stale option link requires choosing the single remaining option", async ({ page }) => {
  await page.goto("/products/pure-zen-cleanser?option=removed");
  await expect(page.getByText("The option you followed is not available now").filter({ visible: true })).toBeVisible();
  const add = page.getByRole("button", { name: "Add to cart", exact: true }).filter({ visible: true });
  const buy = page.getByRole("button", { name: "Buy Now", exact: true }).filter({ visible: true });
  await expect(add).toBeDisabled();
  await expect(buy).toBeDisabled();
  const choice = page.getByRole("group", { name: "Quick option choices" }).getByRole("button").filter({ visible: true });
  await expect(choice).toHaveAttribute("aria-pressed", "false");
  await choice.click();
  await expect(add).toBeEnabled();
  await expect(buy).toBeEnabled();
});

test("express buy-now adds the chosen item and opens /checkout directly", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/products/pure-zen-cleanser");
  const expressBtn = page
    .getByRole("button", { name: "Buy Now", exact: true })
    .filter({ visible: true });
  await expectMinHitTarget(expressBtn, "Express buy-now button");
  await expressBtn.click();
  await expect(page).toHaveURL(/\/checkout$/);
  await expect(
    page
      .getByRole("heading", { name: "Your details" })
      .filter({ visible: true }),
  ).toBeVisible();
});

test("no horizontal scroll from 320 to 1920 px, reduced motion respected, axe AA clean, and comparison screenshots saved", async ({
  browser,
}) => {
  const context = await browser.newContext({ reducedMotion: "reduce" });
  const page = await context.newPage();

  // Seed cart + checkout so /cart and /checkout render populated views across widths
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/products/pure-zen-cleanser");
  await page
    .getByRole("button", { name: "Add to cart", exact: true })
    .filter({ visible: true })
    .click();
  await expect(
    page.getByText("Added to cart", { exact: true }).filter({ visible: true }),
  ).toBeVisible();

  const routes: [string, string][] = [
    ["product", "/products/lip-hue"],
    ["cart", "/cart"],
    ["order-access", "/order-access"],
    ["help", "/help"],
  ];

  // Check 320..1920 px overflow on every touched route + capture 390/768/1024/1440 screenshots
  const screenshotWidths = new Set([390, 768, 1024, 1440]);
  for (const [name, route] of routes) {
    for (const width of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(route);
      await expectNoHorizontalScroll(page);
      if (width === 390 || width === 1440) {
        await expectZeroAxeViolations(page);
      }
      if (screenshotWidths.has(width)) {
        await page.screenshot({
          path: path.join(SCREENSHOT_DIR, `${name}-${width}.png`),
          fullPage: true,
        });
      }
    }
  }

  // Help FAQ accordion: >= 44px headers, aria-expanded toggles, reduced-motion 0s duration, visible focus
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/help");
  const faqBtn = page
    .getByRole("button", { name: "How do I track my order?" })
    .filter({ visible: true });
  await expectMinHitTarget(faqBtn, "FAQ accordion button");
  await expect(faqBtn).toHaveAttribute("aria-expanded", "false");
  await faqBtn.focus();
  const focusOutline = await faqBtn.evaluate(
    (el) => getComputedStyle(el).outlineStyle,
  );
  expect(focusOutline).not.toBe("none");
  const transitionDuration = await faqBtn
    .locator("svg")
    .evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(transitionDuration).toBe("0s");
  await faqBtn.click();
  await expect(faqBtn).toHaveAttribute("aria-expanded", "true");

  // Also capture checkout delivery zone picker at 390, 768, 1024, 1440 + check 320 and 1920
  await page.goto("/cart");
  await page
    .getByRole("button", { name: "Continue to checkout" })
    .filter({ visible: true })
    .click();
  await page.getByLabel("Recipient name").fill("Aline Mukamana");
  await page.getByLabel("Delivery phone").fill("0788 555 333");
  await page
    .getByText("Add email for order updates (optional)")
    .filter({ visible: true })
    .click();
  await page.getByLabel("E-mail address").fill("aline@example.com");
  await page
    .getByRole("button", { name: "Continue to delivery" })
    .filter({ visible: true })
    .click();

  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoHorizontalScroll(page);
    if (screenshotWidths.has(width)) {
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, `checkout-delivery-${width}.png`),
        fullPage: true,
      });
    }
  }
  await expectZeroAxeViolations(page);

  await context.close();
});
