import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "./fixtures";
import { addSimpleToCart, expectNoHorizontalScroll } from "./helpers";
import { KIGALI_ZONES } from "../../src/lib/kigali-zones";
import { formatRwf } from "../../src/modules/shared/money";

// Run with playwright.bands.config.ts; the regular suite uses synthetic road fixtures.
test.beforeEach(async ({ page }, info) => {
  test.skip(
    !info.config.metadata.bandsPricing,
    "Distance-band server required",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await addSimpleToCart(page, "makeup-bag");
  await page.goto("/cart");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await page.getByLabel("Recipient name").fill("Bands Test Recipient");
  await page.getByLabel("Delivery phone").fill("0788 555 111");
  await page
    .getByText("Add email for order updates (optional)")
    .filter({ visible: true })
    .click();
  await page.getByLabel("E-mail address").fill("buyer@example.com");
  await page
    .getByRole("button", { name: "Continue to delivery" })
    .filter({ visible: true })
    .click();
});

async function confirmDelivery(page: Page) {
  const quoted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      /\/checkouts\/[^/]+\/quotes$/.test(new URL(response.url()).pathname),
  );
  await page.getByRole("button", { name: "Continue to payment" }).click();
  const response = await quoted;
  expect(response.status(), await response.text()).toBe(200);
  await expect(
    page.getByRole("heading", { name: "Review and pay" }),
  ).toBeVisible();
  return response.json();
}

for (const zone of KIGALI_ZONES) {
  test(`${zone.name} shows the matching estimate, server quote and total`, async ({
    page,
  }) => {
    await expect(page.getByLabel(/Search for a place/)).toHaveCount(0);
    const button = page.getByRole("button", {
      name: new RegExp(`^${zone.name} ·`),
    });
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: `Area selected: ${zone.name}.` }),
    ).toContainText("approximate neighbourhood location");
    const summary = page.getByRole("complementary", { name: "Order summary" });
    await expect(summary).toContainText(formatRwf(zone.bandFeeRwf));
    const quote = await confirmDelivery(page);
    expect(quote.amountRwf).toBe(zone.bandFeeRwf);
    await expect(
      page.getByRole("button", {
        name: `Pay ${formatRwf(10000 + zone.bandFeeRwf)}`,
        exact: true,
      }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("region", { name: "Delivery details" }),
    ).toContainText(zone.name);
  });
}

test("GPS denial falls back to areas and a changed area gets a new quote", async ({
  page,
}) => {
  await page.evaluate(() => {
    navigator.geolocation.getCurrentPosition = (_success, failure) =>
      failure?.({ code: 1, PERMISSION_DENIED: 1 } as GeolocationPositionError);
  });
  await page.getByRole("button", { name: "Use my current location" }).click();
  await expect(
    page.getByText(
      "Location access was declined. Pick your area below instead.",
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: /^Kicukiro ·/ }).click();
  const first = await confirmDelivery(page);
  await page
    .getByRole("button", { name: "Change location", exact: true })
    .click();
  await page.getByRole("button", { name: /^Kigali CBD ·/ }).click();
  const second = await confirmDelivery(page);
  expect(first.amountRwf).toBe(1500);
  expect(second.amountRwf).toBe(2500);
  expect(second.id).not.toBe(first.id);
});

test("GPS success uses the exact destination without showing coordinate controls", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({
    latitude: -1.9745,
    longitude: 30.1042,
    accuracy: 10,
  });
  await page.getByRole("button", { name: "Use my current location" }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Pin set to your current location" }),
  ).toBeVisible();
  await expect(
    page.locator("#main").getByText("Current location", { exact: true }),
  ).toBeVisible();
  // Checkout saves the pin for the header's "Deliver to" control (DR-093).
  await expect(
    page.getByRole("button", { name: /^Deliver to/ }).filter({ visible: true }),
  ).toHaveText(/Current location/);
  const saved = page.waitForRequest(
    (request) =>
      request.method() === "PATCH" &&
      /\/checkouts\/[^/]+$/.test(new URL(request.url()).pathname),
  );
  await confirmDelivery(page);
  expect((await saved).postDataJSON().destination).toEqual({
    lat: -1.9745,
    lng: 30.1042,
  });
  await expect(
    page.getByRole("region", { name: "Delivery details" }),
  ).toContainText("Current location");
});

test("a late GPS response cannot overwrite a newer area choice", async ({
  page,
}) => {
  await page.evaluate(() => {
    navigator.geolocation.getCurrentPosition = (success) => {
      (window as Window & { completeTestGps?: () => void }).completeTestGps =
        () =>
          success({
            coords: { latitude: -1.9395, longitude: 30.0795 },
          } as GeolocationPosition);
    };
  });
  await page.getByRole("button", { name: "Use my current location" }).click();
  await page.getByRole("button", { name: /^Kicukiro ·/ }).click();
  await page.evaluate(() =>
    (window as Window & { completeTestGps?: () => void }).completeTestGps?.(),
  );
  const quote = await confirmDelivery(page);
  expect(quote.amountRwf).toBe(1500);
  await expect(
    page.getByRole("region", { name: "Delivery details" }),
  ).toContainText("Kicukiro");
});

test("no destination gives accessible feedback; delivery stays responsive", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(
    page.getByRole("button", { name: "Use my current location" }),
  ).toBeFocused();
  await expect(
    page.getByRole("heading", { name: "Review and pay" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: /^Kicukiro ·/ }).click();
  await page
    .getByText("Add landmark or delivery instructions (optional)")
    .filter({ visible: true })
    .click();
  await page
    .getByLabel("Landmark", { exact: false })
    .fill("Blue gate near the pharmacy");
  for (const width of [320, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoHorizontalScroll(page);
    if (width === 390 || width === 1440) {
      const axe = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(axe.violations).toEqual([]);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: `.local/evidence/checkout-location-picker-${width}.png`,
        fullPage: true,
      });
    }
  }
});
