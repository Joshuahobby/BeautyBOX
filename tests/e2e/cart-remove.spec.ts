import { expect, test } from "./fixtures";
import {
  addSimpleToCart,
  addShadeToCart,
  checkoutToPayment,
  expectNoHorizontalScroll,
  pay,
} from "./helpers";

test.use({ viewport: { width: 360, height: 780 } });

test("explains when the available stock is already in the cart", async ({ page }) => {
  await addSimpleToCart(page, "makeup-bag");
  await page.getByRole("button", { name: /^Cart / }).filter({ visible: true }).click();
  const panel = page.getByRole("dialog", { name: /Your cart/ }).filter({ visible: true });
  const plus = panel.getByRole("button", { name: "Add one more Makeup Bag" });
  for (let quantity = 2; quantity <= 4; quantity++) {
    await plus.click();
    await expect(panel.getByRole("group", { name: "Quantity of Makeup Bag" })).toContainText(String(quantity));
  }
  await expect(plus).toBeDisabled();
  await expect(panel.getByText("Only 4 are available right now. All are in your cart.")).toBeVisible();
  await page.goto("/cart");
  await expect(page.getByText("Only 4 are available right now. All are in your cart.").filter({ visible: true })).toBeVisible();
});

test("side cart removes one product and keeps the others", async ({ page }) => {
  await addSimpleToCart(page, "makeup-bag");
  await addShadeToCart(page, "lip-hue", "Brownie", 2);
  await page.getByRole("button", { name: /^Cart / }).filter({ visible: true }).click();
  const panel = page.getByRole("dialog", { name: /Your cart/ }).filter({ visible: true });
  const qtyBox = await panel
    .getByRole("group", { name: "Quantity of Makeup Bag" })
    .filter({ visible: true })
    .boundingBox();
  const removeBtn = panel
    .getByRole("button", { name: "Remove Makeup Bag from cart" })
    .filter({ visible: true });
  const removeBox = await removeBtn.boundingBox();
  const panelBox = await panel.boundingBox();
  expect(qtyBox).not.toBeNull();
  expect(removeBox).not.toBeNull();
  expect(panelBox).not.toBeNull();
  expect(removeBox!.height).toBeGreaterThanOrEqual(44);
  expect(
    Math.abs(
      removeBox!.y + removeBox!.height / 2 - (qtyBox!.y + qtyBox!.height / 2),
    ),
  ).toBeLessThanOrEqual(6);
  expect(removeBox!.x).toBeGreaterThanOrEqual(qtyBox!.x + qtyBox!.width);
  expect(removeBox!.x + removeBox!.width).toBeLessThanOrEqual(
    panelBox!.x + panelBox!.width,
  );
  await expectNoHorizontalScroll(page);
  await removeBtn.click();
  await expect(panel.getByRole("link", { name: "Makeup Bag" })).toHaveCount(0);
  await expect(panel.getByRole("link", { name: "Lip Hue" })).toBeVisible();
  await panel.getByRole("button", { name: "Remove one Lip Hue" }).click();
  await expect(panel.getByRole("group", { name: "Quantity of Lip Hue" })).toContainText("1");
  await panel.getByRole("button", { name: "Decrease quantity of Lip Hue" }).click();
  await expect(panel.getByText("Your cart is empty")).toBeVisible();
});

test("can remove individual items from cart", async ({ page }) => {
  await addSimpleToCart(page, "makeup-bag");
  await addShadeToCart(page, "lip-hue", "Brownie", 2);
  await page.goto("/cart");

  // Verify both items are in cart using the cart line links
  await expect(page.getByRole("link", { name: "Makeup Bag" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Lip Hue" })).toBeVisible();

  // Remove the simple item using the trash button
  await page.getByRole("button", { name: /Remove Makeup Bag/i }).click();

  // Verify item is removed
  await expect(
    page.getByRole("link", { name: "Makeup Bag" }),
  ).not.toBeVisible();
  await expect(page.getByRole("link", { name: "Lip Hue" })).toBeVisible();

  // Remove the shade item
  await page.getByRole("button", { name: /Remove Lip Hue/i }).click();

  // Verify cart is empty
  await expect(page.getByText("Your cart is empty.")).toBeVisible();
});

test("can remove items using quantity steppers", async ({ page }) => {
  await addShadeToCart(page, "lip-hue", "Brownie", 3);
  await page.goto("/cart");

  // Verify initial quantity - the quantity is displayed in a span with aria-live="polite"
  const qtySpan = page.locator('[aria-live="polite"]').first();
  await expect(qtySpan).toHaveText("3");

  // Decrease quantity to 2
  await page
    .getByRole("button", { name: /Decrease quantity/i })
    .first()
    .click();
  await expect(qtySpan).toHaveText("2");

  // Decrease quantity to 1
  await page
    .getByRole("button", { name: /Decrease quantity/i })
    .first()
    .click();
  await expect(qtySpan).toHaveText("1");

  // Decrease quantity to 0 (removes item) - use the remove button
  await page.getByRole("button", { name: /Remove Lip Hue/i }).click();

  // Verify cart is empty
  await expect(page.getByText("Your cart is empty.")).toBeVisible();
});

test("remove and clear stay disabled while a fake-provider payment is unresolved", async ({
  page,
}) => {
  await addSimpleToCart(page, "makeup-bag");
  await checkoutToPayment(page);
  // Documented FAKE provider scenario 002: never settles; no external payment.
  await pay(page, "+250788333002");
  await page.goto("/cart");
  await expect(
    page.getByRole("button", { name: /Remove Makeup Bag/i }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", {
      name: "Clear all items from cart",
      exact: true,
    }),
  ).toBeDisabled();
  await page.getByRole("button", { name: /^Cart / }).click();
  const panel = page.getByRole("dialog", {
    name: "Your cart (1)",
    exact: true,
  });
  await expect(
    panel.getByRole("button", {
      name: "Clear all items from cart",
      exact: true,
    }),
  ).toBeDisabled();
});

test("side cart Remove stays beside quantity stepper at 320 px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await addSimpleToCart(page, "makeup-bag");
  await addShadeToCart(page, "lip-hue", "Brownie", 2);
  await page
    .getByRole("button", { name: /^Cart / })
    .filter({ visible: true })
    .click();
  const panel = page
    .getByRole("dialog", { name: /Your cart/ })
    .filter({ visible: true });
  await expect(panel).toBeVisible();
  const panelBox = await panel.boundingBox();
  expect(panelBox).not.toBeNull();
  for (const title of ["Makeup Bag", "Lip Hue"]) {
    const qtyBox = await panel
      .getByRole("group", { name: `Quantity of ${title}` })
      .filter({ visible: true })
      .boundingBox();
    const removeBox = await panel
      .getByRole("button", { name: `Remove ${title} from cart` })
      .filter({ visible: true })
      .boundingBox();
    expect(qtyBox).not.toBeNull();
    expect(removeBox).not.toBeNull();
    expect(removeBox!.height).toBeGreaterThanOrEqual(44);
    expect(
      Math.abs(
        removeBox!.y + removeBox!.height / 2 - (qtyBox!.y + qtyBox!.height / 2),
      ),
    ).toBeLessThanOrEqual(6);
    expect(removeBox!.x).toBeGreaterThanOrEqual(qtyBox!.x + qtyBox!.width);
    expect(removeBox!.x + removeBox!.width).toBeLessThanOrEqual(
      panelBox!.x + panelBox!.width,
    );
  }
  await expectNoHorizontalScroll(page);
});
