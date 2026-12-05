import { expect, test } from "./fixtures";
import {
  addSimpleToCart,
  addShadeToCart,
  expectNoHorizontalScroll,
} from "./helpers";

test.use({ viewport: { width: 360, height: 780 } });

test("can clear cart from CartView page", async ({ page }) => {
  await addSimpleToCart(page, "makeup-bag");
  await addShadeToCart(page, "lip-hue", "Brownie", 2);
  await page.goto("/cart");

  // Verify items are in cart
  await expect(page.getByRole("link", { name: "Makeup Bag" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Lip Hue" })).toBeVisible();

  // Click Clear cart button
  await page
    .getByRole("button", { name: "Clear all items from cart", exact: true })
    .click();

  // Verify confirmation dialog appears
  await expect(
    page.getByRole("alertdialog", { name: "Clear all items?", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(/This will remove all items from your cart/),
  ).toBeVisible();

  // Cancel and verify cart unchanged
  await page.getByRole("button", { name: /Cancel/i }).click();
  await expect(
    page.getByRole("alertdialog", { name: "Clear all items?", exact: true }),
  ).not.toBeVisible();
  await expect(page.getByRole("link", { name: "Makeup Bag" })).toBeVisible();

  // Click Clear cart again and confirm
  await page
    .getByRole("button", { name: "Clear all items from cart", exact: true })
    .click();
  await page.getByRole("button", { name: /Yes, clear cart/i }).click();

  // Verify cart is empty
  await expect(page.getByText("Your cart is empty.")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Makeup Bag" }),
  ).not.toBeVisible();
});

test("can clear cart from CartPanel (header dropdown)", async ({ page }) => {
  await addSimpleToCart(page, "makeup-bag");
  await addShadeToCart(page, "lip-hue", "Brownie", 2);

  // Open cart panel from header
  await page.getByRole("button", { name: /^Cart / }).click();

  // Verify items are in panel
  const panel = page.getByRole("dialog", {
    name: "Your cart (3)",
    exact: true,
  });
  await expect(panel.getByRole("link", { name: "Makeup Bag" })).toBeVisible();
  await expect(panel.getByRole("link", { name: "Lip Hue" })).toBeVisible();

  // Click Clear cart button in panel
  await page
    .getByRole("button", { name: "Clear all items from cart", exact: true })
    .click();

  // Verify confirmation dialog appears
  await expect(
    page.getByRole("alertdialog", { name: "Clear all items?", exact: true }),
  ).toBeVisible();

  // Confirm and verify cart is empty
  await page.getByRole("button", { name: /Yes, clear cart/i }).click();

  // Keep the panel open to show the authoritative empty state
  await expect(
    page
      .getByRole("dialog", { name: "Your cart", exact: true })
      .getByText("Your cart is empty", { exact: true }),
  ).toBeVisible();

  // Verify full cart page is also empty
  await page.goto("/cart");
  await expect(page.getByText("Your cart is empty.")).toBeVisible();
});

test("does not report success when the clear request is lost and items remain", async ({
  page,
}) => {
  await addSimpleToCart(page, "makeup-bag");
  await page.goto("/cart");
  await page.route("**/api/v1/cart", async (route) => {
    if (route.request().method() === "DELETE") await route.abort("failed");
    else await route.continue();
  });
  await page
    .getByRole("button", { name: "Clear all items from cart", exact: true })
    .click();
  const dialog = page.getByRole("alertdialog", {
    name: "Clear all items?",
    exact: true,
  });
  await dialog
    .getByRole("button", { name: "Yes, clear cart", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText(
    "We couldn't confirm that cart change",
  );
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    page.getByRole("link", { name: "Makeup Bag", exact: true }),
  ).toBeVisible();
});

test("confirmation traps focus, defaults to cancel and returns focus on Escape", async ({
  page,
}) => {
  await addSimpleToCart(page, "makeup-bag");
  await page.getByRole("button", { name: /^Cart / }).click();
  const trigger = page.getByRole("button", {
    name: "Clear all items from cart",
    exact: true,
  });
  await trigger.click();
  const dialog = page.getByRole("alertdialog", {
    name: "Clear all items?",
    exact: true,
  });
  await expect(
    dialog.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(
    dialog.getByRole("button", { name: "Yes, clear cart", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    dialog.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeFocused();
  await expectNoHorizontalScroll(page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("dialog", { name: "Your cart (1)", exact: true }),
  ).toBeVisible();
  await expect(trigger).toBeFocused();
});

test("a committed clear with a lost response reconciles once without a second mutation", async ({
  page,
}) => {
  await addSimpleToCart(page, "makeup-bag");
  await page.goto("/cart");
  let deletes = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/cart", async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    deletes++;
    await gate;
    const result = await route.fetch();
    expect(result.status()).toBe(200);
    await route.abort("failed");
  });
  await page
    .getByRole("button", { name: "Clear all items from cart", exact: true })
    .click();
  const dialog = page.getByRole("alertdialog", {
    name: "Clear all items?",
    exact: true,
  });
  const submit = dialog.getByRole("button", {
    name: "Yes, clear cart",
    exact: true,
  });
  await submit.dblclick({ force: true });
  await expect(
    dialog.getByRole("button", { name: "Clearing cart…", exact: true }),
  ).toBeDisabled();
  await expect(
    dialog.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeDisabled();
  release();
  await expect(
    page.getByText("Your cart is empty.", { exact: true }),
  ).toBeVisible();
  expect(deletes).toBe(1);
  await page.reload();
  await expect(
    page.getByText("Your cart is empty.", { exact: true }),
  ).toBeVisible();
});

test("a cart changed in another window must be reviewed before reconfirming", async ({
  page,
}) => {
  await addSimpleToCart(page, "makeup-bag");
  await page.goto("/cart");
  const trigger = page.getByRole("button", {
    name: "Clear all items from cart",
    exact: true,
  });
  await trigger.click();
  const current = await (await page.request.get("/api/v1/cart")).json();
  const changed = await page.request.post("/api/v1/cart/lines", {
    headers: {
      Origin: new URL(page.url()).origin,
      "Idempotency-Key": crypto.randomUUID(),
    },
    data: {
      variantId: current.lines[0].variantId,
      quantity: 2,
      expectedVersion: current.version,
    },
  });
  expect(changed.status()).toBe(200);
  const dialog = page.getByRole("alertdialog", {
    name: "Clear all items?",
    exact: true,
  });
  await dialog
    .getByRole("button", { name: "Yes, clear cart", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText("Your cart changed");
  // Repeating confirmation must not silently adopt the new version.
  await dialog
    .getByRole("button", { name: "Yes, clear cart", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText("Your cart changed");
  expect(
    (await (await page.request.get("/api/v1/cart")).json()).lines[0].quantity,
  ).toBe(2);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await trigger.click();
  await dialog
    .getByRole("button", { name: "Yes, clear cart", exact: true })
    .click();
  await expect(
    page.getByText("Your cart is empty.", { exact: true }),
  ).toBeVisible();
});
