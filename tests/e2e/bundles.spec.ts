import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page } from "./fixtures";
import {
  addSimpleToCart,
  adminHeader,
  checkoutToPayment,
  expectNoHorizontalScroll,
  kigaliLocal,
  pay,
} from "./helpers";

// DR-075: a bundle created in Staff → Bundles takes its saving off each complete set in the
// cart, through checkout and onto the order; ending it brings full prices back at once.
// Unscented Hand Cream (RWF 5,500) and Vanilla Body Mist (RWF 12,000) are used by no other
// browser test and are on no offer; the bundle is ended before the test finishes.
// 10% off: 5,500 -> 5,000 and 12,000 -> 10,800, a saving of RWF 1,700 on RWF 17,500.

async function asStaff(page: Page, header: string | null) {
  await page.setExtraHTTPHeaders(header ? { "x-test-staff": header } : {});
}

const visible = (page: Page, text: string | RegExp) =>
  page.getByText(text).filter({ visible: true }).first();

test("a bundle made in Staff is charged at checkout, kept on the order and can be ended", async ({
  page,
}, info) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const staff = await adminHeader();

  await asStaff(page, staff);
  await page.goto("/staff/bundles");
  await expect(
    page.getByRole("heading", { name: "Bundles", level: 1 }),
  ).toBeVisible();
  const form = page.getByRole("form", { name: "New bundle" });
  await form.getByLabel("Bundle name").fill("Browser test bundle");
  await form.getByLabel("Percentage off").fill("10");
  await form.getByLabel("Starts (Kigali time)").fill(kigaliLocal(-3600_000));
  for (const title of ["Unscented Hand Cream", "Vanilla Body Mist"]) {
    await form.getByLabel("Find a product").fill(title);
    await form
      .getByRole("checkbox", { name: new RegExp(`^${title} · `) })
      .check();
  }
  await expect(form.getByText("Products (2 chosen)")).toBeVisible();
  const createRequests: { key: string | undefined; body: string | null }[] = [];
  await page.route("**/api/v1/staff/bundles", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    createRequests.push({
      key: route.request().headers()["idempotency-key"],
      body: route.request().postData(),
    });
    if (createRequests.length === 1) {
      await route.fetch();
      await route.abort("failed");
    } else await route.continue();
  });
  await form.getByRole("button", { name: "Create bundle" }).click();
  await expect(
    form.getByRole("button", { name: "Check outcome" }),
  ).toBeEnabled();
  await expect(form.getByLabel("Bundle name", { exact: true })).toBeDisabled();
  await form.getByRole("button", { name: "Check outcome" }).click();
  expect(createRequests[0]?.key).toBeTruthy();
  expect(createRequests).toEqual([createRequests[0], createRequests[0]]);

  await expect(form.getByText("Bundle created.")).toBeVisible();
  const bundles = page.getByRole("list", { name: "Bundles", exact: true });
  await expect(bundles.getByRole("heading", { name: "Browser test bundle", exact: true })).toBeVisible();

  await expect(bundles.getByText("RWF 15,800", { exact: true })).toBeVisible();
  await page.screenshot({
    path: info.outputPath("bundles-desktop.png"),
    fullPage: true,
  });

  // The cart: one complete set, each line with its saving.
  await asStaff(page, null);
  await addSimpleToCart(page, "unscented-hand-cream");
  await addSimpleToCart(page, "body-mist-vanilla");
  await page.goto("/cart");
  await expect(
    visible(page, "incl. bundle saving RWF 500 (Browser test bundle)"),
  ).toBeVisible();
  await expect(
    visible(page, "incl. bundle saving RWF 1,200 (Browser test bundle)"),
  ).toBeVisible();
  await expect(visible(page, "RWF 15,800")).toBeVisible();

  // The checkout and the paid order charge the bundle price.
  await checkoutToPayment(page);
  await expect(visible(page, "RWF 15,800")).toBeVisible();
  await pay(page, "+250788123000");
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(visible(page, "incl. bundle saving RWF 1,200")).toBeVisible();
  await expect(visible(page, "RWF 15,800")).toBeVisible();

  // Editing the set changes the current cart price while the paid order retains its saving.
  await asStaff(page, staff);
  await page.goto("/staff/bundles");
  await bundles
    .getByRole("link", { name: "Edit Browser test bundle", exact: true })
    .click();
  const editor = page.getByRole("form", { name: "Edit bundle" });
  await editor.getByLabel("Percentage off", { exact: true }).fill("15");
  await editor
    .getByLabel("Reason for change", { exact: true })
    .fill("Adjust discount");
  await editor.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(/\/staff\/bundles$/);
  await expect(bundles.getByText("RWF 14,900", { exact: true })).toBeVisible();

  // Ending it: the same two products cost RWF 17,500 again.
  await asStaff(page, staff);
  await page.goto("/staff/bundles");
  await bundles
    .getByRole("button", { name: "End now: Browser test bundle" })
    .click();
  const dialog = page.getByRole("dialog", { name: "End bundle now" });
  await dialog
    .getByLabel("Reason for ending Browser test bundle")
    .fill("Browser test finished");
  const endKeys: (string | undefined)[] = [];
  await page.route("**/api/v1/staff/bundles/*/end", async (route) => {
    endKeys.push(route.request().headers()["idempotency-key"]);
    if (endKeys.length === 1) {
      await route.fetch();
      await route.abort("failed");
    } else await route.continue();
  });
  await dialog.getByRole("button", { name: "End bundle", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "Check outcome" }),
  ).toBeEnabled();
  await dialog.getByRole("button", { name: "Check outcome" }).click();
  await expect(dialog).toBeHidden();
  expect(endKeys[0]).toBeTruthy();
  expect(endKeys).toEqual([endKeys[0], endKeys[0]]);
  await expect(
    bundles.getByText("Browser test bundle", { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("navigation", { name: "Bundle status" })
    .getByRole("link", { name: /^Ended/ })
    .click();
  await expect(
    bundles.getByRole("heading", { name: "Browser test bundle", exact: true }),
  ).toBeVisible();

  await asStaff(page, null);
  await addSimpleToCart(page, "unscented-hand-cream");
  await addSimpleToCart(page, "body-mist-vanilla");
  await page.goto("/cart");
  await expect(visible(page, "RWF 17,500")).toBeVisible();
  await expect(page.getByText(/incl\. bundle saving/)).toHaveCount(0);
});

test("bundles fit a 320px phone, validate selections, and support search and rescheduling", async ({
  page,
}, info) => {
  await asStaff(page, await adminHeader());
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto("/staff/bundles");
  await expectNoHorizontalScroll(page);
  const form = page.getByRole("form", { name: "New bundle" });
  await form.getByLabel("Bundle name", { exact: true }).fill("Phone routine");
  await form.getByLabel("Percentage off", { exact: true }).fill("60");
  await form
    .getByRole("button", { name: "Start now · 7 days", exact: true })
    .click();
  await form
    .getByRole("button", { name: "Create bundle", exact: true })
    .click();
  await expect(
    form.getByText("Choose 2 to 6 products.", { exact: true }),
  ).toBeVisible();
  for (const title of ["Citrus Shower Gel", "Unscented Hand Cream"]) {
    await form.getByLabel("Find a product").fill(title);
    await form
      .getByRole("checkbox", { name: new RegExp("^" + title + " · ") })
      .check();
  }
  await expect(form.getByText("Products (2 chosen)")).toBeVisible();
  await form
    .getByRole("button", { name: "Create bundle", exact: true })
    .click();
  await expect(
    form.getByText("Confirm the steep discount before saving this bundle.", {
      exact: true,
    }),
  ).toBeVisible();
  await form
    .getByRole("checkbox", {
      name: "I checked the prices and confirm 60% off",
      exact: true,
    })
    .check();
  await form
    .getByRole("button", { name: "Create bundle", exact: true })
    .click();
  await expect(
    form.getByText("Bundle created.", { exact: true }),
  ).toBeVisible();
  await page.getByLabel("Search bundles").fill("Phone routine");
  await page.getByRole("button", { name: "Apply filters" }).click();
  const bundles = page.getByRole("list", { name: "Bundles", exact: true });
  await expect(
    bundles.getByRole("heading", { name: "Phone routine", exact: true }),
  ).toBeVisible();
  await expect(
    bundles.getByText("Above 20% · check margins", { exact: true }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);
  await page.screenshot({
    path: info.outputPath("bundles-phone.png"),
    fullPage: true,
  });
  const audit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(audit.violations).toEqual([]);
  await bundles
    .getByRole("link", { name: "Edit Phone routine", exact: true })
    .click();
  const editor = page.getByRole("form", { name: "Edit bundle" });
  await editor.getByLabel("Percentage off", { exact: true }).fill("10");
  await editor
    .getByLabel("Starts (Kigali time)", { exact: true })
    .fill(kigaliLocal(2 * 86400_000));
  await editor.getByLabel("Ends (Kigali time)").fill("");
  await editor
    .getByLabel("Reason for change", { exact: true })
    .fill("Schedule next week");
  await editor.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(/\/staff\/bundles$/);
  await page
    .getByRole("navigation", { name: "Bundle status" })
    .getByRole("link", { name: /^Scheduled/ })
    .click();
  await expect(
    bundles.getByRole("heading", { name: "Phone routine", exact: true }),
  ).toBeVisible();
  await expectNoHorizontalScroll(page);
  await bundles
    .getByRole("button", { name: "End now: Phone routine", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "End bundle now" });
  await dialog
    .getByLabel("Reason for ending Phone routine")
    .fill("Test complete");
  await dialog.getByRole("button", { name: "End bundle", exact: true }).click();
  await expect(dialog).toBeHidden();
});
