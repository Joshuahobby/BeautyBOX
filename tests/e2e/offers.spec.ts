import { test, expect, type Page } from "./fixtures";
import { addSimpleToCart, adminHeader, checkoutToPayment, expectNoHorizontalScroll, kigaliLocal, pay } from "./helpers";

// DR-073 / DR-101: offers created, edited, bulk-ended, and reviewed in Staff → Offers.
// Citrus Shower Gel (RWF 6,000) and Unscented Hand Cream (RWF 5,500) are used by no other
// browser test, and every test ends the offers it creates so later tests see regular prices.

async function asStaff(page: Page, header: string | null) {
  await page.setExtraHTTPHeaders(header ? { "x-test-staff": header } : {});
}

test("an offer made in Staff is shown, charged at checkout, edited, and ended", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const staff = await adminHeader();

  await asStaff(page, staff);
  await page.goto("/staff/offers");
  await expect(page.getByRole("heading", { name: "Offers", level: 1 }).filter({ visible: true })).toBeVisible();
  const form = page.getByRole("form", { name: "New offer" });
  await form.getByLabel("Campaign", { exact: true }).fill("Browser test offer");
  await form.getByLabel("Percentage off", { exact: true }).fill("20");
  await form.getByLabel("Starts (Kigali time)", { exact: true }).fill(kigaliLocal(-3600_000));
  await form.getByLabel("Ends (Kigali time)", { exact: true }).fill(kigaliLocal(86_400_000));
  await form.getByLabel("Find a product").fill("Citrus Shower Gel");
  // Live price preview shows RWF 4,800 next to the regular RWF 6,000.
  await expect(form.getByText("RWF 4,800").filter({ visible: true }).first()).toBeVisible();
  await form.getByRole("checkbox", { name: /^Citrus Shower Gel · / }).check();
  await expect(form.getByText("Products (1 chosen)")).toBeVisible();
  await form.getByRole("button", { name: "Create offers" }).click();
  await expect(form.getByText("1 offer created.")).toBeVisible();

  const offers = page.getByRole("region", { name: "Offers", exact: true });
  await expect(offers.getByText("Browser test offer").filter({ visible: true }).first()).toBeVisible();
  await expect(offers.getByText("RWF 4,800").filter({ visible: true }).first()).toBeVisible();

  // The shop: 20% off RWF 6,000 is RWF 4,800, with the regular price struck through.
  await asStaff(page, null);
  await page.goto("/products/citrus-shower-gel");
  await expect(page.getByText("Browser test offer: 20% off until").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("Regular price RWF 6,000").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("RWF 4,800", { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await addSimpleToCart(page, "citrus-shower-gel");
  await page.goto("/cart");
  await expect(page.getByText("20% off").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("RWF 4,800").filter({ visible: true }).first()).toBeVisible();

  // The checkout and the order charge the offer price.
  await checkoutToPayment(page);
  await expect(page.getByText("RWF 4,800").filter({ visible: true }).first()).toBeVisible();
  await pay(page, "+250788123000");
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/, { timeout: 90_000 });
  await expect(page.getByText("RWF 4,800").filter({ visible: true }).first()).toBeVisible();

  // Edit the live offer from 20% to 15% (RWF 5,100) using the modal Edit dialog.
  await asStaff(page, staff);
  await page.goto("/staff/offers");
  await offers.getByRole("button", { name: "Edit offer: Citrus Shower Gel" }).filter({ visible: true }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit offer" });
  await expect(editDialog).toBeVisible();
  await editDialog.getByLabel("Percentage off").fill("15");
  await editDialog.getByLabel("Reason for change").fill("Margin adjustment");
  await editDialog.getByRole("button", { name: "Save changes" }).click();
  await expect(editDialog).toBeHidden();
  await expect(offers.getByText("-15%").filter({ visible: true }).first()).toBeVisible();
  await expect(offers.getByText("RWF 5,100").filter({ visible: true }).first()).toBeVisible();

  await asStaff(page, null);
  await page.goto("/products/citrus-shower-gel");
  await expect(page.getByText("Browser test offer: 15% off until").filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("RWF 5,100", { exact: true }).filter({ visible: true }).first()).toBeVisible();

  // Ending it via modal dialog brings the regular price back at once and moves it to the Ended tab.
  await asStaff(page, staff);
  await page.goto("/staff/offers");
  await offers.getByRole("button", { name: "End now: Citrus Shower Gel" }).filter({ visible: true }).click();
  const endDialog = page.getByRole("dialog", { name: "End offer now" });
  await expect(endDialog).toBeVisible();
  await endDialog.getByLabel("Reason for ending Citrus Shower Gel").fill("Browser test finished");
  await endDialog.getByRole("button", { name: "End offer" }).click();
  await expect(endDialog).toBeHidden();
  await expect(offers.getByText("Browser test offer")).toHaveCount(0);

  await page.getByRole("navigation", { name: "Offer status" }).getByRole("link", { name: /^Ended/ }).click();
  await expect(offers.getByText("Browser test offer").filter({ visible: true }).first()).toBeVisible();
  await expect(offers.getByText("Ended early").filter({ visible: true }).first()).toBeVisible();

  await asStaff(page, null);
  await page.goto("/products/citrus-shower-gel");
  await expect(page.getByText("Browser test offer")).toHaveCount(0);
  await expect(page.getByText("RWF 6,000", { exact: true }).filter({ visible: true }).first()).toBeVisible();
});

test("steep discount guardrail, 320px mobile offer cards, and bulk end work cleanly", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 320, height: 740 });
  const staff = await adminHeader();
  await asStaff(page, staff);

  await page.goto("/staff/offers");
  await expectNoHorizontalScroll(page);

  const form = page.getByRole("form", { name: "New offer" });
  await form.getByLabel("Campaign", { exact: true }).fill("Mobile bulk test");
  await form.getByLabel("Percentage off", { exact: true }).fill("60");
  await form.getByRole("button", { name: "Start now · 24 hours" }).click();

  await form.getByLabel("Find a product").fill("Citrus Shower Gel");
  await form.getByRole("checkbox", { name: /^Citrus Shower Gel · / }).check();
  await form.getByLabel("Find a product").fill("Unscented Hand Cream");
  await form.getByRole("checkbox", { name: /^Unscented Hand Cream · / }).check();
  await expect(form.getByText("Products (2 chosen)")).toBeVisible();

  // Submitting at >= 50% requires explicit steep-discount confirmation first.
  await form.getByRole("button", { name: "Create offers" }).click();
  await expect(form.getByText("Confirm the steep discount before creating these offers.")).toBeVisible();

  await form.getByRole("checkbox", { name: "I checked the offer prices and confirm -60% off" }).check();
  await form.getByRole("button", { name: "Create offers" }).click();
  await expect(form.getByText("2 offers created.")).toBeVisible();

  // On 320 px mobile, cards render instead of the desktop table with zero horizontal scroll.
  await page.goto("/staff/offers?campaign=Mobile+bulk+test");
  const cards = page.getByRole("list", { name: "Offer cards" });
  await expect(cards).toBeVisible();
  await expect(page.getByRole("region", { name: "Offers", exact: true })).toBeHidden();
  await expect(cards.getByText("Steep discount").filter({ visible: true }).first()).toBeVisible();
  await expectNoHorizontalScroll(page);

  // Select both cards on mobile and bulk end them.
  await cards.getByRole("checkbox", { name: "Select Citrus Shower Gel" }).check();
  await cards.getByRole("checkbox", { name: "Select Unscented Hand Cream" }).check();
  const bulkForm = page.getByRole("form", { name: "End selected offers" });
  await expect(bulkForm.getByText("2 of 2 selected on this page")).toBeVisible();
  await bulkForm.getByLabel("Reason (recorded in the audit trail)").fill("Cleanup mobile bulk test");
  const requests: { key: string | undefined; body: string | null }[] = [];
  await page.route("**/api/v1/staff/offers/bulk-end", async (route) => {
    const request = route.request();
    requests.push({ key: request.headers()["idempotency-key"], body: request.postData() });
    if (requests.length === 1) {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort("failed");
    } else {
      await route.continue();
    }
  });
  await bulkForm.getByRole("button", { name: "End selected" }).click();
  const retry = bulkForm.getByRole("button", { name: "Check outcome" });
  await expect(retry).toBeEnabled();
  await expect(bulkForm.getByRole("textbox")).toBeDisabled();
  await expect(cards.getByRole("checkbox", { name: "Select Citrus Shower Gel" })).toBeDisabled();
  await retry.click();
  await expect(page.getByRole("status").filter({ hasText: "2 offers ended." }).filter({ visible: true }).first()).toBeVisible();
  await expect(cards.getByText("No offers match your filter.")).toBeVisible();
  expect(requests[0]?.key).toBeTruthy();
  expect(requests).toEqual([requests[0], requests[0]]);
});
