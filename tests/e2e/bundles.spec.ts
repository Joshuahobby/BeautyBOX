import { test, expect, type Page } from "./fixtures";
import { addSimpleToCart, adminHeader, checkoutToPayment, kigaliLocal, pay } from "./helpers";

// DR-075: a bundle created in Staff → Bundles takes its saving off each complete set in the
// cart, through checkout and onto the order; ending it brings full prices back at once.
// Unscented Hand Cream (RWF 5,500) and Vanilla Body Mist (RWF 12,000) are used by no other
// browser test and are on no offer; the bundle is ended before the test finishes.
// 10% off: 5,500 -> 5,000 and 12,000 -> 10,800, a saving of RWF 1,700 on RWF 17,500.

async function asStaff(page: Page, header: string | null) {
  await page.setExtraHTTPHeaders(header ? { "x-test-staff": header } : {});
}

const visible = (page: Page, text: string | RegExp) => page.getByText(text).filter({ visible: true }).first();

test("a bundle made in Staff is charged at checkout, kept on the order and can be ended", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const staff = await adminHeader();

  await asStaff(page, staff);
  await page.goto("/staff/bundles");
  await expect(page.getByRole("heading", { name: "Bundles", level: 1 })).toBeVisible();
  const form = page.getByRole("form", { name: "New bundle" });
  await form.getByLabel("Bundle name").fill("Browser test bundle");
  await form.getByLabel("Percentage off").fill("10");
  await form.getByLabel("Starts (Kigali time)").fill(kigaliLocal(-3600_000));
  for (const title of ["Unscented Hand Cream", "Vanilla Body Mist"]) {
    await form.getByLabel("Find a product").fill(title);
    await form.getByRole("checkbox", { name: new RegExp(`^${title} · `) }).check();
  }
  await expect(form.getByText("Products (2 chosen)")).toBeVisible();
  await form.getByRole("button", { name: "Create bundle" }).click();
  await expect(form.getByText("Bundle created.")).toBeVisible();
  const bundles = page.getByRole("region", { name: "Bundles", exact: true });
  await expect(bundles.getByText("Browser test bundle")).toBeVisible();

  // The cart: one complete set, each line with its saving.
  await asStaff(page, null);
  await addSimpleToCart(page, "unscented-hand-cream");
  await addSimpleToCart(page, "body-mist-vanilla");
  await page.goto("/cart");
  await expect(visible(page, "incl. bundle saving RWF 500 (Browser test bundle)")).toBeVisible();
  await expect(visible(page, "incl. bundle saving RWF 1,200 (Browser test bundle)")).toBeVisible();
  await expect(visible(page, "RWF 15,800")).toBeVisible();

  // The checkout and the paid order charge the bundle price.
  await checkoutToPayment(page);
  await expect(visible(page, "RWF 15,800")).toBeVisible();
  await pay(page, "+250788123000");
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(visible(page, "incl. bundle saving RWF 1,200")).toBeVisible();
  await expect(visible(page, "RWF 15,800")).toBeVisible();

  // Ending it: the same two products cost RWF 17,500 again.
  await asStaff(page, staff);
  await page.goto("/staff/bundles");
  await bundles.getByRole("button", { name: "End now: Browser test bundle" }).click();
  await bundles.getByLabel("Reason for ending Browser test bundle").fill("Browser test finished");
  await bundles.getByRole("button", { name: "End bundle" }).click();
  await expect(bundles.getByRole("cell", { name: /^Browser test bundle/ })).toHaveCount(0);
  await asStaff(page, null);
  await addSimpleToCart(page, "unscented-hand-cream");
  await addSimpleToCart(page, "body-mist-vanilla");
  await page.goto("/cart");
  await expect(visible(page, "RWF 17,500")).toBeVisible();
  await expect(page.getByText(/incl\. bundle saving/)).toHaveCount(0);
});
